import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
    AgentSettingsOperationConditions,
    AgentSettingsOperationReceipt,
    AgentSettingsOperationRequest,
    AgentSettingsOperationState,
    AgentSettingsTarget,
} from '../shared/agent-settings-operation';

const validId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const validOwner = /^[a-f0-9]{32}$/i;
const validCode = /^[A-Za-z0-9_.-]{1,64}$/;
const targetKeys = ['model', 'reasoningEffort', 'permissionPreset', 'agentContextMode', 'fastMode'] as const;
const day = 86_400_000;
const defaultRetentionMs = 30 * day;

export const AGENT_SETTINGS_OPERATION_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS agent_settings_operations (
    thread TEXT NOT NULL, owner TEXT NOT NULL, operationId TEXT NOT NULL, fingerprint TEXT NOT NULL,
    target TEXT NOT NULL, runner TEXT NOT NULL, state TEXT NOT NULL, seq INTEGER NOT NULL, code TEXT,
    settingsRevision INTEGER, startedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
    PRIMARY KEY(thread, owner, operationId));
CREATE UNIQUE INDEX IF NOT EXISTS one_active_settings_operation ON agent_settings_operations(thread) WHERE state IN ('accepted','applying');
CREATE INDEX IF NOT EXISTS settings_operation_retention ON agent_settings_operations(updatedAt) WHERE state IN ('applied','rejected');
CREATE INDEX IF NOT EXISTS settings_operation_owner_time ON agent_settings_operations(owner, startedAt);`;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControl(value: string): boolean {
    for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
}

function shortString(value: unknown, max: number): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= max && !hasControl(value);
}

/** Strict whitelist: the target carries the user's public settings choice only. */
export function parseAgentSettingsTarget(value: unknown): AgentSettingsTarget | undefined {
    if (!isRecord(value)) return;
    const keys = Object.keys(value);
    if (keys.length < 1 || keys.length > targetKeys.length || keys.some(key => !(targetKeys as readonly string[]).includes(key))) return;
    const target: AgentSettingsTarget = {};
    if ('model' in value) {
        const model = value.model;
        if (!shortString(model, 512) || !model.includes(':')) return;
        target.model = model;
    }
    if ('reasoningEffort' in value) {
        const effort = value.reasoningEffort;
        if (effort !== null && !shortString(effort, 64)) return;
        target.reasoningEffort = effort;
    }
    if ('permissionPreset' in value) {
        const preset = value.permissionPreset;
        if (!shortString(preset, 64)) return;
        target.permissionPreset = preset;
    }
    if ('agentContextMode' in value) {
        const mode = value.agentContextMode;
        if (mode !== 'native' && mode !== 'alma') return;
        target.agentContextMode = mode;
    }
    if ('fastMode' in value) {
        if (typeof value.fastMode !== 'boolean') return;
        target.fastMode = value.fastMode;
    }
    return target;
}

/** Parse the journal's own request shape; `expectedSettingsRevision` 0 is valid. */
export function parseAgentSettingsOperationConditions(value: unknown): AgentSettingsOperationConditions | undefined {
    if (value === undefined) return {};
    if (!isRecord(value) || Object.keys(value).some(key => !['confirmCurrent', 'expectedPermissionRevision', 'expectedAgentBinding'].includes(key))) return;
    const conditions: AgentSettingsOperationConditions = {};
    if ('confirmCurrent' in value) {
        if (typeof value.confirmCurrent !== 'boolean') return;
        conditions.confirmCurrent = value.confirmCurrent;
    }
    if ('expectedPermissionRevision' in value) {
        const revision = value.expectedPermissionRevision;
        if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return;
        conditions.expectedPermissionRevision = revision;
    }
    if ('expectedAgentBinding' in value) {
        if (value.expectedAgentBinding !== null && !isRecord(value.expectedAgentBinding)) return;
        try {
            if (Buffer.byteLength(JSON.stringify(value.expectedAgentBinding), 'utf8') > 4096) return;
        } catch {
            return;
        }
        conditions.expectedAgentBinding = value.expectedAgentBinding;
    }
    return conditions;
}

export function parseAgentSettingsOperationRequest(value: unknown): AgentSettingsOperationRequest | undefined {
    if (!isRecord(value) || Object.keys(value).some(key => !['operationId', 'expectedSettingsRevision', 'target', 'conditions'].includes(key))) return;
    const { operationId, expectedSettingsRevision, target, conditions } = value;
    if (typeof operationId !== 'string' || !validId.test(operationId)) return;
    if (typeof expectedSettingsRevision !== 'number' || !Number.isSafeInteger(expectedSettingsRevision) || expectedSettingsRevision < 0) return;
    const parsed = parseAgentSettingsTarget(target);
    if (!parsed) return;
    const parsedConditions = parseAgentSettingsOperationConditions(conditions);
    if (!parsedConditions) return;
    return { operationId, expectedSettingsRevision, target: parsed, ...(Object.keys(parsedConditions).length ? { conditions: parsedConditions } : {}) };
}

function canonical(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    const record = value as Record<string, unknown>;
    return (
        '{' +
        Object.keys(record)
            .sort()
            .filter(key => record[key] !== undefined)
            .map(key => JSON.stringify(key) + ':' + canonical(record[key]))
            .join(',') +
        '}'
    );
}

export function settingsOperationFingerprint(
    expectedSettingsRevision: number,
    target: AgentSettingsTarget,
    conditions: AgentSettingsOperationConditions = {}
): string {
    return createHash('sha256').update(canonical({ expectedSettingsRevision, target, conditions })).digest('hex');
}

/** Build a settings operation request from an agent-settings PUT body (only whitelisted public fields). */
export function settingsOperationInputFromPut(body: unknown, operationId: string): AgentSettingsOperationRequest | undefined {
    if (!isRecord(body)) return;
    const target: Record<string, unknown> = {};
    for (const key of targetKeys) {
        if (Object.hasOwn(body, key)) target[key] = body[key];
    }
    return parseAgentSettingsOperationRequest({
        operationId,
        expectedSettingsRevision: body.expectedSettingsRevision,
        target,
        conditions: {
            ...(Object.hasOwn(body, 'confirmCurrent') ? { confirmCurrent: body.confirmCurrent } : {}),
            ...(Object.hasOwn(body, 'expectedPermissionRevision') ? { expectedPermissionRevision: body.expectedPermissionRevision } : {}),
            ...(Object.hasOwn(body, 'expectedAgentBinding') ? { expectedAgentBinding: body.expectedAgentBinding } : {}),
        },
    });
}

export interface AgentSettingsOperationOptions {
    now?: () => number;
    retentionMs?: number;
    ownerLimitPerMinute?: number;
}

export type AgentSettingsOperationAccept = AgentSettingsOperationReceipt | 'OPERATION_CONFLICT' | 'BUSY' | 'INVALID_OPERATION';

type Stored = {
    thread: string;
    owner: string;
    operationId: string;
    fingerprint: string;
    target: string;
    runner: string;
    state: AgentSettingsOperationState;
    seq: number;
    code: string | null;
    settingsRevision: number | null;
    startedAt: number;
    updatedAt: number;
};

/**
 * Durable per-pairing settings operation receipts. The journal never stores
 * credentials or the full request; `target` is the whitelisted public choice.
 * `accept` must run inside the caller's final-check transaction, and `applied`
 * inside the transaction that persists the new thread settings, so a crash
 * cannot leave a rejected/completed claim without its thread state.
 */
export class AgentSettingsOperations {
    private readonly runner = randomUUID();

    constructor(
        private readonly db: Database.Database,
        private readonly options: AgentSettingsOperationOptions = {}
    ) {
        db.exec(AGENT_SETTINGS_OPERATION_SCHEMA_SQL);

        this.expireSettled();
    }

    /** Explicit startup recovery; never run merely because another connection opened. */
    recoverInterrupted(): void {
        const now = this.now();
        this.db.prepare("UPDATE agent_settings_operations SET state='rejected',seq=seq+1,code='not_dispatched',updatedAt=? WHERE state='accepted'").run(now);
        this.db.prepare("UPDATE agent_settings_operations SET state='unknown',seq=seq+1,code='outcome_unknown',updatedAt=? WHERE state='applying'").run(now);
        this.db.prepare("DELETE FROM agent_settings_operations WHERE state IN ('applied','rejected') AND updatedAt<?").run(now - this.retentionMs());
    }

    private expireSettled(): void {
        this.db.prepare("DELETE FROM agent_settings_operations WHERE state IN ('applied','rejected') AND updatedAt<?").run(this.now() - this.retentionMs());
    }

    private now(): number {
        return this.options.now ? this.options.now() : Date.now();
    }

    private retentionMs(): number {
        return this.options.retentionMs ?? defaultRetentionMs;
    }

    private getRow(thread: string, owner: string, operationId: string): Stored | undefined {
        return this.db.prepare('SELECT * FROM agent_settings_operations WHERE thread=? AND owner=? AND operationId=?').get(thread, owner, operationId) as
            | Stored
            | undefined;
    }

    private view(row: Stored): AgentSettingsOperationReceipt {
        const { operationId, state, seq, code, settingsRevision, target, updatedAt } = row;
        let parsed: AgentSettingsTarget | undefined;
        try {
            parsed = JSON.parse(target) as AgentSettingsTarget;
        } catch {
            parsed = undefined;
        }
        return {
            operationId,
            kind: 'agent-settings',
            state,
            seq,
            updatedAt,
            ...(code ? { code } : {}),
            ...(settingsRevision != null ? { settingsRevision } : {}),
            ...(parsed ? { target: parsed } : {}),
        };
    }

    private overOwnerLimit(owner: string, now: number): boolean {
        const limit = this.options.ownerLimitPerMinute ?? 30;
        if (limit <= 0) return false;
        return !!this.db.prepare('SELECT 1 FROM agent_settings_operations WHERE owner=? AND startedAt>? LIMIT 1 OFFSET ?').get(owner, now - 60_000, limit - 1);
    }

    /** Read-only lookup for the original pairing. */
    read(thread: string, owner: string, operationId: string): AgentSettingsOperationReceipt | undefined {
        const row = this.getRow(thread, owner, operationId);
        return row ? this.view(row) : undefined;
    }

    /**
     * Register a settings write before it starts. A repeat with the same target
     * and expected revision returns the stored receipt; a different target or
     * revision under the same operationId is a conflict. `validate` runs in the
     * caller's transaction; a returned code is recorded as a proven rejection.
     */
    accept(thread: string, owner: string, input: AgentSettingsOperationRequest, validate?: () => string | undefined): AgentSettingsOperationAccept {
        if (!validOwner.test(owner) || !validId.test(input.operationId) || !thread || thread.length > 128 || hasControl(thread)) {
            return 'INVALID_OPERATION';
        }
        if (!Number.isSafeInteger(input.expectedSettingsRevision) || input.expectedSettingsRevision < 0) return 'INVALID_OPERATION';
        const target = parseAgentSettingsTarget(input.target);
        if (!target) return 'INVALID_OPERATION';
        const conditions = parseAgentSettingsOperationConditions(input.conditions);
        if (!conditions) return 'INVALID_OPERATION';
        const fingerprint = settingsOperationFingerprint(input.expectedSettingsRevision, target, conditions);
        const prior = this.getRow(thread, owner, input.operationId);
        if (prior) return prior.fingerprint === fingerprint ? this.view(prior) : 'OPERATION_CONFLICT';
        const now = this.now();
        if (this.overOwnerLimit(owner, now)) return 'BUSY';
        const rejection = validate ? validate() : undefined;
        if (rejection !== undefined) {
            if (!validCode.test(rejection)) return 'INVALID_OPERATION';
            this.db
                .prepare(
                    `INSERT INTO agent_settings_operations (thread,owner,operationId,fingerprint,target,runner,state,seq,code,startedAt,updatedAt)
                    VALUES (?,?,?,?,?,?,'rejected',1,?,?,?)`
                )
                .run(thread, owner, input.operationId, fingerprint, JSON.stringify(target), this.runner, rejection, now, now);
            return this.view(this.getRow(thread, owner, input.operationId)!);
        }
        if (this.db.prepare("SELECT 1 FROM agent_settings_operations WHERE thread=? AND state IN ('accepted','applying') LIMIT 1").get(thread)) {
            return 'BUSY';
        }
        this.db
            .prepare(
                `INSERT INTO agent_settings_operations (thread,owner,operationId,fingerprint,target,runner,state,seq,startedAt,updatedAt)
                VALUES (?,?,?,?,?,?,'accepted',1,?,?)`
            )
            .run(thread, owner, input.operationId, fingerprint, JSON.stringify(target), this.runner, now, now);
        return this.view(this.getRow(thread, owner, input.operationId)!);
    }

    /** Mark the accepted operation as crossing its first external/DB boundary. */
    start(thread: string, owner: string, operationId: string): AgentSettingsOperationReceipt | undefined {
        const changed = this.db
            .prepare(
                `UPDATE agent_settings_operations SET state='applying',seq=seq+1,updatedAt=?
                WHERE thread=? AND owner=? AND operationId=? AND state='accepted' AND runner=?`
            )
            .run(this.now(), thread, owner, operationId, this.runner);
        if (!changed.changes) return;
        const row = this.getRow(thread, owner, operationId);
        return row ? this.view(row) : undefined;
    }

    /** Record the persisted settings revision. MUST run in the thread-update transaction. */
    applied(thread: string, owner: string, operationId: string, settingsRevision: number): AgentSettingsOperationReceipt | undefined {
        if (!Number.isSafeInteger(settingsRevision) || settingsRevision < 0) return;
        const changed = this.db
            .prepare(
                `UPDATE agent_settings_operations SET state='applied',seq=seq+1,code=NULL,settingsRevision=?,updatedAt=?
                WHERE thread=? AND owner=? AND operationId=? AND state='applying' AND runner=?`
            )
            .run(settingsRevision, this.now(), thread, owner, operationId, this.runner);
        if (!changed.changes) return;
        const row = this.getRow(thread, owner, operationId);
        return row ? this.view(row) : undefined;
    }

    /** A proven not-applied rejection of this runner's accepted/applying operation. */
    reject(thread: string, owner: string, operationId: string, code: string, settingsRevision?: number): AgentSettingsOperationReceipt | undefined {
        if (!validCode.test(code)) return;
        if (settingsRevision !== undefined && (!Number.isSafeInteger(settingsRevision) || settingsRevision < 0)) return;
        const changed = this.db
            .prepare(
                `UPDATE agent_settings_operations SET state='rejected',seq=seq+1,code=?,settingsRevision=COALESCE(?,settingsRevision),updatedAt=?
                WHERE thread=? AND owner=? AND operationId=? AND state IN ('accepted','applying') AND runner=?`
            )
            .run(code, settingsRevision ?? null, this.now(), thread, owner, operationId, this.runner);
        if (!changed.changes) return;
        const row = this.getRow(thread, owner, operationId);
        return row ? this.view(row) : undefined;
    }
}
