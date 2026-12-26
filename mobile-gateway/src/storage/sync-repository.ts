import type { SyncCursor } from '../../protocol/src/index.ts';
import type { SyncCheckpointKey, SyncCheckpointRepository, SyncCheckpointRow } from '../events/ports.ts';
import type { RemoteDatabase } from './database.ts';

const STALE_MS = 30 * 24 * 60 * 60 * 1000;

/** SQLite store for per-consumer ACK checkpoints; no transcript, token or stream content is written here. */
export class SqliteSyncRepository implements SyncCheckpointRepository {
    readonly #database: RemoteDatabase;
    readonly #now: () => number;
    constructor(database: RemoteDatabase, options: { clock?: () => number } = {}) {
        this.#database = database;
        this.#now = options.clock ?? Date.now;
    }
    get(key: SyncCheckpointKey): SyncCheckpointRow | null {
        const row = this.#database.connection
            .prepare(
                'SELECT coverage_id,coverage_start_seq,applied_through_seq,updated_at FROM sync_checkpoints WHERE device_id=? AND consumer_id=? AND session_id=? AND log_generation=?'
            )
            .get(key.device_id, key.consumer_id, key.session_id, key.log_generation);
        if (!row) return null;
        return {
            coverage_id: String(row.coverage_id),
            coverage_start_seq: Number(row.coverage_start_seq),
            applied_through_seq: Number(row.applied_through_seq),
            updated_at: Number(row.updated_at),
        };
    }
    advance(key: SyncCheckpointKey, cursor: SyncCursor, options: { replaceCoverage: boolean }): SyncCheckpointRow {
        if (cursor.log_generation !== key.log_generation) throw new Error('Sync checkpoint generation does not match the key');
        validateWindow(cursor);
        return this.#database.transaction(() => {
            const stored = this.get(key);
            const at = this.#now();
            const next =
                stored === null || options.replaceCoverage
                    ? { coverage_id: cursor.coverage_id, coverage_start_seq: cursor.coverage_start_seq, applied_through_seq: cursor.applied_through_seq }
                    : monotonic(stored, cursor);
            const saved = { ...next, updated_at: at };
            this.#database.connection
                .prepare(
                    `
        INSERT INTO sync_checkpoints(device_id,consumer_id,session_id,log_generation,coverage_id,coverage_start_seq,applied_through_seq,updated_at)
        VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(device_id,consumer_id,session_id,log_generation)
        DO UPDATE SET coverage_id=excluded.coverage_id,coverage_start_seq=excluded.coverage_start_seq,applied_through_seq=excluded.applied_through_seq,updated_at=excluded.updated_at
      `
                )
                .run(
                    key.device_id,
                    key.consumer_id,
                    key.session_id,
                    key.log_generation,
                    saved.coverage_id,
                    saved.coverage_start_seq,
                    saved.applied_through_seq,
                    saved.updated_at
                );
            return saved;
        });
    }
    deleteForDevice(deviceId: string): void {
        this.#database.connection.prepare('DELETE FROM sync_checkpoints WHERE device_id=?').run(deviceId);
    }
    prune(now: number, limit = 100): number {
        return this.#database.transaction(() => {
            const stale = this.#database.connection
                .prepare('SELECT device_id,consumer_id,session_id,log_generation FROM sync_checkpoints WHERE updated_at < ? ORDER BY updated_at LIMIT ?')
                .all(now - STALE_MS, limit) as Record<string, unknown>[];
            const remove = this.#database.connection.prepare(
                'DELETE FROM sync_checkpoints WHERE device_id=? AND consumer_id=? AND session_id=? AND log_generation=? AND updated_at < ?'
            );
            let count = 0;
            for (const row of stale) {
                remove.run(String(row.device_id), String(row.consumer_id), String(row.session_id), String(row.log_generation), now - STALE_MS);
                count++;
            }
            return count;
        });
    }
}
function validateWindow(cursor: SyncCursor): void {
    const { coverage_start_seq: start, applied_through_seq: applied } = cursor;
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(applied)) throw new Error('Invalid sync checkpoint window');
    if (applied === -1 ? start !== 0 : applied < start) throw new Error('Invalid sync checkpoint window');
}
/** Same-window updates are monotonic: regressions and cross-window merges are ignored, never applied. */
function monotonic(stored: SyncCheckpointRow, cursor: SyncCursor): Omit<SyncCheckpointRow, 'updated_at'> {
    if (cursor.coverage_id !== stored.coverage_id || cursor.coverage_start_seq !== stored.coverage_start_seq) return stored;
    if (cursor.applied_through_seq < stored.applied_through_seq) return stored;
    return { coverage_id: stored.coverage_id, coverage_start_seq: stored.coverage_start_seq, applied_through_seq: cursor.applied_through_seq };
}
