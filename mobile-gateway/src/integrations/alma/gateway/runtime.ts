/**
 * Alma 适配器运行时：共享 HTTP 客户端、每会话物化日志与 `/ws/threads` 事件分发。
 *
 * 会话、审批、提问、压缩等网关共用同一个运行时，保证：
 * - 同一线程只有一份物化日志与一次进行中的物化请求；
 * - `/ws/threads` 只有一条连接，帧按 threadId 分发；
 * - 事件到达时只更新已物化的日志，不为了广播创建新日志（冷线程按需读取）；
 * - 线程日志按 LRU 限制数量，单线程记录上限由 `SessionLog` 控制。
 *
 * @module dsh-remote/integrations/alma/runtime
 */
import { fail } from '../../../../protocol/src/index.ts';
import { AlmaHttpClient } from '../client/http.ts';
import { AlmaSocket, almaWsUrl, type AlmaSocketLike } from '../client/ws.ts';
import { parseMessageRow, parseTodoList, type AlmaThread, type AlmaWsFrame } from '../client/types.ts';
import { normalizeAlmaConfig, type AlmaAdapterConfig } from '../config.ts';
import { throwAlmaError } from '../mapping/errors.ts';
import { deltaFrames } from '../projection/deltas.ts';
import { SessionLog } from '../projection/log.ts';
import { projectMessage } from '../projection/parts.ts';

/** 构造运行时所需的选项。 */
export interface AlmaRuntimeOptions {
    /** 适配器配置。 */
    config: Partial<AlmaAdapterConfig>;
    /** 测试注入的 HTTP 客户端；缺省按配置创建。 */
    http?: AlmaHttpClient;
    /** 测试注入的线程事件 socket；缺省按 `liveEvents` 创建。 */
    threadSocket?: AlmaSocketLike;
    /** 诊断日志；不记录消息正文。 */
    log?: (message: string) => void;
    /** 时间源；测试可注入固定时钟。 */
    now?: () => number;
}

/** 轮次结束/线程状态变化监听器。 */
export type AlmaTurnListener = (threadId: string, state: 'completed' | 'failed' | 'interrupted' | 'idle') => void;

/**
 * Alma 适配器共享运行时。
 */
export class AlmaRuntime {
    /** 归一后的配置。 */
    readonly config: AlmaAdapterConfig;
    /** Alma HTTP 客户端。 */
    readonly http: AlmaHttpClient;
    /** 诊断日志函数。 */
    readonly log: (message: string) => void;
    /** 时间源。 */
    readonly now: () => number;
    /** 每会话物化日志（按访问顺序维护 LRU）。 */
    readonly #logs = new Map<string, SessionLog>();
    /** 进行中的物化请求，避免并发重复读取。 */
    readonly #materializing = new Map<string, Promise<SessionLog>>();
    /** `/ws/threads` 连接。 */
    readonly #threadSocket: AlmaSocketLike | null;
    /** 轮次结束监听器集合。 */
    readonly #turnListeners = new Set<AlmaTurnListener>();
    /** 上一次健康检查看到的 Alma 实例标识。 */
    #almaIdentity: string | undefined;
    /** 是否已启动。 */
    #started = false;
    #closed = false;
    readonly #messages = new Set<(thread: string, id: string) => void>();
    readonly #output = new Set<(thread: string, kind: 'text-delta' | 'reasoning-delta') => void>();
    onOutput(listener: (thread: string, kind: 'text-delta' | 'reasoning-delta') => void): () => void {
        this.#output.add(listener);
        return () => this.#output.delete(listener);
    }
    readonly #reconnected = new Set<() => void>();
    readonly #opening = new Map<string, AlmaWsFrame[]>();
    readonly #rows = new Map<string, Promise<AlmaThread | null>>();
    #epoch = 0;

    /** Observe ACKs even when no mobile subscriber has opened the conversation. */
    onMessage(listener: (thread: string, id: string) => void): () => void {
        this.#messages.add(listener);
        return () => this.#messages.delete(listener);
    }

    /** Revalidate pending operations only after reconnecting to the upstream. */
    onReconnect(listener: () => void): () => void {
        this.#reconnected.add(listener);
        return () => this.#reconnected.delete(listener);
    }

    /** Drop old readers on any discontinuity. A device/version pair is not a process ID. */
    #invalidate(id?: string): void {
        if (id !== undefined) {
            this.#logs.get(id)?.invalidate();
            this.#logs.delete(id);
            this.#opening.delete(id);
            this.#materializing.delete(id);
            this.#rows.delete(id);
            return;
        }
        for (const log of this.#logs.values()) log.invalidate();
        this.#logs.clear();
        this.#opening.clear();
        this.#rows.clear();
        this.#materializing.clear();
    }

    /**
     * 创建运行时。
     *
     * @param options - 配置、注入依赖与日志。
     */
    constructor(options: AlmaRuntimeOptions) {
        this.config = normalizeAlmaConfig(options.config);
        this.log = options.log ?? (() => {});
        this.now = options.now ?? (() => Date.now());
        this.http =
            options.http ??
            new AlmaHttpClient({
                baseUrl: this.config.baseUrl,
                timeoutMs: this.config.requestTimeoutMs,
            });
        if (options.threadSocket !== undefined) {
            this.#threadSocket = options.threadSocket;
        } else if (this.config.liveEvents) {
            this.#threadSocket = new AlmaSocket({
                url: almaWsUrl(this.config.baseUrl, '/ws/threads'),
                onFrame: frame => this.#handleThreadFrame(frame),
                onClose: () => {
                    this.#epoch++;
                    this.#invalidate();
                },
                onOpen: () => {
                    const epoch = this.#epoch;
                    void this.#refreshIdentity(epoch).then(() => {
                        if (this.connected && !this.#closed && epoch === this.#epoch) {
                            for (const listener of this.#reconnected) listener();
                        }
                    });
                },
                log: message => this.log(`threads socket: ${message}`),
                minDelayMs: this.config.reconnectMinMs,
                maxDelayMs: this.config.reconnectMaxMs,
            });
        } else {
            this.#threadSocket = null;
        }
    }

    /**
     * 启动运行时：连接 `/ws/threads` 并记录 Alma 实例身份。
     *
     * 连接失败不阻塞启动：HTTP 轮询/按需读取仍可用，socket 自行重连。
     */
    start(): void {
        if (this.#started) return;
        this.#started = true;
        this.#threadSocket?.start();
    }

    /** 关闭运行时：断开 socket；已物化日志留在内存由宿主关闭回收。 */
    close(): void {
        this.#closed = true;
        this.#invalidate();
        this.#threadSocket?.close();
    }

    /**
     * 注册轮次状态监听器。
     *
     * @param listener - 监听器。
     * @returns 取消注册函数。
     */
    onTurn(listener: AlmaTurnListener): () => void {
        this.#turnListeners.add(listener);
        return () => {
            this.#turnListeners.delete(listener);
        };
    }

    /**
     * 获取或物化一个线程的日志。
     *
     * @param threadId - 线程 id。
     * @param signal - 取消信号。
     * @returns 已物化的日志。
     */
    async logFor(threadId: string, signal?: AbortSignal): Promise<SessionLog> {
        if (this.#closed || (this.config.liveEvents && !this.connected)) return fail('UNAVAILABLE');
        const existing = this.#logs.get(threadId);
        if (existing !== undefined) {
            this.#touch(threadId, existing);
            return existing;
        }
        const pending = this.#materializing.get(threadId);
        if (pending !== undefined) return pending;
        const buffer: AlmaWsFrame[] = [];
        this.#opening.set(threadId, buffer);
        const loading = (async () => {
            let detail;
            try {
                detail = await this.http.getThread(threadId, signal);
                if (
                    detail.messagesTotal !== undefined &&
                    detail.messagesOffset !== undefined &&
                    detail.messagesOffset + detail.messages.length !== detail.messagesTotal
                ) {
                    return fail('BASELINE_REQUIRED');
                }
                // Hidden system rows cannot form the first visible snapshot. Retain just one page.
                while (detail.messagesOffset && !detail.messages.some(row => projectMessage(row).records.length)) {
                    const anchor = detail.messages[0]?.id;
                    if (!anchor || this.#opening.get(threadId) !== buffer) return fail('BASELINE_REQUIRED');
                    const earlier = await this.http.getThread(threadId, signal, anchor);
                    if (
                        !earlier.messages.length ||
                        earlier.messagesOffset === undefined ||
                        earlier.messagesOffset + earlier.messages.length !== detail.messagesOffset
                    )
                        return fail('BASELINE_REQUIRED');
                    detail = earlier;
                }
            } catch (error) {
                throwAlmaError(error, 'SESSION_NOT_FOUND');
            }
            if (this.#opening.get(threadId) !== buffer || this.#closed) return fail('BASELINE_REQUIRED');
            this.#opening.delete(threadId);
            const log = new SessionLog({
                maxRecords: this.config.maxRecordsPerThread,
                older: (anchor, abort) => this.http.getThread(threadId, abort, anchor),
                reset: () => this.#invalidate(threadId),
            });
            log.materialize(detail.messages, detail.isGenerating, detail.messagesOffset ?? 0);
            this.#logs.set(threadId, log);
            for (const frame of buffer) this.#handleThreadFrame(frame, true);
            if (this.#logs.get(threadId) !== log) return fail('BASELINE_REQUIRED');
            this.#trimLogs();
            return log;
        })();
        this.#materializing.set(threadId, loading);
        try {
            return await loading;
        } finally {
            if (this.#materializing.get(threadId) === loading) {
                this.#materializing.delete(threadId);
                this.#opening.delete(threadId);
            }
        }
    }

    /**
     * 取得已物化的日志（不触发读取）。
     *
     * @param threadId - 线程 id。
     * @returns 日志；尚未物化返回 undefined。
     */
    cachedLog(threadId: string): SessionLog | undefined {
        return this.#logs.get(threadId);
    }

    /**
     * 读取线程元数据并映射错误。
     *
     * @param threadId - 线程 id。
     * @param signal - 取消信号。
     * @returns 线程行；不存在返回 null。
     */
    async threadRow(threadId: string, signal?: AbortSignal): Promise<AlmaThread | null> {
        try {
            if (signal) return await this.http.getThreadRow(threadId, signal);
            let reading = this.#rows.get(threadId);
            if (!reading) {
                reading = this.http.getThreadRow(threadId);
                this.#rows.set(threadId, reading);
            }
            try {
                return await reading;
            } finally {
                if (this.#rows.get(threadId) === reading) this.#rows.delete(threadId);
            }
        } catch (error) {
            throwAlmaError(error, 'SESSION_NOT_FOUND');
        }
    }

    /**
     * 向 `/ws/threads` 发送一帧。
     *
     * @param payload - 待发送对象。
     * @returns 已发送返回 true；未连接返回 false。
     */
    sendThreadFrame(payload: unknown): boolean {
        if (this.#threadSocket === null) return false;
        return this.#threadSocket.send(payload);
    }

    /** 当前 `/ws/threads` 是否已连接。 */
    get connected(): boolean {
        return this.#threadSocket?.connected === true;
    }

    /**
     * 处理一帧 `/ws/threads` 事件。
     *
     * @param frame - 已解析帧。
     */
    #handleThreadFrame(frame: AlmaWsFrame, replaying = false): void {
        const time = this.now();
        const data = frame.data as Record<string, unknown> | undefined;
        const id = this.#threadIdOf(data) || (typeof data?.id === 'string' ? data.id : '');
        if (['message_deleted', 'message_rollback', 'thread_messages_reloaded', 'thread_deleted', 'thread_workspace_set'].includes(frame.type)) {
            if (id) this.#invalidate(id);
            return;
        }
        const buffered = this.#opening.get(id);
        if (buffered) {
            if (buffered.length >= 256) this.#invalidate(id);
            else buffered.push(frame);
        }
        const turn = (thread: string, state: Parameters<AlmaTurnListener>[1]) => {
            if (!replaying) this.#emitTurn(thread, state);
        };
        switch (frame.type) {
            case 'generating_snapshot': {
                const ids = Array.isArray((frame.data as Record<string, unknown> | undefined)?.ids)
                    ? ((frame.data as Record<string, unknown>).ids as unknown[])
                    : [];
                for (const id of ids) {
                    if (typeof id !== 'string') continue;
                    const log = this.#logs.get(id);
                    if (log !== undefined) log.beginTurn(time);
                }
                return;
            }
            case 'message_added': {
                const message = parseMessageRow(frame.data);
                if (message === null) return;
                const log = this.#logs.get(message.threadId);
                if (!replaying && message.role === 'user' && typeof message.metadata.optimisticId === 'string') {
                    for (const listener of this.#messages) listener(message.threadId, message.metadata.optimisticId);
                }
                if (log !== undefined) log.applyMessageAdded(message);
                return;
            }
            case 'message_updated': {
                const message = parseMessageRow(frame.data);
                if (message === null) return;
                const log = this.#logs.get(message.threadId);
                if (log !== undefined) log.applyMessageUpdated(message);
                return;
            }
            case 'agent_preview': {
                const log = this.#logs.get(id);
                if (!log || !data) return;
                const { attemptId, kind, index, text } = data;
                if (typeof attemptId !== 'string' || !attemptId || attemptId.length > 128) return;
                if (kind === 'reset') return log.resetPreview(attemptId);
                if (
                    (kind !== 'text-delta' && kind !== 'reasoning-delta') ||
                    typeof text !== 'string' ||
                    !text ||
                    typeof index !== 'number' ||
                    !Number.isSafeInteger(index) ||
                    index < 0
                )
                    return;
                if (log.pushEphemeral({ type: 'chunk', attemptId, chunk: { type: kind, index, text } }, true) && !replaying) {
                    for (const listener of this.#output) listener(id, kind);
                }
                return;
            }
            case 'message_delta': {
                const data = frame.data as Record<string, unknown> | undefined;
                const threadId = typeof data?.threadId === 'string' ? data.threadId : '';
                const log = this.#logs.get(threadId);
                if (log === undefined) return;
                for (const delta of deltaFrames(data)) {
                    if (log.pushEphemeral(delta) && !replaying) for (const listener of this.#output) listener(threadId, delta.chunk.type);
                }
                return;
            }
            case 'thread_generating': {
                const data = frame.data as Record<string, unknown> | undefined;
                const threadId = typeof data?.id === 'string' ? data.id : '';
                const generating = data?.isGenerating === true;
                if (threadId === '') return;
                if (generating) this.#logs.get(threadId)?.beginTurn(time);
                else if (data?.reason !== 'reset') turn(threadId, 'idle');
                return;
            }
            case 'generation_completed': {
                const threadId = this.#threadIdOf(frame.data);
                if (threadId === '') return;
                this.#logs.get(threadId)?.endTurn('completed', time);
                turn(threadId, 'completed');
                return;
            }
            case 'generation_error': {
                const threadId = this.#threadIdOf(frame.data);
                if (threadId === '') return;
                const log = this.#logs.get(threadId);
                if (log !== undefined) {
                    if (!log.openTurn) log.beginTurn(time);
                    const reason = String((frame.data as Record<string, unknown> | undefined)?.error ?? '');
                    const message = /model|模型/iu.test(reason)
                        ? '模型不可用，请重新选择模型'
                        : /401|403|unauthori[sz]ed|api key/iu.test(reason)
                          ? '请在桌面检查模型授权'
                          : '回复失败，请检查桌面连接和会话设置';
                    log.appendFailure(message, time);
                    log.endTurn('failed', time);
                }
                turn(threadId, 'failed');
                return;
            }
            case 'generation_stopped': {
                const threadId = this.#threadIdOf(frame.data);
                if (threadId === '') return;
                this.#logs.get(threadId)?.endTurn('interrupted', time);
                turn(threadId, 'interrupted');
                return;
            }
            case 'todo_update': {
                const data = frame.data as Record<string, unknown> | undefined;
                const threadId = typeof data?.threadId === 'string' ? data.threadId : '';
                const log = this.#logs.get(threadId);
                if (log === undefined) return;
                log.appendTodo(parseTodoList(data), time);
                return;
            }
            case 'context_compacted': {
                const threadId = this.#threadIdOf(frame.data);
                if (threadId === '') return;
                const log = this.#logs.get(threadId);
                if (log === undefined) return;
                const count = Number((frame.data as Record<string, unknown> | undefined)?.compactedMessageCount ?? 0);
                log.appendCompaction(Number.isFinite(count) && count > 0 ? `已压缩 ${Math.round(count)} 条消息` : '', time);
                return;
            }
            case 'title_generated': {
                const data = frame.data as Record<string, unknown> | undefined;
                const threadId = typeof data?.id === 'string' ? data.id : '';
                const title = typeof data?.title === 'string' ? data.title : '';
                this.#logs.get(threadId)?.appendTitle(title, time);
                return;
            }
            default:
                return;
        }
    }

    /**
     * 从事件 data 里取线程 id（多数事件用 `threadId`）。
     *
     * @param data - 帧数据。
     * @returns 线程 id；缺失为空串。
     */
    #threadIdOf(data: unknown): string {
        const record = data as Record<string, unknown> | undefined;
        return typeof record?.threadId === 'string' ? record.threadId : '';
    }

    /**
     * 通知轮次监听器。
     *
     * @param threadId - 线程 id。
     * @param state - 新状态。
     */
    #emitTurn(threadId: string, state: 'completed' | 'failed' | 'interrupted' | 'idle'): void {
        for (const listener of this.#turnListeners) {
            try {
                listener(threadId, state);
            } catch (error) {
                this.log(`turn listener failed: ${error instanceof Error ? error.message : 'unknown'}`);
            }
        }
    }

    /** 刷新 Alma 实例身份；身份变化时丢弃物化日志，让客户端按新日志重取基线。 */
    async #refreshIdentity(epoch: number): Promise<void> {
        try {
            const health = await this.http.health();
            if (epoch !== this.#epoch || this.#closed) return;
            const identity = health.deviceId + ':' + (health.instanceId || health.version);
            if (this.#almaIdentity !== undefined && this.#almaIdentity !== identity) {
                this.#invalidate();
                this.log('alma identity changed; materialized logs cleared');
            }
            this.#almaIdentity = identity;
        } catch {
            // 健康检查失败不阻塞：后续请求会按 UNAVAILABLE 暴露。
        }
    }

    /**
     * 把线程日志移到 LRU 末尾，并在超限时淘汰最旧的非当前项。
     *
     * @param threadId - 刚访问的线程。
     * @param log - 日志。
     */
    #touch(threadId: string, log: SessionLog): void {
        this.#logs.delete(threadId);
        this.#logs.set(threadId, log);
        this.#trimLogs();
    }

    /** 按 LRU 上限淘汰最旧日志。 */
    #trimLogs(): void {
        while (this.#logs.size > this.config.maxCachedThreads) {
            const id = [...this.#logs].slice(0, -1).find(([, log]) => !log.active)?.[0];
            if (!id) break;
            this.#invalidate(id);
        }
    }
}

/**
 * 从任意错误中取可读消息（仅用于日志，不含请求正文）。
 *
 * @param error - 捕获异常。
 * @returns 简短消息。
 */
export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
