import type { AuthenticatedDeviceContext, SyncCursor } from '../../protocol/src/index.ts';

/** Reserve owned queue bytes before retaining a value; return its idempotent release. */
export type QueueReservation = (bytes: number) => () => void;

/** Application assembly supplies shared accounting without importing transport into services. */
export type DeviceQueueReservation = (context: AuthenticatedDeviceContext, bytes: number) => () => void;

/** ACK ownership is (device, consumer, session, generation): every axis isolates independent local stores. */
export interface SyncCheckpointKey {
    readonly device_id: string;
    readonly consumer_id: string;
    readonly session_id: string;
    readonly log_generation: string;
}
export interface SyncCheckpointRow {
    readonly coverage_id: string;
    readonly coverage_start_seq: number;
    readonly applied_through_seq: number;
    readonly updated_at: number;
}
/**
 * Durable sync metadata only: read-only session consumption state that never
 * authorizes side effects. `advance` is atomic — a same-window update stays
 * monotonic and idempotent, and a server-directed coverage replacement swaps
 * the whole window instead of merging disjoint ranges.
 */
export interface SyncCheckpointRepository {
    get(key: SyncCheckpointKey): SyncCheckpointRow | null;
    advance(key: SyncCheckpointKey, cursor: SyncCursor, options: { replaceCoverage: boolean }): SyncCheckpointRow;
    deleteForDevice(deviceId: string): void;
    /** Removes rows untouched for 30 days in bounded batches; pruning affects resume efficiency, never correctness. */
    prune(now: number, limit?: number): number;
}
