import type { CommandRepository, StoredCommand } from '../commands/ports.ts';
import type { CommandState } from '../../protocol/src/index.ts';
import type { RemoteDatabase } from './database.ts';

/** Fixed aggregate dimensions contain neither command content nor device/session identifiers. */
export interface CommandStorageStatistics {
    readonly count: number;
    /** UTF-8 content bytes of all commands TEXT columns; excludes SQLite pages/indexes and integer storage. */
    readonly utf8_bytes: number;
    /** Received, accepted, outcome_unknown and future unrecognized states remain unresolved. */
    readonly nonterminal_count: number;
    readonly warning: boolean;
}

export class SqliteCommandRepository implements CommandRepository {
    readonly database: RemoteDatabase;
    constructor(database: RemoteDatabase) {
        this.database = database;
    }
    private read(row: Record<string, unknown> | undefined): StoredCommand | null {
        if (!row) return null;
        return {
            device_id: String(row.device_id),
            command_id: String(row.command_id),
            kind: String(row.kind),
            payload_hash: String(row.payload_hash),
            session_id: row.session_id === null ? null : String(row.session_id),
            workspace_id: row.workspace_id === null ? null : String(row.workspace_id),
            state: row.state as CommandState,
            result: row.result === null ? null : JSON.parse(String(row.result)),
            error: row.error === null ? null : String(row.error),
        };
    }
    get(deviceId: string, commandId: string): StoredCommand | null {
        return this.read(this.database.connection.prepare('SELECT * FROM commands WHERE device_id=? AND command_id=?').get(deviceId, commandId));
    }
    claim(input: { device_id: string; command_id: string; kind: string; payload_hash: string; session_id: string | null; workspace_id?: string | null }) {
        return this.database.transaction(() => {
            const existing = this.get(input.device_id, input.command_id);
            if (existing) return { fresh: false, record: existing };
            const at = Date.now();
            this.database.connection
                .prepare(
                    "INSERT INTO commands(device_id,command_id,kind,payload_hash,session_id,workspace_id,state,received_at,updated_at) VALUES(?,?,?,?,?,?,'received',?,?)"
                )
                .run(input.device_id, input.command_id, input.kind, input.payload_hash, input.session_id, input.workspace_id ?? null, at, at);
            this.database.audit('command.received', input.device_id, input.command_id, { kind: input.kind }, at);
            return { fresh: true, record: this.get(input.device_id, input.command_id)! };
        });
    }
    finish(deviceId: string, commandId: string, state: CommandState, result: Record<string, unknown> | null, error: string | null): StoredCommand {
        return this.database.transaction(() => {
            const changed = this.database.connection
                .prepare('UPDATE commands SET state=?,result=?,error=?,updated_at=? WHERE device_id=? AND command_id=?')
                .run(state, result === null ? null : JSON.stringify(result), error, Date.now(), deviceId, commandId);
            if (changed.changes !== 1) throw new Error('Missing claimed command');
            this.database.audit('command.' + state, deviceId, commandId, { error });
            return this.get(deviceId, commandId)!;
        });
    }
    interrupted(): StoredCommand[] {
        return this.database.connection
            .prepare("SELECT * FROM commands WHERE state='received' OR state='outcome_unknown'")
            .all()
            .map(row => this.read(row)!);
    }

    /**
     * Aggregate directly in SQLite without hydrating receipt JSON or mutating command identities.
     * Informational warning starts at 100,000 records, 100 MiB of UTF-8 text, or 1,000 unresolved
     * receipts. Accepted is not execution completion; only applied/rejected are terminal here.
     * These fixed thresholds do not trigger retention, TTL, compaction or automatic deletion.
     */
    statistics(): CommandStorageStatistics {
        const row = this.database.connection
            .prepare(
                `
      SELECT COUNT(*) AS count,
        COALESCE(SUM(
          length(CAST(device_id AS BLOB)) + length(CAST(command_id AS BLOB)) +
          length(CAST(kind AS BLOB)) + length(CAST(payload_hash AS BLOB)) +
          COALESCE(length(CAST(session_id AS BLOB)), 0) +
          COALESCE(length(CAST(workspace_id AS BLOB)), 0) +
          length(CAST(state AS BLOB)) + COALESCE(length(CAST(result AS BLOB)), 0) +
          COALESCE(length(CAST(error AS BLOB)), 0)
        ), 0) AS utf8_bytes,
        COALESCE(SUM(CASE WHEN state IN ('applied', 'rejected') THEN 0 ELSE 1 END), 0) AS nonterminal_count
      FROM commands
    `
            )
            .get()!;
        const count = Number(row.count);
        const bytes = Number(row.utf8_bytes);
        const nonterminal = Number(row.nonterminal_count);
        return {
            count,
            utf8_bytes: bytes,
            nonterminal_count: nonterminal,
            warning: count >= 100_000 || bytes >= 100 * 1024 * 1024 || nonterminal >= 1_000,
        };
    }
}
