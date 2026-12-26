import { fail } from './error.ts';
import { MAX_CONTROL_BYTES, byteLength, id, object, text } from './validation.ts';
import type { FollowFrame } from './event.ts';

/**
 * Session sync and durable consumer cursors. Sync metadata is read-only
 * session consumption state: it never authorizes side effects and never
 * substitutes for a client-side cache.
 */
export interface SyncCursor {
    log_generation: string;
    coverage_id: string;
    coverage_start_seq: number;
    applied_through_seq: number;
}
export interface SyncRequest {
    session_id: string;
    consumer_id: string;
    cursor?: SyncCursor;
    /**
     * 请求心跳（wire minor 30）：置 `true` 时宿主在会话空闲时周期下发
     * `session.heartbeat`，手机据此区分「链路还在」与「宿主没帧」。
     * 旧宿主忽略未知键、旧手机不请求就收不到新帧，两个方向都向后兼容。
     */
    heartbeat?: true;
}
export interface AckRequest {
    session_id: string;
    consumer_id: string;
    subscription_id: string;
    cursor: SyncCursor;
}

/** 心跳周期（毫秒）：与目录流的 15 秒对齐；比手机 45 秒的流空闲看门狗短得多。 */
export const SYNC_HEARTBEAT_MS = 15_000;

/** Fixed closed set: recovery is refused with one of these reasons, never improvised. */
export const RESET_REASONS = [
    'host_restarted',
    'generation_changed',
    'cursor_out_of_range',
    'history_unavailable',
    'continuity_unproven',
    'replay_limit',
] as const;
export type ResetReason = (typeof RESET_REASONS)[number];

export interface SyncStartedFrame {
    type: 'session.sync_started';
    session_id: string;
    subscription_id: string;
    log_generation: string;
    coverage_id: string;
    coverage_start_seq: number;
    mode: 'baseline' | 'resume';
    target_seq: number;
    /** 心跳周期；仅当本次请求带了 `heartbeat: true` 才出现。 */
    heartbeat_ms?: number;
}
export interface CaughtUpFrame {
    type: 'session.caught_up';
    session_id: string;
    subscription_id: string;
    cursor: number;
}
export interface ResetRequiredFrame {
    type: 'session.reset_required';
    session_id: string;
    reason: ResetReason;
}
/** 心跳帧：只证明链路活性，不占 seq、不推进任何游标（语义与目录心跳一致）。 */
export interface SyncHeartbeatFrame {
    type: 'session.heartbeat';
    session_id: string;
    at: number;
}
export type SyncFrame = SyncStartedFrame | FollowFrame | CaughtUpFrame | ResetRequiredFrame | SyncHeartbeatFrame;

/** Seq cursors share history's semantics: -1 names an empty log, never a negative window. */
function isSeq(value: unknown): boolean {
    return Number.isSafeInteger(value) && (value as number) >= -1;
}
function seq(value: unknown): number {
    if (!isSeq(value)) return fail('INVALID_REQUEST');
    return value as number;
}
export function parseSyncCursor(value: unknown): SyncCursor {
    const r = object(value);
    return {
        log_generation: text(r.log_generation, 200),
        coverage_id: id(r.coverage_id),
        coverage_start_seq: startSeq(r.coverage_start_seq),
        applied_through_seq: throughSeq(r.applied_through_seq, r.coverage_start_seq),
    };
}
function startSeq(value: unknown): number {
    if (!Number.isSafeInteger(value) || (value as number) < 0) return fail('INVALID_REQUEST');
    return value as number;
}
function throughSeq(value: unknown, start: unknown): number {
    const applied = seq(value);
    // -1 is the dedicated empty-baseline watermark and pairs only with window start 0.
    if (applied === -1) return start === 0 ? -1 : fail('INVALID_REQUEST');
    if (!Number.isSafeInteger(start) || applied < (start as number)) return fail('INVALID_REQUEST');
    return applied;
}
export function parseSyncRequest(value: unknown): SyncRequest {
    const json = envelope(value);
    const r = object(json);
    const request: SyncRequest = { session_id: id(r.session_id), consumer_id: id(r.consumer_id) };
    if (r.cursor !== undefined) request.cursor = parseSyncCursor(r.cursor);
    // 心跳是显式 opt-in；其余取值一律视为未请求（false / 缺省同义）。
    if (r.heartbeat === true) request.heartbeat = true;
    return request;
}
export function parseAckRequest(value: unknown): AckRequest {
    const r = object(envelope(value));
    return {
        session_id: id(r.session_id),
        consumer_id: id(r.consumer_id),
        subscription_id: id(r.subscription_id),
        cursor: parseSyncCursor(r.cursor),
    };
}
function envelope(value: unknown): Record<string, unknown> {
    let json: string;
    try {
        json = JSON.stringify(value);
    } catch {
        return fail('INVALID_REQUEST');
    }
    if (json === undefined || byteLength(json) > MAX_CONTROL_BYTES) return fail('INVALID_REQUEST');
    return value as Record<string, unknown>;
}

const eventType = (value: unknown, type: string): boolean => typeof value === 'object' && value !== null && (value as Record<string, unknown>).type === type;
/** Sequence numbers above the dedicated empty watermark are ordinary non-negative seqs. */
const nonNegative = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;
const validId = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0 && value.length <= 200 && /^[a-zA-Z0-9_.:-]+$/.test(value);
const validText = (value: unknown, max = 200): value is string =>
    typeof value === 'string' && value.trim().length > 0 && new TextEncoder().encode(value).byteLength <= max;
const sessionEvent = (value: unknown): boolean => {
    if (!eventType(value, 'session.event')) return false;
    const r = value as Record<string, unknown>;
    return (
        validId(r.session_id) &&
        validText(r.log_generation) &&
        nonNegative(r.seq) &&
        typeof r.event_type === 'string' &&
        ['known', 'redacted', 'unknown'].includes(String(r.schema_state)) &&
        (r.time === undefined || (typeof r.time === 'number' && Number.isFinite(r.time))) &&
        typeof r.payload === 'object' &&
        r.payload !== null &&
        !Array.isArray(r.payload)
    );
};
const baselineFrame = (value: unknown): boolean => {
    if (!eventType(value, 'session.baseline')) return false;
    const r = value as Record<string, unknown>;
    return (
        validId(r.session_id) &&
        validText(r.log_generation) &&
        isSeq(r.cursor) &&
        Array.isArray(r.records) &&
        r.records.every(sessionEvent) &&
        typeof r.has_more === 'boolean'
    );
};
/** Validates the sync envelope frames; bodies reuse the established session frames verbatim. */
export function isSyncFrame(value: unknown): value is SyncFrame {
    if (typeof value !== 'object' || value === null) return false;
    const r = value as Record<string, unknown>;
    if (eventType(value, 'session.event')) return sessionEvent(value);
    if (eventType(value, 'session.baseline')) return baselineFrame(value);
    if (eventType(value, 'assistant.stream')) {
        return validId(r.session_id) && r.ephemeral === true && typeof r.payload === 'object' && r.payload !== null && !Array.isArray(r.payload);
    }
    if (eventType(value, 'session.sync_started')) {
        const heartbeatMs = r.heartbeat_ms;
        return (
            validId(r.session_id) &&
            validId(r.subscription_id) &&
            validText(r.log_generation) &&
            validId(r.coverage_id) &&
            nonNegative(r.coverage_start_seq) &&
            (r.mode === 'baseline' || r.mode === 'resume') &&
            isSeq(r.target_seq) &&
            (heartbeatMs === undefined || (typeof heartbeatMs === 'number' && Number.isSafeInteger(heartbeatMs) && heartbeatMs > 0))
        );
    }
    if (eventType(value, 'session.caught_up')) {
        return validId(r.session_id) && validId(r.subscription_id) && isSeq(r.cursor);
    }
    if (eventType(value, 'session.reset_required')) {
        return validId(r.session_id) && RESET_REASONS.includes(r.reason as ResetReason);
    }
    if (eventType(value, 'session.heartbeat')) {
        return validId(r.session_id) && typeof r.at === 'number' && Number.isFinite(r.at);
    }
    return false;
}

/** Sync frames always name their session; builders keep construction total. */
export const syncStarted = (frame: Omit<SyncStartedFrame, 'type'>): SyncStartedFrame => ({ ...frame, type: 'session.sync_started' });
export const caughtUp = (frame: Omit<CaughtUpFrame, 'type'>): CaughtUpFrame => ({ ...frame, type: 'session.caught_up' });
export const resetRequired = (frame: Omit<ResetRequiredFrame, 'type'>): ResetRequiredFrame => {
    if (!RESET_REASONS.includes(frame.reason)) return fail('INVALID_REQUEST');
    return { ...frame, type: 'session.reset_required' };
};
export const syncHeartbeat = (frame: Omit<SyncHeartbeatFrame, 'type'>): SyncHeartbeatFrame => ({ ...frame, type: 'session.heartbeat' });
