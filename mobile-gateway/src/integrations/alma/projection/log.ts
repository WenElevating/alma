/**
 * 单会话物化日志：把 Alma 的可变消息行变成带单调 seq 的追加事件日志。
 *
 * 核心的 `EventService` / `SyncService` 要求 follow 先给 snapshot、之后每个事件
 * 的 seq 连续递增；`mobile.v1` 的 reducer 用 `surface_op: replace` 忽略被替换的
 * 旧记录。因此这里：
 * - 首次按需从线程 active path 消息物化，seq 从 1 开始；
 * - `message_updated` 重新投影该消息，并把新记录以 replace 区间追加（旧记录留在
 *   日志里由客户端忽略），避免整线程重算与 seq 跳号；
 * - 单线程超过上限时丢弃最旧记录但保持 seq 继续递增，snapshot 仍以末尾 seq 为
 *   cursor，历史分页按剩余窗口返回。
 *
 * 首屏只读尾页，较早的页按稳定行锚点回源，连接中断时失效。
 *
 * @module dsh-remote/integrations/alma/log
 */
import type { RawFollowFrame, RawPage, HistoryOptions, RawRecord } from '../../../sessions/ports.ts';
import { randomUUID } from 'node:crypto';
import { fail } from '../../../../protocol/src/index.ts';
import type { AlmaMessageRow, AlmaThreadDetail } from '../client/types.ts';
import type { AlmaDeltaFrame } from './deltas.ts';
import { fingerprintOf } from './ids.ts';
import { compactionRecord, failureRecord, isCompactionCheckpoint, projectMessage, titleRecord, todoRecord, turnEndRecord, turnStartRecord } from './parts.ts';

/** follow 打开时随基线带出的最近记录条数。 */
const SNAPSHOT_WINDOW = 200;
/** 指示消息与 context_compacted 事件到达的时间差上限：超过它就是另一次压缩。 */
const COMPACTION_DEDUPE_WINDOW_MS = 30_000;
type PreviewFrame = AlmaDeltaFrame | { type: 'end'; attemptId: string };

/** 单条消息在日志里的位置与内容指纹。 */
interface MessageRange {
    /** 该消息当前生效记录的起始 seq。 */
    start: number;
    /** 该消息当前生效记录的结束 seq。 */
    end: number;
    /** 投影结果指纹，用于跳过无变化的更新。 */
    fingerprint: string;
}

/** 构造会话日志的选项。 */
export interface SessionLogOptions {
    /** 日志保留的最大记录数；默认 4096。 */
    maxRecords?: number;
    older?: (before: string, signal?: AbortSignal) => Promise<AlmaThreadDetail>;
    reset?: () => void;
}

/**
 * 单会话物化事件日志。
 */
export class SessionLog {
    /** 当前保留的记录（按 seq 升序）。 */
    readonly records: RawRecord[] = [];
    /** 单线程保留上限。 */
    readonly #maxRecords: number;
    /** 每个消息 id 当前生效记录的区间。 */
    readonly #ranges = new Map<string, MessageRange>();
    /** 等待新记录或临时帧的 follow 唤醒器。 */
    readonly #waiters: (() => void)[] = [];
    /** 尚未被 follow 取走的临时流帧。 */
    readonly #listeners = new Set<PreviewFrame[]>();
    #preview?: { id: string; text: string; reasoning: string };
    #nativeStream = false;
    readonly generation = randomUUID();
    readonly #options: SessionLogOptions;
    #invalid = false;
    #loading = false;
    #edge = 1;
    #anchor = '';
    #offset = 0;
    #spill: RawRecord[] = [];
    #fetching: Promise<void> | undefined;
    readonly #pages: { anchor: string; start: number; end: number; offset: number; digest: string }[] = [];
    readonly #cache = new Map<number, RawRecord[]>();

    /** Active subscriptions pin the hot range. */
    get active(): boolean {
        return this.#listeners.size > 0 || this.#fetching !== undefined;
    }

    /** A stale cursor must not survive an upstream disconnect or branch rewrite. */
    invalidate(): void {
        this.#invalid = true;
        for (const wake of this.#waiters.splice(0)) wake();
    }

    /** Retain at most two older pages. Other pages can be read again via their row anchors. */
    #remember(start: number, records: RawRecord[]): void {
        if (this.#cache.size >= 2) {
            const oldest = this.#cache.keys().next();
            if (!oldest.done) this.#cache.delete(oldest.value);
        }
        this.#cache.set(start, records);
    }

    /** Read earlier messages against their immutable row anchor, validating overlap and projection. */
    async #loadOlder(saved?: { anchor: string; start: number; end: number; offset: number; digest: string }, signal?: AbortSignal): Promise<void> {
        const anchor = saved?.anchor ?? this.#anchor;
        const offset = saved?.offset ?? this.#offset;
        const end = saved?.end ?? this.#edge;
        if (!anchor || !this.#options.older) return fail('BASELINE_REQUIRED');
        try {
            const page = await this.#options.older(anchor, signal);
            if (this.#invalid) return fail('BASELINE_REQUIRED');
            const first = page.messages[0];
            if (
                !first ||
                page.messagesOffset === undefined ||
                page.messagesOffset + page.messages.length !== offset ||
                page.messages.some(row => row.id === anchor || row.threadId !== page.id)
            )
                return this.#reset();
            const part = new SessionLog({ maxRecords: Number.MAX_SAFE_INTEGER });
            part.materialize(page.messages, true, page.messagesOffset);
            const start = end - part.length;
            const digest = fingerprintOf(part.records);
            if (start < 1 || (saved && (saved.start !== start || saved.digest !== digest))) return this.#reset();
            const numbered = part.records.map(
                ({ event }, index): RawRecord => ({
                    type: 'event',
                    event: { ...event, seq: start + index },
                })
            );
            if (numbered.length) {
                this.#remember(start, numbered);
                if (!saved) {
                    if (this.#pages.length >= 8192) return this.#reset();
                    this.#pages.push({ start, end, offset, anchor, digest });
                }
            }
            if (!saved) {
                this.#anchor = first.id;
                this.#offset = page.messagesOffset;
                this.#edge = start;
            }
        } catch (error) {
            if ((error as { status?: number }).status === 409) return this.#reset();
            throw error;
        }
    }

    /** Surface a broken anchor as a generation reset, never an empty final page. */
    #reset(): never {
        this.invalidate();
        this.#options.reset?.();
        return fail('BASELINE_REQUIRED');
    }

    /** Share one in-flight page per thread, never renumber an already published event. */
    async readHistory(options: HistoryOptions = {}, signal?: AbortSignal): Promise<RawPage> {
        const upper = Math.min(options.through_seq ?? this.lastSeq, (options.before_seq ?? this.lastSeq + 1) - 1, this.lastSeq);
        for (;;) {
            signal?.throwIfAborted();
            if (this.#invalid) return fail('BASELINE_REQUIRED');
            const first = this.records[0]?.event.seq ?? this.#nextSeq;
            if (upper >= first) return this.history(options);
            const spill = this.#spill[0]?.event.seq;
            const page = this.#pages.find(p => p.start <= upper && upper < p.end);
            const records = spill !== undefined && upper >= spill ? this.#spill : page && this.#cache.get(page.start);
            if (records) {
                const rows = records.filter(row => row.event.seq <= upper);
                const selected = options.max_messages ? rows.slice(-options.max_messages) : rows;
                return { records: selected, hasMore: this.#offset > 0 || (selected[0]?.event.seq ?? 0) > this.#edge };
            }
            if (!page && this.#offset === 0) return { records: [], hasMore: false };
            if (!this.#fetching) {
                this.#fetching = this.#loadOlder(page, signal).finally(() => {
                    this.#fetching = undefined;
                });
            }
            await this.#fetching;
        }
    }
    /** 下一个可用 seq。 */
    #nextSeq = 1;
    /** 当前是否有一个未结束的轮次。 */
    #openTurn = false;
    /** 未结束轮次的首条 `turn/start` 的 seq；用于识别只有开头的空轮次。 */
    #turnStartSeq: number | null = null;

    /**
     * 创建日志。
     *
     * @param options - 保留上限。
     */
    constructor(options: SessionLogOptions = {}) {
        this.#options = options;
        this.#maxRecords = Math.max(32, Math.floor(options.maxRecords ?? 4096));
    }

    /** 当前日志条数。 */
    get length(): number {
        return this.records.length;
    }

    /** 当前末尾 seq；空日志为 0。 */
    get lastSeq(): number {
        return this.#nextSeq - 1;
    }

    /** 是否有未结束的轮次。 */
    get openTurn(): boolean {
        return this.#openTurn;
    }

    /**
     * 从线程 active path 消息物化日志。
     *
     * @param messages - Alma 线程详情里的消息（按顺序）。
     * @param generating - 线程此刻是否仍在生成；true 时保留末尾未结束的轮次。
     */
    materialize(messages: readonly AlmaMessageRow[], generating = false, offset = 0): void {
        this.#loading = true;
        this.#offset = offset;
        this.#anchor = messages[0]?.id ?? '';
        if (offset > 0) {
            this.#nextSeq = this.#edge = 2 ** 40;
            this.#openTurn = true;
        }
        for (const message of messages) {
            this.#appendMessage(message, false);
        }
        if (!generating && this.#openTurn && this.records.length > 0) {
            this.endTurn('completed', this.#lastTime());
        }
        this.#loading = false;
    }

    /**
     * 处理一条新消息（`message_added`）。
     *
     * @param message - 已解析的消息行。
     */
    applyMessageAdded(message: AlmaMessageRow): void {
        this.#settlePreview(message);
        if (this.#ranges.has(message.messageId)) {
            this.applyMessageUpdated(message);
            return;
        }
        this.#appendMessage(message, true);
    }

    /**
     * 处理一条消息更新（`message_updated`）。
     *
     * 重新投影整条消息；内容未变则跳过；有旧区间则追加带 replace 的新记录，
     * 否则按新消息追加。
     *
     * @param message - 已解析的消息行。
     */
    applyMessageUpdated(message: AlmaMessageRow): void {
        this.#settlePreview(message);
        const projected = projectMessage(message);
        if (projected.records.length === 0) {
            // 消息从「含主文本/工具」变成「只剩子代理内联 parts」：用空 assistant/message + surface_op replace
            // 把旧的可见区间替换掉（客户端对空 content 不画气泡），避免旧的子工具行残留在时间线上。
            const existing = this.#ranges.get(message.messageId);
            if (existing !== undefined) {
                const surfaceOp = { op: 'replace', startSeq: existing.start, endSeq: existing.end };
                const emptyRecord: RawRecord = {
                    type: 'event',
                    event: { type: 'assistant/message', seq: 0, time: message.timestamp, data: { message: { content: [] } } },
                };
                const appended = this.#appendRecords([emptyRecord], surfaceOp);
                if (appended.length > 0) {
                    this.#ranges.set(message.messageId, {
                        start: appended[0]!.event.seq,
                        end: appended.at(-1)!.event.seq,
                        fingerprint: 'empty-subagent-only',
                    });
                }
            }
            return;
        }
        const fingerprint = fingerprintOf(projected.records);
        const existing = this.#ranges.get(message.messageId);
        if (existing !== undefined) {
            if (existing.fingerprint === fingerprint) return;
            const surfaceOp = { op: 'replace', startSeq: existing.start, endSeq: existing.end };
            const appended = this.#appendRecords(projected.records, surfaceOp);
            if (appended.length === 0) return;
            this.#ranges.set(message.messageId, {
                start: appended[0]!.event.seq,
                end: appended.at(-1)!.event.seq,
                fingerprint,
            });
            return;
        }
        this.#appendMessage(message, true);
    }

    /**
     * 开始一个轮次（若尚未开始）。
     *
     * @param time - 事件时间。
     */
    beginTurn(time: number): void {
        if (this.#openTurn) return;
        this.#openTurn = true;
        this.#appendRecords([turnStartRecord(time)], undefined);
        this.#turnStartSeq = this.lastSeq;
    }

    /**
     * 结束当前轮次（若存在）。
     *
     * @param kind - 结束原因。
     * @param time - 事件时间。
     * @returns 实际追加了 `turn/end` 返回 true。
     */
    endTurn(kind: 'completed' | 'failed' | 'interrupted', time: number): boolean {
        this.#preview = undefined;
        this.#nativeStream = false;
        if (!this.#openTurn) return false;
        this.#openTurn = false;
        this.#turnStartSeq = null;
        this.#appendRecords([turnEndRecord(kind, time)], undefined);
        return true;
    }

    /**
     * 追加任务清单整表快照。
     *
     * @param todos - 任务项。
     * @param time - 事件时间。
     */
    appendTodo(todos: readonly { content: string; status: string }[], time: number): void {
        this.#appendRecords([todoRecord(todos, time)], undefined);
    }

    /**
     * 追加标题变更。
     *
     * @param title - 新标题。
     * @param time - 事件时间。
     */
    appendTitle(title: string, time: number): void {
        if (title === '') return;
        this.#appendRecords([titleRecord(title, time)], undefined);
    }

    /**
     * 追加一条失败 attempt 记录，供手机渲染失败行。
     *
     * @param message - 失败原因（调用方已裁剪）。
     * @param time - 事件时间。
     */
    appendFailure(message: string, time: number): void {
        this.#appendRecords([failureRecord(message, time)], undefined);
    }

    /**
     * 追加压缩 checkpoint。
     *
     * 指示消息（`message_added`）先到时日志末尾已经是这条线，同一次压缩的
     * `context_compacted` 事件不再重复画一条。
     *
     * @param summary - 可选的压缩摘要。
     * @param time - 事件时间。
     */
    appendCompaction(summary: string, time: number): void {
        if (this.#compactionJustLanded(time)) return;
        this.#appendRecords([compactionRecord(summary, time)], undefined);
    }

    /**
     * 追加一条自定义原始记录（供失败/未来扩展使用）。
     *
     * @param type - 事件类型。
     * @param data - 事件数据。
     * @param time - 事件时间。
     * @param surfaceOp - 可选替换区间。
     * @returns 追加后的记录。
     */
    appendRaw(type: string, data: Record<string, unknown>, time: number, surfaceOp?: unknown): RawRecord {
        const record: RawRecord = { type: 'event', event: { type, seq: 0, time, data } };
        const [appended] = this.#appendRecords([record], surfaceOp);
        return appended!;
    }

    /** Keep a bounded snapshot until Alma commits the corresponding answer. */
    #settlePreview(message: AlmaMessageRow) {
        if (this.#preview && message.role === 'assistant' && message.parts.some(p => (p.type === 'text' || p.type === 'reasoning') && p.text))
            this.#preview = undefined;
    }

    /** A failed or retried attempt must not be concatenated with its replacement. */
    resetPreview(attemptId: string) {
        if (this.#preview?.id !== attemptId) return;
        this.#preview = undefined;
        this.#publish({ type: 'end', attemptId });
    }

    /** Native ACP repeats the whole committed block as message_delta. Only project it when no live stream was received. */
    pushEphemeral(frame: AlmaDeltaFrame, native = false): boolean {
        if (!native && this.#nativeStream) return false;
        if (Buffer.byteLength(frame.chunk.text) > 4096) return false;
        if (native) {
            if (!this.#openTurn) return false;
            this.#nativeStream = true;
            if (this.#preview && this.#preview.id !== frame.attemptId) this.resetPreview(this.#preview.id);
            const preview = (this.#preview ??= { id: frame.attemptId, text: '', reasoning: '' });
            if (frame.chunk.type === 'text-delta') preview.text = (preview.text + frame.chunk.text).slice(-16384);
            else preview.reasoning = (preview.reasoning + frame.chunk.text).slice(-400);
        }
        this.#publish(frame);
        return true;
    }

    #publish(frame: PreviewFrame): void {
        // Each subscriber may lag independently. Bound temporary text to 64 x 4 KiB.
        for (const queue of this.#listeners) {
            const last = queue.at(-1);
            if (
                last?.type === 'chunk' &&
                frame.type === 'chunk' &&
                last.attemptId === frame.attemptId &&
                last.chunk.index === frame.chunk.index &&
                last.chunk.type === frame.chunk.type &&
                Buffer.byteLength(last.chunk.text + frame.chunk.text) <= 4096
            ) {
                last.chunk.text += frame.chunk.text;
            } else {
                if (queue.length >= 64) queue.shift();
                queue.push(frame.type === 'end' ? frame : { ...frame, chunk: { ...frame.chunk } });
            }
        }
        const waiters = this.#waiters.splice(0);
        for (const wake of waiters) wake();
    }

    /**
     * 读取历史分页。
     *
     * @param options - `before_seq` / `through_seq` / `max_messages`。
     * @returns 记录页与是否还有更早记录。
     */
    history(options: HistoryOptions = {}): RawPage {
        const firstSeq = this.records[0]?.event.seq ?? 1;
        const lastSeq = this.lastSeq;
        const before = options.before_seq === undefined ? lastSeq : options.before_seq - 1;
        const upper = Math.min(options.through_seq ?? lastSeq, before);
        const upTo = upper < firstSeq ? [] : this.records.filter(record => record.event.seq <= upper);
        const max = options.max_messages;
        const page = max !== undefined && max > 0 ? upTo.slice(-max) : upTo;
        const hasMore = page.length > 0 ? page[0]!.event.seq > firstSeq : upTo.length > 0;
        return { records: page, hasMore: hasMore || this.#offset > 0 || this.#spill.length > 0 || this.#pages.length > 0 };
    }

    /**
     * 订阅日志：先给 snapshot，再持续产出新记录。
     *
     * @param signal - 取消信号。
     * @returns 异步帧流。
     */
    async *follow(signal: AbortSignal): AsyncIterable<RawFollowFrame> {
        const total = this.lastSeq;
        const slice = this.records.slice(Math.max(0, this.records.length - SNAPSHOT_WINDOW));
        const queue: PreviewFrame[] = [];
        this.#listeners.add(queue);
        let consumedSeq = total;
        const onAbort = (): void => {
            const waiters = this.#waiters.splice(0);
            for (const wake of waiters) wake();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
            if (this.#invalid) return fail('BASELINE_REQUIRED');
            yield {
                type: 'snapshot',
                cursor: total,
                records: slice,
                ...(this.#preview
                    ? {
                          assistantStream: {
                              activeAttempt: {
                                  attemptId: this.#preview.id,
                                  stream: [
                                      { type: 'text-chunks', texts: [this.#preview.text] },
                                      { type: 'reasoning-chunks', texts: [this.#preview.reasoning] },
                                  ],
                              },
                          },
                      }
                    : {}),
                hasMore: slice.length < this.records.length || this.#offset > 0 || this.#spill.length > 0 || this.#pages.length > 0,
            };
            while (!signal.aborted) {
                if (this.#invalid) return fail('BASELINE_REQUIRED');
                const ephemeral = queue.shift();
                if (ephemeral !== undefined) {
                    yield { type: 'assistant-stream', frame: ephemeral };
                    continue;
                }
                let next = this.records.find(record => record.event.seq > consumedSeq);
                if (next === undefined) {
                    await new Promise<void>(resolve => this.#waiters.push(resolve));
                    if (signal.aborted) return;
                    continue;
                }
                while (next !== undefined) {
                    if (this.#invalid || next.event.seq !== consumedSeq + 1) return fail('BASELINE_REQUIRED');
                    consumedSeq = next.event.seq;
                    yield { type: 'event', event: next.event };
                    next = this.records.find(record => record.event.seq > consumedSeq);
                }
            }
        } finally {
            this.#listeners.delete(queue);
            signal.removeEventListener('abort', onAbort);
        }
    }

    /** 未结束轮次是否只有开头的 `turn/start`、尚无任何内容记录。 */
    #openTurnIsEmpty(): boolean {
        return this.#turnStartSeq !== null && this.lastSeq <= this.#turnStartSeq;
    }

    /**
     * 追加一条消息的投影记录。
     *
     * @param message - 消息行。
     * @param live - 是否来自实时通道（实时通道遇到用户消息会开启新轮次）。
     */
    #appendMessage(message: AlmaMessageRow, live: boolean): void {
        const projected = projectMessage(message);
        if (projected.records.length === 0) return;
        // 压缩线不是对话内容：不为它开轮次；实时通道里它还可能紧随同一次压缩的
        // context_compacted 事件到达，不重复画线。历史里的每条指示消息都保留。
        if (!isCompactionCheckpoint(projected.records[0])) {
            if (message.role === 'user') {
                // thread_generating 可能抢先开了一个只有 turn/start 的空轮次：用户消息直接
                // 落进这个轮次（beginTurn 已开则不重复），不要补一个空的 turn/end 再重开。
                if (this.#openTurn && !this.#openTurnIsEmpty()) this.endTurn('completed', projected.time);
                this.beginTurn(projected.time);
            } else if (!this.#openTurn) {
                this.beginTurn(projected.time);
            }
        } else if (live && this.#compactionJustLanded(projected.time)) {
            return;
        }
        const appended = this.#appendRecords(projected.records, undefined);
        if (appended.length === 0) return;
        this.#ranges.set(message.messageId, {
            start: appended[0]!.event.seq,
            end: appended.at(-1)!.event.seq,
            fingerprint: fingerprintOf(projected.records),
        });
    }

    /** 同一次压缩会先后产生指示消息与 context_compacted：末尾刚落了一条线就视为已画。 */
    #compactionJustLanded(time: number): boolean {
        const last = this.records.at(-1);
        return last !== undefined && isCompactionCheckpoint(last) && Math.abs(time - last.event.time) < COMPACTION_DEDUPE_WINDOW_MS;
    }

    /**
     * 给一批记录编号并追加，随后裁剪超限的旧记录、唤醒订阅者。
     *
     * @param records - 未编号记录。
     * @param surfaceOp - 可选替换区间（只挂在第一条新记录上）。
     * @returns 已编号并追加的记录。
     */
    #appendRecords(records: readonly RawRecord[], surfaceOp: unknown): RawRecord[] {
        if (records.length === 0) return [];
        const appended: RawRecord[] = [];
        records.forEach((record, index) => {
            const event: RawRecord['event'] = {
                type: record.event.type,
                seq: this.#nextSeq,
                time: record.event.time,
                data: record.event.data,
                ...(index === 0 && surfaceOp !== undefined ? { surfaceOp } : {}),
            };
            this.#nextSeq += 1;
            const numbered: RawRecord = { type: 'event', event };
            this.records.push(numbered);
            appended.push(numbered);
        });
        if (this.records.length > this.#maxRecords) {
            this.#spill.push(...this.records.splice(0, this.records.length - this.#maxRecords));
            // A live log may contain transient records absent from a historical snapshot.
            // Rebase before dropping those records instead of inventing a false contiguous range.
            if (!this.#loading && this.#options.reset && this.#spill.length > Math.max(this.#maxRecords, 512)) {
                this.#options.reset();
            }
            if (!this.#options.reset && this.#spill.length > this.#maxRecords) this.#spill.splice(0, this.#spill.length - this.#maxRecords);
        }
        const waiters = this.#waiters.splice(0);
        for (const wake of waiters) wake();
        return appended;
    }

    /** 当前日志最后一条记录的时间；空日志取当前时间。 */
    #lastTime(): number {
        return this.records.at(-1)?.event.time ?? Date.now();
    }
}
