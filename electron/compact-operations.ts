import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { CompactReceipt, CompactRequest } from '../shared/compact-operation';

const validId = /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i;
const day = 86_400_000;

/** No arbitrary binding, prompt, command, or extension parameters enter the journal. */
export function parseCompactRequest(value: unknown): CompactRequest | undefined {
    const input = value as CompactRequest;
    if (
        input?.kind !== 'compact' ||
        typeof input.operationId !== 'string' ||
        !validId.test(input.operationId) ||
        !Number.isSafeInteger(input.expectedSettingsRevision) ||
        input.expectedSettingsRevision < 0 ||
        Object.keys(input).length !== 3
    )
        return;
    return input;
}

/** A deterministic native indicator lets a new owner recover a committed result after a crash. */
export function nativeIndicatorId(thread: string, owner: string, id: string) {
    return (
        'compaction-' +
        createHash('sha256')
            .update(JSON.stringify([thread, owner, id]))
            .digest('hex')
    );
}

type Stored = Omit<CompactReceipt, 'kind' | 'result'> & { result: string | null; revision: number; thread: string; owner: string };
type Key = [thread: string, owner: string, operationId: string];

function view(row: Stored): CompactReceipt {
    const { operationId, state, seq, startedAt, updatedAt, code, result } = row;
    return { operationId, kind: 'compact', state, seq, startedAt, updatedAt, ...(code ? { code } : {}), ...(result ? { result: JSON.parse(result) } : {}) };
}

/** One journal per Node execution owner. Call accept inside the same IMMEDIATE
 * transaction as the final thread version and availability checks. No I/O under lock. */
export class CompactOperations {
    private readonly runner = randomUUID();

    constructor(private readonly db: Database.Database) {
        db.exec(`CREATE TABLE IF NOT EXISTS agent_compact_operations (
            thread TEXT NOT NULL, owner TEXT NOT NULL, operationId TEXT NOT NULL, revision INTEGER NOT NULL,
            runner TEXT NOT NULL, state TEXT NOT NULL, seq INTEGER NOT NULL, code TEXT, result TEXT,
            startedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, held INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY(thread,owner,operationId));
            CREATE UNIQUE INDEX IF NOT EXISTS one_active_compact ON agent_compact_operations(thread) WHERE held=1;
            CREATE INDEX IF NOT EXISTS compact_retention ON agent_compact_operations(updatedAt) WHERE held=0;
            CREATE INDEX IF NOT EXISTS compact_owner_time ON agent_compact_operations(owner,startedAt);`);
        // The Go parent runs a single Node child. Never replay uncertain side effects.
        const interrupted = db.prepare("SELECT * FROM agent_compact_operations WHERE state IN ('accepted','running')").all() as Stored[];
        for (const row of interrupted) {
            const started = row.state === 'running';
            if (started && this.recoverIndicator(row)) continue;
            db.prepare(
                `UPDATE agent_compact_operations SET state=?,seq=seq+1,held=?,updatedAt=?,code=?
                WHERE thread=? AND owner=? AND operationId=? AND state=?`
            ).run(
                started ? 'unknown' : 'failed',
                started ? 1 : 0,
                Date.now(),
                started ? 'outcome_unknown' : 'not_dispatched',
                row.thread,
                row.owner,
                row.operationId,
                row.state
            );
        }
    }

    /** A delayed write may arrive after recovery. Never release an uncertain dispatch on a timer. */
    private recoverIndicator(row: Stored) {
        const { thread, owner, operationId, state } = row;
        const key: Key = [thread, owner, operationId];
        if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_messages'").get()) return false;
        const marker = this.db
            .prepare(
                `SELECT 1 FROM chat_messages WHERE id=? AND thread_id=? AND json_valid(metadata)
            AND json_extract(metadata,'$.compactionNative')=1`
            )
            .get(thread + '--' + nativeIndicatorId(...key), thread);
        if (!marker) return false;
        const result = JSON.stringify({ success: true, native: true, compactedCount: 0 });
        return !!this.db
            .prepare(
                `UPDATE agent_compact_operations SET state='succeeded',seq=seq+1,held=0,updatedAt=?,code=NULL,result=?
            WHERE thread=? AND owner=? AND operationId=? AND state=?`
            )
            .run(Date.now(), result, ...key, state).changes;
    }

    private row(...key: Key) {
        const query = this.db.prepare('SELECT * FROM agent_compact_operations WHERE thread=? AND owner=? AND operationId=?');
        const row = query.get(...key) as Stored | undefined;
        if (row?.state === 'unknown' && this.recoverIndicator(row)) return query.get(...key) as Stored;
        return row;
    }

    read(...key: Key) {
        const row = this.row(...key);
        return row && view(row);
    }

    blocked(thread: string) {
        const row = this.db.prepare('SELECT * FROM agent_compact_operations WHERE thread=? AND held=1').get(thread) as Stored | undefined;
        return !!row && (row.state !== 'unknown' || !this.recoverIndicator(row));
    }

    /** Idempotency is scoped to the verified pairing and thread, never a client-provided device header. */
    accept(
        thread: string,
        owner: string,
        input: CompactRequest,
        validate: () => 'BUSY' | 'AGENT_SETTINGS_CONFLICT' | 'NATIVE_UNAVAILABLE' | undefined = () => undefined
    ) {
        const { operationId, expectedSettingsRevision: revision } = input;
        const prior = this.row(thread, owner, operationId);
        if (prior) return prior.revision === revision ? view(prior) : ('OPERATION_CONFLICT' as const);
        if (this.blocked(thread)) return 'BUSY' as const;
        const invalid = validate();
        if (invalid) return invalid;
        const now = Date.now();
        this.db.prepare('DELETE FROM agent_compact_operations WHERE held=0 AND updatedAt<?').run(now - 30 * day);
        this.db.prepare('UPDATE agent_compact_operations SET result=NULL WHERE held=0 AND updatedAt<? AND result IS NOT NULL').run(now - 7 * day);
        if (this.db.prepare('SELECT 1 FROM agent_compact_operations WHERE owner=? AND startedAt>? LIMIT 1 OFFSET 29').get(owner, now - 60_000))
            return 'BUSY' as const;
        this.db
            .prepare(
                `INSERT INTO agent_compact_operations (thread,owner,operationId,revision,runner,state,seq,startedAt,updatedAt)
            VALUES (?,?,?,?,?,'accepted',1,?,?)`
            )
            .run(thread, owner, operationId, revision, this.runner, now, now);
        return this.read(thread, owner, operationId)!;
    }

    start(...key: Key) {
        const changed = this.db
            .prepare(
                `UPDATE agent_compact_operations SET state='running',seq=seq+1,updatedAt=?
            WHERE thread=? AND owner=? AND operationId=? AND runner=? AND state='accepted'`
            )
            .run(Date.now(), ...key, this.runner);
        if (changed.changes) return this.read(...key);
    }

    finish(thread: string, owner: string, operationId: string, body: Record<string, unknown>) {
        const code =
            body.success === true
                ? undefined
                : (['busy', 'native_unavailable', 'nothing_to_compact', 'native_compact_failed', 'not_dispatched'].find(item => body.code === item) ??
                  'outcome_unknown');
        const state = !code ? 'succeeded' : code === 'outcome_unknown' ? 'unknown' : 'failed';
        const result: CompactReceipt['result'] = { success: !code, native: body.native === true, compactedCount: 0, code };
        for (const name of ['compactedCount', 'originalTokens', 'compactedTokens', 'savedTokens'] as const) {
            const value = body[name];
            if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) result[name] = value;
        }
        const update = this.db.prepare(`UPDATE agent_compact_operations SET state=?,seq=seq+1,updatedAt=?,held=?,code=?,result=?
            WHERE thread=? AND owner=? AND operationId=? AND runner=? AND state='running'`);
        if (update.run(state, Date.now(), state === 'unknown' ? 1 : 0, code ?? null, JSON.stringify(result), thread, owner, operationId, this.runner).changes)
            return this.read(thread, owner, operationId);
    }
}
