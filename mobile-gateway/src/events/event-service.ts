import { createHash, randomUUID } from 'node:crypto';
import { fail } from '../../protocol/src/index.ts';
import type { AuthenticatedDeviceContext, FollowFrame, SessionEvent } from '../../protocol/src/index.ts';
import type { HistoryOptions, SessionAccess, SessionAuthorization, SessionGateway } from '../sessions/ports.ts';
import { boundedStream } from './bounded-stream.ts';
import { jsonBytes, projectAssistantBaseline, projectAssistantFrame, projectEvent } from './event-projector.ts';
import type { DeliveryCatalog } from '../deliverables/delivery-catalog.ts';
import type { DeviceQueueReservation } from './ports.ts';

export class EventService {
    readonly #gateway: Pick<SessionGateway, 'history' | 'follow' | 'logGeneration'>;
    readonly #sessions: SessionAuthorization;
    readonly #access: SessionAccess;
    readonly #maxQueueBytes: number;
    readonly #maxFrameBytes: number;
    readonly #hostInstanceId: string;
    readonly #reserve?: DeviceQueueReservation;
    readonly #delivery?: DeliveryCatalog;

    constructor(options: {
        gateway: Pick<SessionGateway, 'history' | 'follow' | 'logGeneration'>;
        sessions: SessionAuthorization;
        access: SessionAccess;
        maxQueueBytes?: number;
        maxFrameBytes?: number;
        hostInstanceId?: string;
        reserve?: DeviceQueueReservation;
        delivery?: DeliveryCatalog;
    }) {
        this.#gateway = options.gateway;
        this.#sessions = options.sessions;
        this.#access = options.access;
        this.#maxQueueBytes = options.maxQueueBytes ?? 1024 * 1024;
        this.#maxFrameBytes = options.maxFrameBytes ?? 64 * 1024;
        this.#hostInstanceId = options.hostInstanceId ?? randomUUID();
        this.#reserve = options.reserve;
        this.#delivery = options.delivery;
        if (this.#maxQueueBytes < 1024 || this.#maxFrameBytes < 512) fail('INVALID_EVENT_LIMIT');
    }

    async history(context: AuthenticatedDeviceContext, sessionId: string, options: HistoryOptions = {}, signal?: AbortSignal) {
        validateHistoryOptions(options);
        const session = await this.#sessions.authorizeSession(context, sessionId, 'read.session');
        const combined = signal ? AbortSignal.any([context.signal, signal]) : context.signal;
        combined.throwIfAborted();
        const page = await this.#gateway.history(session.address, options, combined);
        this.#access.require(context, 'read.session', session.workspace_id);
        const generation = this.#generation(sessionId);
        const projected = page.records.map(raw => projectEvent(raw, sessionId, generation, this.#maxFrameBytes));
        const records = await this.#enrich(projected);
        const pageValue = (selected: SessionEvent[], omitted: boolean) => ({
            session_id: sessionId,
            log_generation: generation,
            records: selected,
            has_more: page.hasMore || omitted,
            next_before_seq: (page.hasMore || omitted) && selected.length ? selected[0].seq : null,
        });
        return fitBackwardWindow(records, pageValue, HISTORY_RESPONSE_BUDGET);
    }

    async *follow(context: AuthenticatedDeviceContext, sessionId: string, signal: AbortSignal = context.signal): AsyncIterable<FollowFrame> {
        const session = await this.#sessions.authorizeSession(context, sessionId, 'read.session');
        const combined = AbortSignal.any([signal, context.signal]);
        const getGeneration = () => this.#generation(sessionId);
        const gateway = this.#gateway;
        const maxBytes = this.#maxFrameBytes;
        const baselineBytes = Math.min(maxBytes, this.#maxQueueBytes);
        const enrich = this.#enrich.bind(this);
        const ephemeral = (payload: Record<string, unknown>): FollowFrame => {
            const frame: FollowFrame = { type: 'assistant.stream', session_id: sessionId, ephemeral: true, payload };
            if (jsonBytes(frame) > maxBytes) frame.payload = { type: 'redacted', reason: 'oversized_frame' };
            if (jsonBytes(frame) > maxBytes) fail('FRAME_TOO_LARGE');
            return frame;
        };
        async function* projected(sourceSignal: AbortSignal): AsyncIterable<FollowFrame> {
            let cursor: number | undefined;
            let generation = getGeneration();
            for await (const raw of gateway.follow(session.address, sourceSignal)) {
                if (raw.type === 'snapshot') {
                    generation = getGeneration();
                    if (cursor !== undefined || !Number.isSafeInteger(raw.cursor) || raw.cursor < -1) fail('BASELINE_REQUIRED');
                    cursor = raw.cursor;
                    if (
                        raw.records.some(
                            (record, index, records) =>
                                !Number.isSafeInteger(record.event.seq) ||
                                record.event.seq < 0 ||
                                record.event.seq > raw.cursor ||
                                (index > 0 && record.event.seq !== records[index - 1].event.seq + 1)
                        ) ||
                        (raw.records.length > 0 && raw.records.at(-1)!.event.seq !== raw.cursor)
                    )
                        fail('BASELINE_REQUIRED');
                    const records = await enrich(raw.records.map(record => projectEvent(record, sessionId, generation, maxBytes)));
                    yield fitBackwardWindow(
                        records,
                        (selected, omitted) => ({
                            type: 'session.baseline' as const,
                            session_id: sessionId,
                            log_generation: generation,
                            cursor: raw.cursor,
                            records: selected,
                            has_more: raw.hasMore || omitted,
                        }),
                        baselineBytes
                    );
                    if (raw.assistantStream !== undefined) {
                        yield ephemeral(projectAssistantBaseline(raw.assistantStream, maxBytes));
                    }
                } else {
                    if (cursor === undefined) return fail('BASELINE_REQUIRED');
                    if (raw.type === 'event') {
                        if (raw.event.seq !== cursor + 1) fail('BASELINE_REQUIRED');
                        cursor = raw.event.seq;
                        yield (await enrich([projectEvent(raw, sessionId, generation, maxBytes)]))[0];
                    } else {
                        yield ephemeral(projectAssistantFrame(raw.frame, maxBytes));
                    }
                }
            }
            if (cursor === undefined && !sourceSignal.aborted) fail('BASELINE_REQUIRED');
        }
        yield* boundedStream(
            projected,
            combined,
            this.#maxQueueBytes,
            () => this.#access.require(context, 'read.session', session.workspace_id),
            this.#reserve?.bind(undefined, context)
        );
    }

    /**
     * 交付物元数据富化：只对 `deliverables/presented` 产生新对象，其余事件原样返回。
     *
     * 串行等待会拖慢整批历史；这里并发（≤20 项 × 每事件），由 catalog 自己限时。
     */
    async #enrich(events: SessionEvent[]): Promise<SessionEvent[]> {
        const catalog = this.#delivery;
        if (catalog === undefined || events.length === 0) return events;
        return Promise.all(events.map(event => catalog.enrich(event, this.#maxFrameBytes)));
    }

    #generation(sessionId: string) {
        return (
            this.#gateway.logGeneration?.(sessionId) ??
            createHash('sha256')
                .update(JSON.stringify([this.#hostInstanceId, sessionId]))
                .digest('hex')
        );
    }
}

/**
 * history 响应的 result 字节预算。
 *
 * 客户端把整包（含 JSON-RPC 信封）限在 256 KiB；留在 result 这一侧 240 KiB，
 * 给信封、id、转义和后续字段预留 16 KiB，避免刚好撞线被判成契约违例。
 */
export const HISTORY_RESPONSE_BUDGET = 240 * 1024;

/** Backwards windows retain their newest contiguous suffix; omissions are always advertised. */
export function fitBackwardWindow<T>(records: SessionEvent[], envelope: (records: SessionEvent[], omitted: boolean) => T, budget: number): T {
    const selected: SessionEvent[] = [];
    let used = jsonBytes(envelope([], records.length > 0));
    for (let index = records.length - 1; index >= 0; index--) {
        let item = records[index];
        let bytes = jsonBytes(item);
        if (used + bytes + (selected.length ? 1 : 0) > budget) {
            if (selected.length) break;
            item = { ...item, schema_state: 'redacted', payload: { reason: 'oversized_event' } };
            bytes = jsonBytes(item);
            if (used + bytes > budget) return fail('FRAME_TOO_LARGE');
        }
        selected.push(item);
        used += bytes + (selected.length > 1 ? 1 : 0);
    }
    selected.reverse();
    // next_before_seq can add digits compared with null in an empty history envelope.
    let result = envelope(selected, selected.length < records.length);
    while (jsonBytes(result) > budget && selected.length > 1) {
        selected.shift();
        result = envelope(selected, true);
    }
    if (jsonBytes(result) > budget) return fail('FRAME_TOO_LARGE');
    return result;
}

function validateHistoryOptions(options: HistoryOptions) {
    for (const [key, value] of Object.entries(options)) {
        const minimum = key === 'through_seq' ? -1 : key === 'max_messages' ? 1 : 0;
        if (!['through_seq', 'before_seq', 'max_messages'].includes(key) || !Number.isSafeInteger(value) || value < minimum) fail('INVALID_REQUEST');
    }
    if (options.max_messages !== undefined && options.max_messages > 500) fail('INVALID_REQUEST');
}
