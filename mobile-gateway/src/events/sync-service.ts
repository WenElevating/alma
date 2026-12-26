import { createHash, randomUUID } from 'node:crypto';
import { fail, SYNC_HEARTBEAT_MS, ProtocolError } from '../../protocol/src/index.ts';
import type { AckRequest, AuthenticatedDeviceContext, SessionAddress, SessionEvent, SyncCursor, SyncFrame, SyncRequest } from '../../protocol/src/index.ts';
import { boundedStream } from './bounded-stream.ts';
import { withHeartbeat } from './heartbeat.ts';
import { jsonBytes, projectAssistantBaseline, projectAssistantFrame, projectEvent } from './event-projector.ts';
import type { DeliveryCatalog } from '../deliverables/delivery-catalog.ts';
import { fitBackwardWindow } from './event-service.ts';
import { collectReplayWindow } from './replay-window.ts';
import type { SessionAccess, SessionAuthorization, SessionGateway } from '../sessions/ports.ts';
import type { DeviceQueueReservation, SyncCheckpointKey, SyncCheckpointRepository } from './ports.ts';

export const syncGeneration = (hostInstanceId: string, sessionId: string): string =>
    createHash('sha256')
        .update(JSON.stringify([hostInstanceId, sessionId]))
        .digest('hex');

const REPLAY_PAGE_SIZE = 500;
const REPLAY_MAX_EVENTS = 5000;
const REPLAY_MAX_BYTES = 8 * 1024 * 1024;
const PRUNE_INTERVAL_MS = 60_000;

interface Subscription {
    readonly id: string;
    readonly coverageId: string;
    coverageStartSeq: number;
    lastSentSeq: number;
    readonly controller: AbortController;
}

/**
 * Server-side catch-up and real-time handoff: subscribe before reading, prove
 * continuity through public history pagination, then hand over to the buffered
 * live stream. Assistant stream frames stay ephemeral and never occupy seqs.
 */
export class SyncService {
    readonly #gateway: Pick<SessionGateway, 'history' | 'follow' | 'logGeneration'>;
    readonly #sessions: SessionAuthorization;
    readonly #access: SessionAccess;
    readonly #checkpoints: SyncCheckpointRepository;
    readonly #generation: (sessionId: string) => string;
    readonly #subscriptions = new Map<string, Subscription>();
    readonly #maxQueueBytes: number;
    readonly #maxFrameBytes: number;
    readonly #maxReplayEvents: number;
    readonly #maxReplayBytes: number;
    readonly #historyUnavailable: (error: unknown) => boolean;
    readonly #reserve?: DeviceQueueReservation;
    /** 断线补齐窗口的原始字节预留；与排队字节的预留分开。 */
    readonly #reserveReplay?: DeviceQueueReservation;
    /** 心跳周期；生产取协议常量，测试注入小值。0 表示禁用（等价于不请求心跳）。 */
    readonly #heartbeatMs: number;
    /** 交付物元数据富化；未注入时事件保持原样（测试与 ZCode 旧路径）。 */
    readonly #delivery?: DeliveryCatalog;
    #lastPruneAt = 0;

    constructor(options: {
        gateway: Pick<SessionGateway, 'history' | 'follow' | 'logGeneration'>;
        sessions: SessionAuthorization;
        access: SessionAccess;
        checkpoints: SyncCheckpointRepository;
        hostInstanceId?: string;
        maxQueueBytes?: number;
        maxFrameBytes?: number;
        maxReplayEvents?: number;
        maxReplayBytes?: number;
        /** 宿主差异点："会话历史读不到"的错误形态由宿主决定；缺省只认本协议的 ProtocolError。 */
        historyUnavailable?: (error: unknown) => boolean;
        /** Charge projected output and live-tail queues to the device queue budget. */
        reserve?: DeviceQueueReservation;
        /** 断线补齐窗口的原始分页记在独立的补齐预算上；缺省不预留。 */
        reserveReplay?: DeviceQueueReservation;
        /** 心跳周期；缺省取协议常量 `SYNC_HEARTBEAT_MS`。 */
        heartbeatMs?: number;
        /** 交付物元数据富化；由应用装配注入，测试可省略。 */
        delivery?: DeliveryCatalog;
    }) {
        this.#gateway = options.gateway;
        this.#sessions = options.sessions;
        this.#access = options.access;
        this.#checkpoints = options.checkpoints;
        this.#reserve = options.reserve;
        this.#reserveReplay = options.reserveReplay;
        this.#heartbeatMs = options.heartbeatMs ?? SYNC_HEARTBEAT_MS;
        this.#delivery = options.delivery;
        const instanceId = options.hostInstanceId ?? randomUUID();
        this.#generation = sessionId => this.#gateway.logGeneration?.(sessionId) ?? syncGeneration(instanceId, sessionId);
        this.#maxQueueBytes = options.maxQueueBytes ?? 1024 * 1024;
        this.#maxFrameBytes = options.maxFrameBytes ?? 64 * 1024;
        this.#maxReplayEvents = options.maxReplayEvents ?? REPLAY_MAX_EVENTS;
        this.#maxReplayBytes = options.maxReplayBytes ?? REPLAY_MAX_BYTES;
        this.#historyUnavailable = options.historyUnavailable ?? (error => error instanceof ProtocolError && error.code === 'SESSION_NOT_FOUND');
        if (this.#maxQueueBytes < 1024 || this.#maxFrameBytes < 512) fail('INVALID_EVENT_LIMIT');
    }

    /** Cancel startup authorization as well as the live stream using the request and device lifetimes. */
    async sync(context: AuthenticatedDeviceContext, request: SyncRequest, signal: AbortSignal = context.signal): Promise<AsyncIterable<SyncFrame>> {
        const combined = AbortSignal.any([signal, context.signal]);
        combined.throwIfAborted();
        const session = await this.#sessions.authorizeSession(context, request.session_id, 'read.session', combined);
        combined.throwIfAborted();
        this.#access.require(context, 'read.session', session.workspace_id);
        // 心跳包装在内层源与消费泵之间：源安静时按周期补 `session.heartbeat`，
        // 只对显式请求心跳的客户端生效（旧手机收到未知帧会断流，绝不默认下发）。
        const source = (sourceSignal: AbortSignal): AsyncIterable<SyncFrame> => {
            const stream = this.#stream(context, request, session, AbortSignal.any([combined, sourceSignal]));
            if (request.heartbeat !== true || this.#heartbeatMs <= 0) {
                return stream;
            }
            return withHeartbeat(stream, request.session_id, sourceSignal, this.#heartbeatMs);
        };
        return boundedStream(
            source,
            combined,
            this.#maxQueueBytes,
            () => this.#access.require(context, 'read.session', session.workspace_id),
            this.#reserve?.bind(undefined, context)
        );
    }

    async ack(context: AuthenticatedDeviceContext, request: AckRequest): Promise<SyncCursor> {
        const session = await this.#sessions.authorizeSession(context, request.session_id, 'read.session');
        this.#access.require(context, 'read.session', session.workspace_id);
        const generation = this.#generation(request.session_id);
        const subscription = this.#subscriptions.get(this.#subscriptionKey(context, request.consumer_id, request.session_id));
        if (subscription === undefined || subscription.id !== request.subscription_id) return fail('INVALID_REQUEST');
        const cursor = request.cursor;
        if (
            cursor.log_generation !== generation ||
            cursor.coverage_id !== subscription.coverageId ||
            cursor.coverage_start_seq !== subscription.coverageStartSeq ||
            cursor.applied_through_seq > subscription.lastSentSeq
        )
            return fail('INVALID_REQUEST');
        const key: SyncCheckpointKey = {
            device_id: context.device_id,
            consumer_id: request.consumer_id,
            session_id: request.session_id,
            log_generation: generation,
        };
        const stored = this.#checkpoints.get(key);
        const saved = this.#checkpoints.advance(key, cursor, { replaceCoverage: stored?.coverage_id !== cursor.coverage_id });
        this.#pruneIfDue(Date.now());
        return {
            log_generation: generation,
            coverage_id: saved.coverage_id,
            coverage_start_seq: saved.coverage_start_seq,
            applied_through_seq: saved.applied_through_seq,
        };
    }

    pruneStale(now: number, limit?: number): number {
        this.#lastPruneAt = now;
        return this.#checkpoints.prune(now, limit);
    }

    #pruneIfDue(now: number): void {
        if (now - this.#lastPruneAt < PRUNE_INTERVAL_MS) return;
        this.#lastPruneAt = now;
        this.#checkpoints.prune(now);
    }

    async *#stream(
        context: AuthenticatedDeviceContext,
        request: SyncRequest,
        session: { address: SessionAddress; workspace_id: string },
        signal: AbortSignal
    ): AsyncIterable<SyncFrame> {
        const cursor = request.cursor;
        // Subscribe before any read so buffered follow events close the gap the replay window leaves open.
        const subscriptionKey = this.#subscriptionKey(context, request.consumer_id, request.session_id);
        this.#subscriptions.get(subscriptionKey)?.controller.abort();
        const controller = new AbortController();
        // A resume inherits the client's coverage identity so checkpoints keep one
        // continuous coverage across reconnects; fresh baselines mint a new one.
        const subscription: Subscription = {
            id: randomUUID(),
            coverageId: cursor?.coverage_id ?? randomUUID(),
            coverageStartSeq: 0,
            lastSentSeq: -2,
            controller,
        };
        this.#subscriptions.set(subscriptionKey, subscription);
        const combined = AbortSignal.any([signal, controller.signal]);
        const followController = new AbortController();
        const followSignal = AbortSignal.any([combined, followController.signal]);
        let followIterator: AsyncIterator<import('../sessions/ports.ts').RawFollowFrame> | undefined;
        let tailIterator: AsyncIterator<import('../sessions/ports.ts').RawFollowFrame> | undefined;
        try {
            const follow = this.#gateway.follow(session.address, followSignal);
            followIterator = follow[Symbol.asyncIterator]();
            const opening = await followIterator.next();
            const openingFrame = opening.done ? undefined : opening.value;
            if (openingFrame === undefined || openingFrame.type !== 'snapshot' || !Number.isSafeInteger(openingFrame.cursor) || openingFrame.cursor < -1) {
                yield { type: 'session.reset_required', session_id: request.session_id, reason: 'continuity_unproven' };
                return;
            }
            const generation = this.#generation(request.session_id);
            if (cursor !== undefined && cursor.log_generation !== generation) {
                yield { type: 'session.reset_required', session_id: request.session_id, reason: 'host_restarted' };
                return;
            }
            const watermark: number = openingFrame.cursor;
            const snapshotRecords = openingFrame.records;
            // Same fail-closed contract as legacy follow: a snapshot must be contiguous and end at its cut.
            const snapshotSound =
                snapshotRecords.every((record, index, records) => {
                    if (!Number.isSafeInteger(record.event.seq) || record.event.seq < 0) return false;
                    return index === 0 || record.event.seq === records[index - 1]!.event.seq + 1;
                }) &&
                (snapshotRecords.length === 0 || snapshotRecords.at(-1)!.event.seq === watermark);
            if (!snapshotSound) {
                yield { type: 'session.reset_required', session_id: request.session_id, reason: 'continuity_unproven' };
                return;
            }
            // Keep consuming follow while history replay is in flight. The Host-side
            // listener may otherwise accumulate an unbounded hidden backlog. The
            // plugin-owned queue is byte-bounded and shares the subscription signal.
            const replayController = new AbortController();
            const tail = boundedStream(
                tailSignal => {
                    const abortFollow = () => {
                        followController.abort(tailSignal.reason);
                        replayController.abort(tailSignal.reason);
                    };
                    tailSignal.addEventListener('abort', abortFollow, { once: true });
                    if (tailSignal.aborted) abortFollow();
                    return { [Symbol.asyncIterator]: () => followIterator! };
                },
                combined,
                this.#maxQueueBytes,
                () => this.#access.require(context, 'read.session', session.workspace_id),
                this.#reserve?.bind(undefined, context)
            );
            tailIterator = tail[Symbol.asyncIterator]();
            const firstTail = tailIterator.next();
            void firstTail.catch(() => {});
            const mode = cursor === undefined ? 'baseline' : 'resume';
            if (cursor !== undefined && (cursor.applied_through_seq > watermark || cursor.coverage_start_seq > watermark + 1)) {
                yield { type: 'session.reset_required', session_id: request.session_id, reason: 'cursor_out_of_range' };
                return;
            }
            if (mode === 'baseline') {
                const projected = openingFrame.records.map(record => projectEvent(record, request.session_id, generation, this.#maxFrameBytes));
                const baseline = fitBackwardWindow(
                    await this.#enrich(projected),
                    (selected, omitted) => ({
                        type: 'session.baseline' as const,
                        session_id: request.session_id,
                        log_generation: generation,
                        cursor: watermark,
                        records: selected,
                        has_more: openingFrame.hasMore || omitted,
                    }),
                    Math.min(this.#maxFrameBytes, this.#maxQueueBytes)
                );
                subscription.coverageStartSeq = baseline.records.length > 0 ? baseline.records[0]!.seq : watermark + 1;
                yield {
                    type: 'session.sync_started',
                    session_id: request.session_id,
                    subscription_id: subscription.id,
                    log_generation: generation,
                    coverage_id: subscription.coverageId,
                    coverage_start_seq: subscription.coverageStartSeq,
                    mode,
                    target_seq: watermark,
                    ...(request.heartbeat === true && this.#heartbeatMs > 0 ? { heartbeat_ms: this.#heartbeatMs } : {}),
                };
                yield baseline;
                if (openingFrame.assistantStream !== undefined) {
                    yield this.#ephemeral(request.session_id, projectAssistantBaseline(openingFrame.assistantStream, this.#maxFrameBytes));
                }
                yield { type: 'session.caught_up', session_id: request.session_id, subscription_id: subscription.id, cursor: watermark };
                subscription.lastSentSeq = watermark;
            } else {
                subscription.coverageStartSeq = cursor!.coverage_start_seq;
                yield {
                    type: 'session.sync_started',
                    session_id: request.session_id,
                    subscription_id: subscription.id,
                    log_generation: generation,
                    coverage_id: subscription.coverageId,
                    coverage_start_seq: subscription.coverageStartSeq,
                    mode,
                    target_seq: watermark,
                    ...(request.heartbeat === true && this.#heartbeatMs > 0 ? { heartbeat_ms: this.#heartbeatMs } : {}),
                };
                if (openingFrame.assistantStream !== undefined) {
                    yield this.#ephemeral(request.session_id, projectAssistantBaseline(openingFrame.assistantStream, this.#maxFrameBytes));
                }
                if (cursor!.applied_through_seq < watermark) {
                    const window = await collectReplayWindow(
                        this.#gateway,
                        session.address,
                        cursor!.applied_through_seq,
                        watermark,
                        { maxEvents: this.#maxReplayEvents, maxBytes: this.#maxReplayBytes, pageSize: REPLAY_PAGE_SIZE },
                        record => jsonBytes(record),
                        AbortSignal.any([combined, replayController.signal]),
                        () => this.#access.require(context, 'read.session', session.workspace_id),
                        this.#reserveReplay?.bind(undefined, context)
                    );
                    if (window.kind !== 'window') {
                        yield {
                            type: 'session.reset_required',
                            session_id: request.session_id,
                            reason: window.kind === 'budget' ? 'replay_limit' : 'continuity_unproven',
                        };
                        return;
                    }
                    try {
                        for (const record of window.records) {
                            const frame = (await this.#enrich([projectEvent(record, request.session_id, generation, this.#maxFrameBytes)]))[0];
                            yield frame;
                            subscription.lastSentSeq = Math.max(subscription.lastSentSeq, frame.seq);
                        }
                    } finally {
                        window.release?.();
                    }
                }
                yield { type: 'session.caught_up', session_id: request.session_id, subscription_id: subscription.id, cursor: watermark };
                subscription.lastSentSeq = Math.max(subscription.lastSentSeq, watermark);
            }
            // Live phase: the follow iterator buffered everything committed since subscription time.
            let nextExpected = watermark + 1;
            let next = await firstTail;
            while (!next.done) {
                const raw = next.value;
                if (raw.type === 'assistant-stream') {
                    yield this.#ephemeral(request.session_id, projectAssistantFrame(raw.frame, this.#maxFrameBytes));
                    next = await tailIterator.next();
                    continue;
                }
                if (raw.type !== 'event') {
                    next = await tailIterator.next();
                    continue;
                }
                if (raw.event.seq !== nextExpected) {
                    yield { type: 'session.reset_required', session_id: request.session_id, reason: 'continuity_unproven' };
                    return;
                }
                nextExpected = raw.event.seq + 1;
                const frame = (await this.#enrich([projectEvent(raw, request.session_id, generation, this.#maxFrameBytes)]))[0];
                yield frame;
                subscription.lastSentSeq = Math.max(subscription.lastSentSeq, frame.seq);
                next = await tailIterator.next();
            }
        } catch (error) {
            if (error instanceof Error && error.name === 'AbortError') return;
            if (error instanceof ProtocolError && error.code === 'BASELINE_REQUIRED') {
                yield { type: 'session.reset_required', session_id: request.session_id, reason: 'continuity_unproven' };
                return;
            }
            if (this.#historyUnavailable(error)) {
                yield { type: 'session.reset_required', session_id: request.session_id, reason: 'history_unavailable' };
                return;
            }
            throw error;
        } finally {
            if (this.#subscriptions.get(subscriptionKey) === subscription) this.#subscriptions.delete(subscriptionKey);
            controller.abort();
            followController.abort();
            await Promise.resolve(tailIterator?.return?.()).catch(() => {});
            await Promise.resolve(followIterator?.return?.()).catch(() => {});
        }
    }

    /** 交付物元数据富化；未注入 catalog 时原样返回，保持旧路径零开销。 */
    async #enrich(events: SessionEvent[]): Promise<SessionEvent[]> {
        const catalog = this.#delivery;
        if (catalog === undefined || events.length === 0) return events;
        return Promise.all(events.map(event => catalog.enrich(event, this.#maxFrameBytes)));
    }

    #ephemeral(sessionId: string, payload: Record<string, unknown>): SyncFrame {
        const frame: SyncFrame = { type: 'assistant.stream', session_id: sessionId, ephemeral: true, payload };
        if (jsonBytes(frame) > this.#maxFrameBytes) frame.payload = { type: 'redacted', reason: 'oversized_frame' };
        return frame;
    }

    #subscriptionKey(context: AuthenticatedDeviceContext, consumerId: string, sessionId: string): string {
        return `${context.device_id}\u0000${consumerId}\u0000${sessionId}`;
    }
}
