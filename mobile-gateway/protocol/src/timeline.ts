import { fail } from './error.ts';
import { byteLength, id, object, text } from './validation.ts';
import type { ImageContentBlock } from './session.ts';
import type { TurnOutcome } from './directory.ts';

/** Negotiated only when the host supplies the complete timeline read service. */
export const SESSION_TIMELINE_CAPABILITY = 'session-timeline-v1';
export const TIMELINE_DEFAULT_PAGE_ITEMS = 40;
export const MAX_TIMELINE_PAGE_ITEMS = 100;
export const MAX_TIMELINE_RESULT_BYTES = 192 * 1024;
export const MAX_TIMELINE_BODY_CHUNK_BYTES = 32 * 1024;
export const MAX_TIMELINE_BODY_BYTES = 8 * 1024 * 1024;
export const TIMELINE_HEARTBEAT_MS = 5000;

/** Session-scoped immutable read-view identity; tokens confer no authorization. */
export interface TimelineView {
    session_id: string;
    generation: string;
    history_epoch: string;
    view_id: string;
}
/** Index progress is distinct from raw synchronization and local residency. */
export interface TimelineState extends TimelineView {
    watermark: number;
    indexed_through: number;
    build_state: 'building' | 'ready' | 'rebuild_required' | 'error';
}
/** Inclusive source range, never a proof that its bodies are locally resident. */
export interface TimelineRange {
    start_seq: number;
    end_seq: number;
}
/** Immutable full-body reference; inline text is optional and always complete. */
export interface TimelineBodyRef {
    body_id: string;
    revision: string;
    sha256: string;
    byte_length: number;
    inline_text?: string;
}
/** Lightweight question context when the question lies outside the current page. */
export interface TimelineContext {
    row_id: string;
    preview: string;
}
/** Image metadata retains the source event required for authorized image reads. */
export interface TimelineImage extends ImageContentBlock {
    event_seq: number;
}
/** Safe process display fields, excluding raw invocation input and output. */
export interface TimelineProcess {
    event_type: string;
    name?: string;
    call_id?: string;
    category?: string;
    detail?: string;
    state?: 'running' | 'done' | 'failed';
    reasoning?: string;
}
/** Safe subagent navigation metadata without hidden execution configuration. */
export interface TimelineSubagent {
    session_id: string;
    summary?: string;
    stop_reason?: string;
}
/** Stable display descriptor; raw tool arguments and hidden host data are excluded. */
export interface TimelineItem {
    row_id: string;
    sort_seq: number;
    part: number;
    kind: 'user' | 'answer' | 'process' | 'system';
    revision: string;
    source_seqs: number[];
    preview: string;
    body?: TimelineBodyRef;
    body_omitted?: 'oversized';
    turn_id?: string;
    context?: TimelineContext;
    tombstone?: boolean;
    time?: number;
    images?: TimelineImage[];
    outcome?: TurnOutcome;
    process?: TimelineProcess;
    subagent?: TimelineSubagent;
}
/** Bounded keyset window; missing cursors cannot claim a proven end while building. */
export interface TimelinePage extends TimelineState {
    items: TimelineItem[];
    ranges: TimelineRange[];
    gaps: TimelineRange[];
    before_cursor?: string;
    after_cursor?: string;
    has_more_before: boolean;
    has_more_after: boolean;
}
/** Open validates saved cache identity; the host owns view and cursor issuance. */
export interface TimelineOpenRequest {
    session_id: string;
    generation?: string;
    history_epoch?: string;
    anchor_row_id?: string;
    limit?: number;
}
/** Continuations bind an opaque cursor to a session, generation, epoch and view. */
export interface TimelinePageRequest extends TimelineView {
    cursor: string;
    direction: 'before' | 'after';
    limit?: number;
}
/** Direct navigation reopens a bounded window around one stable row identity. */
export interface TimelineAroundRequest extends TimelineView {
    row_id: string;
    limit?: number;
}
/** Raw UTF-8 byte ranges may split code points; clients decode after assembly. */
export interface TimelineBodyRequest extends TimelineView {
    body_id: string;
    revision: string;
    offset: number;
    max_bytes?: number;
}
/** A watch is advisory and does not advance synchronization ACK or page cursors. */
export type TimelineWatchRequest = TimelineView;
/** Base64 represents at most 32 KiB of raw body bytes, not standalone UTF-8 text. */
export interface TimelineBodyChunk extends TimelineState {
    body_id: string;
    revision: string;
    sha256: string;
    total_bytes: number;
    offset: number;
    data_base64: string;
    next_offset: number;
    complete: boolean;
}
/** Heartbeats and changes share the same advisory status shape. */
export interface TimelineStatusFrame extends TimelineState {
    type: 'timeline.status';
    heartbeat_ms: 5000;
}

/** Validate a safe integer without coercion or IEEE-754 identity loss. */
function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
        return fail('INVALID_REQUEST');
    }
    return value;
}
/** Return a strict boolean, never a truthiness interpretation. */
function boolean(value: unknown): boolean {
    if (typeof value !== 'boolean') {
        return fail('INVALID_REQUEST');
    }
    return value;
}
/** Decode a required opaque token without imposing host-specific token syntax. */
function token(value: unknown): string {
    return text(value, 512);
}
/** Validate bounded text that may legitimately be empty. */
function displayText(value: unknown, max = 4096): string {
    if (typeof value !== 'string' || byteLength(value) > max) {
        return fail('INVALID_REQUEST');
    }
    return value;
}
/** Validate the full-body SHA-256 checksum shape without treating it as authority. */
function hash(value: unknown): string {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
        return fail('INVALID_REQUEST');
    }
    return value;
}
/** Apply the configured descriptor count default while rejecting invalid limits. */
function limit(value: unknown): number {
    const result = value === undefined ? TIMELINE_DEFAULT_PAGE_ITEMS : integer(value, MAX_TIMELINE_PAGE_ITEMS);
    if (result === 0) {
        return fail('INVALID_REQUEST');
    }
    return result;
}
/** Read a complete identity tuple; fields cannot be omitted on continuation. */
function view(request: Record<string, unknown>): TimelineView {
    return {
        session_id: id(request.session_id),
        generation: token(request.generation),
        history_epoch: token(request.history_epoch),
        view_id: token(request.view_id),
    };
}
/** Read bounded index status, preserving index progress separately from watermark. */
function state(request: Record<string, unknown>): TimelineState {
    const build = request.build_state;
    if (build !== 'building' && build !== 'ready' && build !== 'rebuild_required' && build !== 'error') {
        return fail('INVALID_REQUEST');
    }
    const watermark = request.watermark === -1 ? -1 : integer(request.watermark);
    const indexed = request.indexed_through === -1 ? -1 : integer(request.indexed_through);
    if (indexed > watermark) {
        return fail('INVALID_REQUEST');
    }
    return { ...view(request), watermark, indexed_through: indexed, build_state: build };
}
/** Reject oversized serialized results before transport publication or parsing. */
export function assertTimelineResultBudget(value: unknown): void {
    let encoded: string | undefined;
    try {
        encoded = JSON.stringify(value);
    } catch {
        return fail('INVALID_REQUEST');
    }
    if (encoded === undefined) {
        return fail('INVALID_REQUEST');
    }
    if (byteLength(encoded) > MAX_TIMELINE_RESULT_BYTES) {
        return fail('PAYLOAD_TOO_LARGE');
    }
}
/** Parse an initial open while ignoring additive unknown fields. */
export function parseTimelineOpenRequest(value: unknown): TimelineOpenRequest {
    const request = object(value);
    if ((request.generation === undefined) !== (request.history_epoch === undefined)) {
        return fail('INVALID_REQUEST');
    }
    return {
        session_id: id(request.session_id),
        limit: limit(request.limit),
        ...(request.generation === undefined ? {} : { generation: token(request.generation), history_epoch: token(request.history_epoch) }),
        ...(request.anchor_row_id === undefined ? {} : { anchor_row_id: token(request.anchor_row_id) }),
    };
}
/** Parse a keyset continuation without interpreting cursor contents. */
export function parseTimelinePageRequest(value: unknown): TimelinePageRequest {
    const request = object(value);
    if (request.direction !== 'before' && request.direction !== 'after') {
        return fail('INVALID_REQUEST');
    }
    return { ...view(request), cursor: text(request.cursor, 2048), direction: request.direction, limit: limit(request.limit) };
}
/** Parse direct row navigation within the selected read view. */
export function parseTimelineAroundRequest(value: unknown): TimelineAroundRequest {
    const request = object(value);
    return { ...view(request), row_id: token(request.row_id), limit: limit(request.limit) };
}
/** Parse a bounded immutable-body read without rounding byte offsets. */
export function parseTimelineBodyRequest(value: unknown): TimelineBodyRequest {
    const request = object(value);
    const maxBytes = request.max_bytes === undefined ? MAX_TIMELINE_BODY_CHUNK_BYTES : integer(request.max_bytes, MAX_TIMELINE_BODY_CHUNK_BYTES);
    if (maxBytes === 0) {
        return fail('INVALID_REQUEST');
    }
    return {
        ...view(request),
        body_id: token(request.body_id),
        revision: token(request.revision),
        offset: integer(request.offset, MAX_TIMELINE_BODY_BYTES),
        max_bytes: maxBytes,
    };
}
/** Parse a status subscription; authorization remains a service responsibility. */
export function parseTimelineWatchRequest(value: unknown): TimelineWatchRequest {
    return view(object(value));
}
/** Decode a bounded inclusive source range. */
function range(value: unknown): TimelineRange {
    const request = object(value);
    const start = integer(request.start_seq);
    const end = integer(request.end_seq);
    if (end < start) {
        return fail('INVALID_REQUEST');
    }
    return { start_seq: start, end_seq: end };
}
/** Decode an immutable body reference and verify a complete inline payload length. */
function bodyRef(value: unknown): TimelineBodyRef {
    const request = object(value);
    const bytes = integer(request.byte_length, MAX_TIMELINE_BODY_BYTES);
    const inline = request.inline_text === undefined ? undefined : displayText(request.inline_text, MAX_TIMELINE_BODY_CHUNK_BYTES);
    if (inline !== undefined && byteLength(inline) !== bytes) {
        return fail('INVALID_REQUEST');
    }
    return {
        body_id: token(request.body_id),
        revision: token(request.revision),
        sha256: hash(request.sha256),
        byte_length: bytes,
        ...(inline === undefined ? {} : { inline_text: inline }),
    };
}
/** Parse an array with an allocation bound before visiting individual records. */
function array<T>(value: unknown, maximum: number, parse: (entry: unknown) => T): T[] {
    if (!Array.isArray(value) || value.length > maximum) {
        return fail('INVALID_REQUEST');
    }
    return value.map(
        /** Pass only the value, since numeric validators use their second parameter as a bound. */
        entry => parse(entry)
    );
}
/** Validate image ownership metadata without including image bytes or local paths. */
function image(value: unknown): TimelineImage {
    const request = object(value);
    if (request.type !== 'image') {
        return fail('INVALID_REQUEST');
    }
    const attachment = request.attachment === undefined ? undefined : object(request.attachment);
    if (attachment !== undefined && (typeof attachment.attachment_id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(attachment.attachment_id))) {
        return fail('INVALID_REQUEST');
    }
    return {
        type: 'image',
        event_seq: integer(request.event_seq),
        ...(request.width === undefined ? {} : { width: integer(request.width) }),
        ...(request.height === undefined ? {} : { height: integer(request.height) }),
        ...(attachment === undefined
            ? {}
            : {
                  attachment: {
                      attachment_id: text(attachment.attachment_id, 80),
                      media_type: text(attachment.media_type, 100),
                      bytes: integer(attachment.bytes),
                      width: integer(attachment.width),
                      height: integer(attachment.height),
                      ...(attachment.name === undefined ? {} : { name: displayText(attachment.name, 200) }),
                  },
              }),
    };
}
/** Decode a stable row descriptor; unknown minor fields do not become raw payloads. */
export function parseTimelineItem(value: unknown): TimelineItem {
    const request = object(value);
    const kind = request.kind;
    if (kind !== 'user' && kind !== 'answer' && kind !== 'process' && kind !== 'system') {
        return fail('INVALID_REQUEST');
    }
    const context = request.context === undefined ? undefined : object(request.context);
    if (request.body_omitted !== undefined && request.body_omitted !== 'oversized') {
        return fail('INVALID_REQUEST');
    }
    if (request.body_omitted !== undefined && request.body !== undefined) {
        return fail('INVALID_REQUEST');
    }
    const outcome = request.outcome === undefined ? undefined : object(request.outcome);
    const process = request.process === undefined ? undefined : object(request.process);
    const subagent = request.subagent === undefined ? undefined : object(request.subagent);
    let parsedProcess: TimelineProcess | undefined;
    if (process !== undefined) {
        if (process.state !== undefined && process.state !== 'running' && process.state !== 'done' && process.state !== 'failed') {
            return fail('INVALID_REQUEST');
        }
        parsedProcess = {
            event_type: text(process.event_type, 128),
            ...(process.name === undefined ? {} : { name: displayText(process.name, 128) }),
            ...(process.call_id === undefined ? {} : { call_id: text(process.call_id, 128) }),
            ...(process.category === undefined ? {} : { category: displayText(process.category, 64) }),
            ...(process.detail === undefined ? {} : { detail: displayText(process.detail) }),
            ...(process.state === undefined ? {} : { state: process.state }),
            ...(process.reasoning === undefined ? {} : { reasoning: displayText(process.reasoning, 16000) }),
        };
    }
    let parsedOutcome: TurnOutcome | undefined;
    if (outcome !== undefined) {
        const kind = outcome.kind;
        if (kind !== 'completed' && kind !== 'failed' && kind !== 'aborted' && kind !== 'blocked' && kind !== 'max_tokens' && kind !== 'interrupted') {
            return fail('INVALID_REQUEST');
        }
        parsedOutcome = {
            seq: integer(outcome.seq),
            at: integer(outcome.at),
            kind,
            ...(outcome.code === undefined ? {} : { code: displayText(outcome.code, 80) }),
            ...(outcome.message === undefined ? {} : { message: displayText(outcome.message, 160) }),
        };
    }
    return {
        row_id: token(request.row_id),
        sort_seq: integer(request.sort_seq),
        part: integer(request.part),
        kind,
        revision: token(request.revision),
        source_seqs: array(request.source_seqs, 1000, integer),
        preview: displayText(request.preview),
        ...(request.body === undefined ? {} : { body: bodyRef(request.body) }),
        ...(request.body_omitted === undefined ? {} : { body_omitted: request.body_omitted }),
        ...(request.turn_id === undefined ? {} : { turn_id: token(request.turn_id) }),
        ...(context === undefined ? {} : { context: { row_id: token(context.row_id), preview: displayText(context.preview) } }),
        ...(request.tombstone === undefined ? {} : { tombstone: boolean(request.tombstone) }),
        ...(request.time === undefined ? {} : { time: integer(request.time) }),
        ...(request.images === undefined ? {} : { images: array(request.images, 32, image) }),
        ...(parsedOutcome === undefined ? {} : { outcome: parsedOutcome }),
        ...(parsedProcess === undefined ? {} : { process: parsedProcess }),
        ...(subagent === undefined
            ? {}
            : {
                  subagent: {
                      session_id: id(subagent.session_id),
                      ...(subagent.summary === undefined ? {} : { summary: displayText(subagent.summary) }),
                      ...(subagent.stop_reason === undefined ? {} : { stop_reason: displayText(subagent.stop_reason, 160) }),
                  },
              }),
    };
}
/** Decode one bounded page and reject contradictory continuation metadata. */
export function parseTimelinePage(value: unknown): TimelinePage {
    assertTimelineResultBudget(value);
    const request = object(value);
    const result: TimelinePage = {
        ...state(request),
        items: array(request.items, MAX_TIMELINE_PAGE_ITEMS, parseTimelineItem),
        ranges: array(request.ranges, 200, range),
        gaps: array(request.gaps, 200, range),
        has_more_before: boolean(request.has_more_before),
        has_more_after: boolean(request.has_more_after),
        ...(request.before_cursor === undefined ? {} : { before_cursor: text(request.before_cursor, 2048) }),
        ...(request.after_cursor === undefined ? {} : { after_cursor: text(request.after_cursor, 2048) }),
    };
    const seen = new Set<string>();
    let previous: TimelineItem | undefined;
    for (const item of result.items) {
        if (
            seen.has(item.row_id) ||
            (previous !== undefined && (item.sort_seq < previous.sort_seq || (item.sort_seq === previous.sort_seq && item.part <= previous.part)))
        ) {
            return fail('INVALID_REQUEST');
        }
        seen.add(item.row_id);
        previous = item;
    }
    if (
        result.build_state === 'ready' &&
        ((result.has_more_before && result.before_cursor === undefined) || (result.has_more_after && result.after_cursor === undefined))
    ) {
        return fail('INVALID_REQUEST');
    }
    return result;
}
/** Decode a body block while verifying its exact raw-byte coverage. */
export function parseTimelineBodyChunk(value: unknown): TimelineBodyChunk {
    assertTimelineResultBudget(value);
    const request = object(value);
    const data = displayText(request.data_base64, Math.ceil(MAX_TIMELINE_BODY_CHUNK_BYTES / 3) * 4);
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
        return fail('INVALID_REQUEST');
    }
    const length = (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    const offset = integer(request.offset, MAX_TIMELINE_BODY_BYTES);
    const next = integer(request.next_offset, MAX_TIMELINE_BODY_BYTES);
    const total = integer(request.total_bytes, MAX_TIMELINE_BODY_BYTES);
    const complete = boolean(request.complete);
    if (length > MAX_TIMELINE_BODY_CHUNK_BYTES || next !== offset + length || next > total || complete !== (next === total) || (!complete && length === 0)) {
        return fail('INVALID_REQUEST');
    }
    return {
        ...state(request),
        body_id: token(request.body_id),
        revision: token(request.revision),
        sha256: hash(request.sha256),
        total_bytes: total,
        offset,
        data_base64: data,
        next_offset: next,
        complete,
    };
}
/** Decode an advisory heartbeat without interpreting it as synchronization progress. */
export function parseTimelineStatusFrame(value: unknown): TimelineStatusFrame {
    assertTimelineResultBudget(value);
    const request = object(value);
    if (request.type !== 'timeline.status' || request.heartbeat_ms !== TIMELINE_HEARTBEAT_MS) {
        return fail('INVALID_REQUEST');
    }
    return { ...state(request), type: 'timeline.status', heartbeat_ms: TIMELINE_HEARTBEAT_MS };
}
