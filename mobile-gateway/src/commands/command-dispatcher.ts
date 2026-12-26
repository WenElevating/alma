import { createHash } from 'node:crypto';
import { fail, ProtocolError, type CommandReceipt, type AuthenticatedDeviceContext } from '../../protocol/src/index.ts';
import type { CommandRepository, StoredCommand } from './ports.ts';

function canonical(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    return (
        '{' +
        Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, v]) => JSON.stringify(key) + ':' + canonical(v))
            .join(',') +
        '}'
    );
}
const digest = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');
const receipt = (r: StoredCommand): CommandReceipt => ({ command_id: r.command_id, state: r.state, result: r.result, error: r.error });
export interface CommandOutcome {
    state: 'accepted' | 'applied';
    result: Record<string, unknown>;
}
type PromptDelivery = (requestId: string, sessionId: string) => Promise<'queued' | 'confirmed' | 'outcome_unknown' | 'removed' | undefined>;
export class CommandDispatcher {
    private readonly repository: CommandRepository;
    private readonly desktopId: string;
    private readonly running = new Map<string, Promise<CommandReceipt>>();
    private readonly promptDelivery?: PromptDelivery;
    constructor(repository: CommandRepository, options: { desktopId: string; promptDelivery?: PromptDelivery }) {
        this.repository = repository;
        this.desktopId = options.desktopId;
        this.promptDelivery = options.promptDelivery;
    }
    requestId(ctx: AuthenticatedDeviceContext, commandId: string): string {
        return 'mobile:' + digest([this.desktopId, ctx.device_id, commandId]);
    }
    get(ctx: AuthenticatedDeviceContext, commandId: string): CommandReceipt | null {
        if (ctx.signal.aborted) return fail('UNAUTHORIZED');
        const row = this.repository.get(ctx.device_id, commandId);
        return row ? receipt(row) : null;
    }
    /** Only the original host request identity may resolve an uncertain write. */
    async lookup(ctx: AuthenticatedDeviceContext, commandId: string): Promise<CommandReceipt | null> {
        if (ctx.signal.aborted) return fail('UNAUTHORIZED');
        const row = this.repository.get(ctx.device_id, commandId);
        if (!row) return null;
        if (
            !this.promptDelivery ||
            row.kind !== 'prompt' ||
            !row.session_id ||
            row.state === 'applied' ||
            row.state === 'rejected' ||
            row.result?.delivery === 'confirmed' ||
            row.result?.delivery === 'removed' ||
            this.running.has(JSON.stringify([ctx.device_id, commandId]))
        )
            return receipt(row);
        const delivery = await this.promptDelivery(this.requestId(ctx, commandId), row.session_id);
        if (ctx.signal.aborted) return fail('UNAUTHORIZED');
        const current = this.repository.get(ctx.device_id, commandId);
        if (!current) return null;
        if (current.state !== row.state || current.result?.delivery !== row.result?.delivery || delivery === undefined || delivery === current.result?.delivery)
            return receipt(current);
        if (delivery === 'outcome_unknown' && current.state !== 'accepted') return receipt(current);
        return receipt(this.repository.finish(ctx.device_id, commandId, 'accepted', { accepted: true, delivery }, null));
    }
    target(ctx: AuthenticatedDeviceContext, commandId: string): { session_id: string | null; workspace_id: string | null } | null {
        if (ctx.signal.aborted) return fail('UNAUTHORIZED');
        const row = this.repository.get(ctx.device_id, commandId);
        return row ? { session_id: row.session_id, workspace_id: row.workspace_id } : null;
    }
    async execute(
        ctx: AuthenticatedDeviceContext,
        kind: string,
        input: { command_id: string; session_id?: string; workspace_id?: string },
        handler: () => Promise<CommandOutcome>
    ): Promise<CommandReceipt> {
        if (ctx.signal.aborted) return fail('UNAUTHORIZED');
        const claim = this.repository.claim({
            device_id: ctx.device_id,
            command_id: input.command_id,
            kind,
            payload_hash: digest([kind, input]),
            session_id: input.session_id ?? null,
            workspace_id: input.workspace_id ?? null,
        });
        if (claim.record.kind !== kind || claim.record.payload_hash !== digest([kind, input])) return fail('IDEMPOTENCY_CONFLICT');
        const key = JSON.stringify([ctx.device_id, input.command_id]);
        const active = this.running.get(key);
        if (active) return active;
        if (!claim.fresh && kind === 'prompt' && this.promptDelivery) {
            return (await this.lookup(ctx, input.command_id)) ?? receipt(claim.record);
        }
        if (!claim.fresh && (claim.record.state === 'accepted' || claim.record.state === 'applied' || claim.record.state === 'rejected' || kind !== 'prompt'))
            return receipt(
                claim.record.state === 'received'
                    ? this.repository.finish(ctx.device_id, input.command_id, 'outcome_unknown', null, 'HOST_RESTARTED')
                    : claim.record
            );
        const operation = Promise.resolve().then(async () => {
            try {
                if (ctx.signal.aborted) return fail('UNAUTHORIZED');
                const result = await handler();
                return receipt(this.repository.finish(ctx.device_id, input.command_id, result.state, result.result, null));
            } catch (error) {
                const known = error instanceof ProtocolError;
                return receipt(
                    this.repository.finish(
                        ctx.device_id,
                        input.command_id,
                        known ? 'rejected' : 'outcome_unknown',
                        null,
                        known ? error.code : 'OUTCOME_UNKNOWN'
                    )
                );
            }
        });
        this.running.set(key, operation);
        try {
            return await operation;
        } finally {
            this.running.delete(key);
        }
    }
    async reconcile(findPrompt: (command: StoredCommand, requestId: string) => Promise<boolean>): Promise<void> {
        for (const row of this.repository.interrupted()) {
            const requestId = this.requestId({ device_id: row.device_id, revision: 0, signal: new AbortController().signal }, row.command_id);
            if (row.kind === 'prompt' && this.promptDelivery && row.session_id) {
                const delivery = await this.promptDelivery(requestId, row.session_id);
                if (delivery !== undefined && delivery !== 'outcome_unknown') {
                    this.repository.finish(row.device_id, row.command_id, 'accepted', { accepted: true, delivery }, null);
                } else if (row.state === 'received') {
                    this.repository.finish(row.device_id, row.command_id, 'outcome_unknown', null, 'HOST_RESTARTED');
                }
                continue;
            }
            const found = row.kind === 'prompt' && (await findPrompt(row, requestId));
            this.repository.finish(
                row.device_id,
                row.command_id,
                found ? 'accepted' : 'outcome_unknown',
                found ? { accepted: true } : null,
                found ? null : 'HOST_RESTARTED'
            );
        }
    }
    async drain(): Promise<void> {
        await Promise.allSettled(this.running.values());
    }
}
