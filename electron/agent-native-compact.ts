import { acpCompactCommand, acpCompactPrompt } from './acp-compact-guard';
import type { AcpLanguageModelLike } from './acp-session-model';
import type { AgentBinding, AgentMode } from './agent-context';

interface LiveOwner {
    config: { agentContextMode?: string; cwd: string; command: string; agent?: { command: string } };
    availableCommands: { name: string }[];
    activePrompts: number;
    lastActiveAt: number;
    handlerSetUp: boolean;
    provider: { languageModel(): unknown };
}

interface LiveModel extends Omit<AcpLanguageModelLike, 'connection'> {
    agentProcess?: Pick<import('node:child_process').ChildProcess, 'exitCode' | 'signalCode' | 'killed'> | null;
    connection?: {
        prompt?(input: ReturnType<typeof acpCompactPrompt>): Promise<{ stopReason?: string }>;
        extMethod?(method: string, params: { sessionId: string }): Promise<Record<string, unknown>>;
    };
}

type Outcome = {
    code: 'compacted' | 'native_unavailable' | 'busy' | 'nothing_to_compact' | 'native_compact_failed' | 'outcome_unknown';
    compactedCount?: number;
};
type Evidence = { item?: string; format?: 'typed' | 'air' | 'v1'; completed?: boolean; failed?: boolean };
const pending = new WeakMap<LiveOwner, Evidence>();
const unavailable = { strategy: 'native', available: false, reason: 'native_unavailable' } as const;

/** Only a command advertised on this bound, live session can consume a Codex slash command. */
export function compactCapability(mode: AgentMode, binding?: AgentBinding, owner?: LiveOwner) {
    if (mode === 'alma') return { strategy: 'summary', available: true };
    if (!binding?.sessionId || !binding.cwd) return unavailable;
    const zcode = binding.command === 'zcode-acp' && binding.providerId === 'zcode-acp';
    if (zcode && !owner) return { strategy: 'zcode', available: true };
    if (
        !owner?.handlerSetUp ||
        owner.config.agentContextMode !== 'native' ||
        owner.config.cwd !== binding.cwd ||
        (owner.config.agent?.command ?? owner.config.command) !== binding.command
    )
        return unavailable;
    const raw = owner.provider.languageModel() as LiveModel;
    const child = raw.agentProcess;
    if (!child || child.exitCode !== null || child.signalCode !== null || child.killed) return unavailable;
    if (raw.sessionId !== binding.sessionId || raw.sessionResponse?.sessionId !== binding.sessionId) return unavailable;
    if (zcode) return { strategy: 'zcode', available: true };
    if (
        binding.command === 'dsh' &&
        process.env.ALMA_DISABLE_DSH_COMPACT !== '1' &&
        raw.sessionResponse._meta?.almaCompact === true &&
        raw.connection?.extMethod
    )
        return { strategy: 'dsh', available: true };
    if (
        binding.command === 'codex-acp' &&
        process.env.ALMA_DISABLE_CODEX_COMPACT !== '1' &&
        raw.client?.__almaSessionUpdatePatched &&
        raw.connection?.prompt &&
        acpCompactCommand(false, owner.availableCommands) === '/compact'
    )
        return { strategy: 'codex', available: true };
    return unavailable;
}

/** ACP compaction_update or the Codex adapter's structured tool item. Never infer success from text. */
export function nativeStatus(owner: LiveOwner, update: Record<string, unknown>) {
    const evidence = pending.get(owner);
    const typed = update.sessionUpdate === 'compaction_update';
    const id = typed ? update.compactionId : update.toolCallId;
    if (typeof id !== 'string' || !id) return;
    const meta = update._meta as { jetbrains?: { air?: { contextCompaction?: { version?: number } } } } | undefined;
    if (!typed && update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
    if (evidence?.item && evidence.item !== id) return;
    // Codex ACP 2.18 emits a standard think tool for v1 clients without Air metadata.
    // Only recognize that exact pair during our own advertised /compact prompt.
    const air = meta?.jetbrains?.air?.contextCompaction?.version === 1;
    const format = typed ? 'typed' : air || evidence?.format === 'air' ? 'air' : 'v1';
    if (evidence?.format && evidence.format !== format) return;
    if (format === 'v1') {
        if (!evidence || (update.kind != null && update.kind !== 'think')) return;
        if (update.status === 'in_progress') {
            if (update.sessionUpdate !== 'tool_call' || update.kind !== 'think' || update.title !== 'Compact conversation') return;
        } else if (update.sessionUpdate !== 'tool_call_update' || (update.title != null && update.title !== 'Compact conversation')) return;
    }
    if (update.status === 'in_progress') {
        if (evidence) {
            evidence.item = id;
            evidence.format = format;
        }
        return 'started';
    }
    if (update.status === 'completed' || update.status === 'failed') {
        if (evidence) {
            if (evidence.item !== id) return;
            if (update.status === 'completed') evidence.completed = true;
            else evidence.failed = true;
        }
        return update.status;
    }
}

/** Keep the process out of idle reaping until the native call settles, including after the HTTP waiter leaves. */
export async function runLiveCompact(binding: AgentBinding, owner: LiveOwner, timeout = 10 * 60_000): Promise<Outcome> {
    if (owner.activePrompts || pending.has(owner)) return { code: 'busy' };
    const { strategy } = compactCapability('native', binding, owner);
    if (strategy !== 'codex' && strategy !== 'dsh') return { code: 'native_unavailable' };
    const raw = owner.provider.languageModel() as LiveModel;
    const sessionId = binding.sessionId;
    const { connection, client, agentProcess } = raw;
    const current = () => raw.sessionId === sessionId && raw.connection === connection && raw.client === client && raw.agentProcess === agentProcess;
    const evidence: Evidence = {};
    pending.set(owner, evidence);
    owner.activePrompts++;
    let timer: NodeJS.Timeout | undefined;
    const run = async (): Promise<Outcome> => {
        try {
            if (strategy === 'codex') {
                const response = await connection!.prompt!(acpCompactPrompt(sessionId));
                if (!current() || (evidence.failed && evidence.completed)) return { code: 'outcome_unknown' };
                if (evidence.failed) return { code: 'native_compact_failed' };
                return { code: evidence.completed && response?.stopReason === 'end_turn' ? 'compacted' : 'outcome_unknown' };
            }
            const result = await connection!.extMethod!('_alma/dsh/compact', { sessionId });
            if (!current() || result?.sessionId !== sessionId) return { code: 'outcome_unknown' };
            const { code, compactedCount } = result;
            if (code === 'compacted' && typeof compactedCount === 'number' && Number.isSafeInteger(compactedCount) && compactedCount > 0)
                return { code, compactedCount };
            if (code === 'busy' || code === 'nothing_to_compact' || code === 'native_unavailable' || code === 'native_compact_failed') return { code };
            return { code: 'outcome_unknown' };
        } catch {
            return { code: 'outcome_unknown' };
        } finally {
            pending.delete(owner);
            owner.activePrompts--;
            owner.lastActiveAt = Date.now();
        }
    };
    try {
        return await Promise.race([
            run(),
            new Promise<Outcome>(resolve => {
                timer = setTimeout(() => resolve({ code: 'outcome_unknown' }), timeout);
                timer.unref();
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** The manual caller publishes its own terminal status only after the indicator is durable. */
export function hasManualCompact(owner: LiveOwner) {
    return pending.has(owner);
}
