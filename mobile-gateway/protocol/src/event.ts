export interface SessionEvent {
    type: 'session.event';
    session_id: string;
    log_generation: string;
    seq: number;
    time: number;
    event_type: string;
    schema_state: 'known' | 'redacted' | 'unknown';
    payload: Record<string, unknown>;
}
export type FollowFrame =
    | { type: 'session.baseline'; session_id: string; log_generation: string; cursor: number; records: SessionEvent[]; has_more: boolean }
    | SessionEvent
    | { type: 'assistant.stream'; session_id: string; payload: Record<string, unknown>; ephemeral: true };
