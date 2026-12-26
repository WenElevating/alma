/**
 * 宿主侧日志中枢：环形缓冲 + JSONL 落盘 + 订阅推送 + 设备归属过滤。
 *
 * 时间是两条轴：`at`（墙钟，给人看）与 `mono`（进程内毫秒，给合并排序）。
 * 落盘刻意「每批打开 → 写完 → 关闭」，不长期持有句柄：Windows 上长期占用会让
 * 运行中的日志无法 tail/复制/删除，而排查日志的前提正是运行时就能读。
 *
 * @module dsh-remote/diagnostics/log-hub
 */

import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
    LOG_CODES,
    LOG_LIMITS,
    LOG_SCHEMA_VERSION,
    fail,
    isLogLevelAtLeast,
    type LogEntry,
    type LogLevel,
    type LogTailArgs,
} from '../../protocol/src/index.ts';
import { redactError, redactMap } from './redact.ts';
import { currentRequestScope, type LogRequestScope } from './request-scope.ts';

/** 环形缓冲条数。 */
export const DEFAULT_RING_SIZE = 2000;
/** 单文件上限（4 MiB）。 */
export const DEFAULT_MAX_BYTES_PER_FILE = 4 * 1024 * 1024;
/** 保留文件数。 */
export const DEFAULT_MAX_FILES = 10;
/** 待写队列上限：超出丢最旧并计数。 */
export const DEFAULT_MAX_QUEUE_LINES = 5000;

/** 中枢选项。 */
export interface LogHubOptions {
    /** 落盘目录；`undefined` 表示只留内存环。 */
    dir?: string | undefined;
    /** 是否落盘。 */
    enabled?: boolean;
    /** 落盘的最低级别（环里始终留全部）：默认 info。 */
    minFileLevel?: LogLevel;
    ringSize?: number;
    maxBytesPerFile?: number;
    maxFiles?: number;
    maxQueueLines?: number;
    /** 宿主实例标识，写进每条记录便于区分进程。 */
    hostInstanceId: string;
    /** 墙钟（测试可注入）。 */
    now?: () => number;
    /** 进程内毫秒（测试可注入）。 */
    mono?: () => number;
}

/** 一条宿主记录的输入。 */
export interface LogRecordInput {
    level: LogLevel;
    code: string;
    scope: string;
    /** 关联标识；省略时取当前请求作用域。 */
    context?: LogRequestScope;
    data?: Record<string, unknown>;
    error?: unknown;
    build?: Record<string, unknown>;
}

/** 查询条件。 */
export interface LogFilter {
    afterSeq?: number;
    minLevel?: LogLevel;
    traceId?: string;
    sessionId?: string;
    /** 给定时只返回该设备的条目；设备永远看不到别的设备的。 */
    deviceId?: string;
    max?: number;
}

/** 落盘状态快照，用于 `diagnostics()`。 */
export interface LogHubSnapshot {
    dir: string | null;
    enabled: boolean;
    entries: number;
    dropped: number;
}

/** 把结构化字段裁到 8 KiB 内：超长只留大小与预览。 */
export function trimData(input: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (input === undefined) return undefined;
    const keys = Object.keys(input);
    if (keys.length === 0) return undefined;
    const redacted = redactMap(input);
    let encoded: string;
    try {
        encoded = JSON.stringify(redacted);
    } catch {
        return { _unencodable: true };
    }
    const bytes = Buffer.byteLength(encoded, 'utf8');
    if (bytes <= LOG_LIMITS.maxDataBytes) return redacted;
    return { _truncated: true, truncated_bytes: bytes, _preview: encoded.slice(0, LOG_LIMITS.previewChars) };
}

/** 一条记录序列化成 JSONL 行；不可序列化时退化成最小行，绝不抛。 */
export function entryLine(entry: LogEntry): string {
    try {
        return `${JSON.stringify(entry)}\n`;
    } catch {
        return `${JSON.stringify({
            v: LOG_SCHEMA_VERSION,
            seq: entry.seq,
            at: entry.at,
            mono: entry.mono,
            side: entry.side,
            level: entry.level,
            code: entry.code,
            scope: entry.scope,
            data: { _unserializable: true },
        })}\n`;
    }
}

/** 在字节预算内取最新的连续窗口（保持时间升序）；给 `logBundle` 用。 */
export function fitEntryWindow(entries: readonly LogEntry[], budget: number): LogEntry[] {
    const selected: LogEntry[] = [];
    let used = 2;
    for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index];
        const bytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
        if (used + bytes > budget) break;
        selected.push(entry);
        used += bytes;
    }
    selected.reverse();
    return selected;
}

const fileName = (seq: number) => `host-${String(seq).padStart(4, '0')}.jsonl`;

/** 宿主日志中枢。 */
export class LogHub {
    readonly #dir: string | undefined;
    readonly #enabled: boolean;
    readonly #minFileLevel: LogLevel;
    readonly #ringSize: number;
    readonly #maxBytesPerFile: number;
    readonly #maxFiles: number;
    readonly #maxQueueLines: number;
    readonly #hostInstanceId: string;
    readonly #now: () => number;
    readonly #mono: () => number;
    #ring: LogEntry[] = [];
    #listeners = new Set<(entry: LogEntry) => void>();
    #queue: string[] = [];
    #seq = 0;
    #fileSeq = 0;
    #fileBytes = 0;
    #written = 0;
    #droppedTotal = 0;
    #pendingDropped = 0;
    #writing: Promise<void> = Promise.resolve();
    #scheduled = false;
    #closed = false;
    #fileBroken = false;
    #lastSinkFailureAt = 0;

    constructor(options: LogHubOptions) {
        this.#dir = options.dir;
        this.#enabled = options.enabled !== false && options.dir !== undefined;
        this.#minFileLevel = options.minFileLevel ?? 'info';
        this.#ringSize = options.ringSize ?? DEFAULT_RING_SIZE;
        this.#maxBytesPerFile = options.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE;
        this.#maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
        this.#maxQueueLines = options.maxQueueLines ?? DEFAULT_MAX_QUEUE_LINES;
        this.#hostInstanceId = options.hostInstanceId;
        this.#now = options.now ?? (() => Date.now());
        this.#mono = options.mono ?? (() => Math.round(performance.now()));
    }

    /** 落盘目录。 */
    get dir(): string | undefined {
        return this.#enabled ? this.#dir : undefined;
    }

    /** 已写入文件的行数。 */
    get written(): number {
        return this.#written;
    }

    /** 累计丢弃条数（环形溢出 + 队列溢出 + 超长行）。 */
    get dropped(): number {
        return this.#droppedTotal;
    }

    /** 当前环里的条数。 */
    get size(): number {
        return this.#ring.length;
    }

    /** 建目录、接上已有文件编号并清理超期文件。 */
    async init(): Promise<void> {
        if (!this.#enabled || this.#dir === undefined) return;
        try {
            await mkdir(this.#dir, { recursive: true });
            const names = await readdir(this.#dir);
            for (const name of names) {
                const match = /^host-(\d+)\.jsonl$/.exec(name);
                if (match !== null) this.#fileSeq = Math.max(this.#fileSeq, Number(match[1]));
            }
            await this.#prune(0);
        } catch (error) {
            // 目录不可用：退化成只留内存环，绝不因此起不来。
            this.#fileBroken = true;
            this.#sinkFailure(error);
        }
    }

    /** 记一条宿主侧的记录。 */
    record(input: LogRecordInput): LogEntry {
        const context = input.context ?? currentRequestScope() ?? {};
        let entry: LogEntry;
        try {
            entry = this.#build(input, context);
        } catch (error) {
            entry = this.#fallback(input.level, input.code);
            this.#sinkFailure(error);
        }
        this.#append(entry);
        return entry;
    }

    /** 记一条插件自身的记录（scope 用插件名）。 */
    plugin(
        code: string,
        data?: Record<string, unknown>,
        options: { level?: LogLevel; scope?: string; error?: unknown; context?: LogRequestScope } = {}
    ): LogEntry {
        return this.record({
            level: options.level ?? 'info',
            code,
            scope: options.scope ?? 'dsh-remote',
            ...(data === undefined ? {} : { data }),
            ...(options.error === undefined ? {} : { error: options.error }),
            ...(options.context === undefined ? {} : { context: options.context }),
        });
    }

    /** 按条件取快照（时间升序）。 */
    entries(filter: LogFilter = {}): LogEntry[] {
        const matched = this.#ring.filter(entry => this.#match(entry, filter));
        if (filter.max === undefined || matched.length <= filter.max) return matched;
        return matched.slice(matched.length - filter.max);
    }

    /**
     * `logTail` 的历史窗口：先校验归属（越权直接 FORBIDDEN），再取窗口。
     * @param args - 已解析的入参。
     * @param deviceId - 调用方设备；`undefined` 表示 owner。
     */
    tail(args: LogTailArgs, deviceId?: string): LogEntry[] {
        this.#assertOwned(args, deviceId);
        return this.entries({
            ...(args.after_seq === undefined ? {} : { afterSeq: args.after_seq }),
            ...(args.level === undefined ? {} : { minLevel: args.level }),
            ...(args.trace_id === undefined ? {} : { traceId: args.trace_id }),
            ...(args.session_id === undefined ? {} : { sessionId: args.session_id }),
            ...(deviceId === undefined ? {} : { deviceId }),
            max: args.max ?? 200,
        });
    }

    /**
     * `logTail` 的流：首包补发历史，然后实时推送，断流即退订。
     * @param args - 已解析的入参。
     * @param deviceId - 调用方设备；`undefined` 表示 owner。
     * @param signal - 传输取消信号。
     */
    async *follow(args: LogTailArgs, deviceId: string | undefined, signal: AbortSignal, reserve?: (bytes: number) => () => void): AsyncIterable<LogEntry> {
        const filter: LogFilter = {
            ...(args.level === undefined ? {} : { minLevel: args.level }),
            ...(args.trace_id === undefined ? {} : { traceId: args.trace_id }),
            ...(args.session_id === undefined ? {} : { sessionId: args.session_id }),
            ...(deviceId === undefined ? {} : { deviceId }),
        };
        let last = args.after_seq ?? 0;
        for (const entry of this.tail(args, deviceId)) {
            if (signal.aborted) {
                return;
            }
            last = Math.max(last, entry.seq);
            yield entry;
        }
        if (signal.aborted) return;
        const pending: { entry: LogEntry; release: () => void }[] = [];
        let pendingBytes = 0;
        let failure: unknown;
        let currentRelease: (() => void) | undefined;
        let wake: (() => void) | undefined;
        /** Abort also frees a generator suspended at yield, without another consumer pull. */
        const clear = (): void => {
            currentRelease?.();
            currentRelease = undefined;
            for (const item of pending) {
                item.release();
            }
            pending.length = 0;
        };
        const listener = (entry: LogEntry) => {
            if (failure !== undefined || signal.aborted || entry.seq <= last || !this.#match(entry, filter)) return;
            try {
                const bytes = Buffer.byteLength(JSON.stringify(entry));
                if (pendingBytes + bytes > 1024 * 1024) {
                    fail('SLOW_CONSUMER');
                }
                const reserved = reserve?.(bytes);
                pendingBytes += bytes;
                let held = true;
                /** Each retained callback value has exactly one release across abort and yield. */
                const release = (): void => {
                    if (!held) {
                        return;
                    }
                    held = false;
                    pendingBytes -= bytes;
                    reserved?.();
                };
                pending.push({ entry, release });
            } catch (error) {
                failure = error;
                unsubscribe();
                clear();
            }
            wake?.();
        };
        const unsubscribe = this.subscribe(listener);
        /** Reject further logging callbacks and reclaim their retained bytes immediately. */
        const abort = (): void => {
            unsubscribe();
            clear();
            wake?.();
        };
        signal.addEventListener('abort', abort, { once: true });
        try {
            while (!signal.aborted) {
                if (failure !== undefined) {
                    throw failure;
                }
                if (pending.length === 0) {
                    await new Promise<void>(resolve => {
                        wake = resolve;
                    });
                    wake = undefined;
                    continue;
                }
                while (pending.length > 0 && !signal.aborted) {
                    const item = pending.shift()!;
                    currentRelease = item.release;
                    try {
                        last = Math.max(last, item.entry.seq);
                        yield item.entry;
                    } finally {
                        item.release();
                        currentRelease = undefined;
                    }
                }
            }
        } finally {
            signal.removeEventListener('abort', abort);
            unsubscribe();
            clear();
        }
    }

    /** 订阅新记录；返回退订函数。 */
    subscribe(listener: (entry: LogEntry) => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    /** 等落盘队列写完。 */
    async flush(): Promise<void> {
        for (;;) {
            this.#schedule();
            await this.#writing;
            if (this.#queue.length === 0 && !this.#scheduled) break;
        }
    }

    /** 收尾：先把队列写完再拒绝新写入。 */
    async close(): Promise<void> {
        if (this.#closed) return;
        await this.flush();
        this.#closed = true;
        this.#listeners.clear();
    }

    /** `diagnostics()` 用的落盘状态。 */
    snapshot(): LogHubSnapshot {
        return { dir: this.dir ?? null, enabled: this.#enabled, entries: this.#ring.length, dropped: this.#droppedTotal };
    }

    #build(input: LogRecordInput, context: LogRequestScope): LogEntry {
        const seq = ++this.#seq;
        const pending = this.#pendingDropped;
        this.#pendingDropped = 0;
        const build = input.build;
        const data = trimData(input.data);
        const error = input.error === undefined ? undefined : redactError(input.error, LOG_LIMITS.maxStackBytes);
        const trace = context.trace_id;
        const span = context.span_id;
        const parent = context.parent_span_id;
        return {
            v: LOG_SCHEMA_VERSION,
            seq,
            at: new Date(this.#now()).toISOString(),
            mono: this.#mono(),
            side: 'host',
            level: input.level,
            code: input.code.slice(0, LOG_LIMITS.maxCodeLength),
            scope: input.scope.slice(0, LOG_LIMITS.maxScopeLength),
            ...(trace === undefined ? {} : { trace_id: trace }),
            ...(span === undefined ? {} : { span_id: span }),
            ...(parent === undefined ? {} : { parent_span_id: parent }),
            ...(context.session_id === undefined ? {} : { session_id: context.session_id }),
            ...(context.command_id === undefined ? {} : { command_id: context.command_id }),
            ...(context.rpc_id === undefined ? {} : { rpc_id: context.rpc_id }),
            ...(context.device_id === undefined ? {} : { device_id: context.device_id }),
            host_instance_id: this.#hostInstanceId,
            ...(data === undefined ? {} : { data }),
            ...(error === undefined ? {} : { error }),
            ...(build === undefined ? {} : { build }),
            ...(pending > 0 ? { dropped: pending } : {}),
        };
    }

    #fallback(level: LogLevel, code: string): LogEntry {
        return {
            v: LOG_SCHEMA_VERSION,
            seq: ++this.#seq,
            at: new Date(this.#now()).toISOString(),
            mono: this.#mono(),
            side: 'host',
            level,
            code: code.slice(0, LOG_LIMITS.maxCodeLength),
            scope: 'log',
            host_instance_id: this.#hostInstanceId,
            data: { _unbuildable: true },
        };
    }

    #append(entry: LogEntry): void {
        if (this.#closed) return;
        this.#pushRing(entry);
        for (const listener of this.#listeners) {
            try {
                listener(entry);
            } catch {
                /* 订阅者自身失败不影响其它订阅者与写入 */
            }
        }
        if (!this.#enabled) return;
        // 落盘按配置的最低级别过滤；环里始终留全部，诊断页才能看到 debug。
        if (!isLogLevelAtLeast(entry.level, this.#minFileLevel)) return;
        const line = entryLine(entry);
        if (Buffer.byteLength(line, 'utf8') > LOG_LIMITS.maxLineBytes) {
            this.#droppedTotal++;
            this.#pendingDropped++;
            return;
        }
        if (this.#queue.length >= this.#maxQueueLines) {
            this.#queue.shift();
            this.#droppedTotal++;
            this.#pendingDropped++;
        }
        this.#queue.push(line);
        this.#schedule();
    }

    #pushRing(entry: LogEntry): void {
        if (this.#ringSize <= 0) return;
        while (this.#ring.length >= this.#ringSize) {
            this.#ring.shift();
            this.#droppedTotal++;
            this.#pendingDropped++;
        }
        this.#ring.push(entry);
    }

    #match(entry: LogEntry, filter: LogFilter): boolean {
        if (filter.afterSeq !== undefined && entry.seq <= filter.afterSeq) return false;
        if (filter.minLevel !== undefined && !isLogLevelAtLeast(entry.level, filter.minLevel)) return false;
        if (filter.traceId !== undefined && entry.trace_id !== filter.traceId) return false;
        if (filter.sessionId !== undefined && entry.session_id !== filter.sessionId) return false;
        if (filter.deviceId !== undefined && entry.device_id !== filter.deviceId) return false;
        return true;
    }

    /** 设备只能读自己发起的条目：显式指定别人的 trace/会话即 FORBIDDEN。 */
    #assertOwned(args: LogTailArgs, deviceId: string | undefined): void {
        if (deviceId === undefined) return;
        if (args.trace_id === undefined && args.session_id === undefined) return;
        const scopeMatch = (entry: LogEntry) =>
            (args.trace_id === undefined || entry.trace_id === args.trace_id) && (args.session_id === undefined || entry.session_id === args.session_id);
        const foreign = this.#ring.some(entry => !(entry.device_id === deviceId) && scopeMatch(entry));
        if (!foreign) return;
        const own = this.#ring.some(entry => entry.device_id === deviceId && scopeMatch(entry));
        if (!own) fail('FORBIDDEN');
    }

    #schedule(): void {
        if (this.#scheduled || !this.#enabled || this.#fileBroken || this.#queue.length === 0) return;
        this.#scheduled = true;
        this.#writing = this.#writing.then(async () => {
            this.#scheduled = false;
            await this.#writeBatch();
        });
    }

    /** 一批写入：打开 → 写完 → 关闭；跨文件时按大小轮转。 */
    async #writeBatch(): Promise<void> {
        const dir = this.#dir;
        if (dir === undefined || this.#queue.length === 0) return;
        const lines = this.#queue.splice(0, this.#queue.length);
        let offset = 0;
        try {
            while (offset < lines.length) {
                const batch: string[] = [];
                let bytes = 0;
                while (offset < lines.length) {
                    const line = lines[offset];
                    const size = Buffer.byteLength(line, 'utf8');
                    if (batch.length > 0 && this.#fileBytes + bytes + size > this.#maxBytesPerFile) break;
                    batch.push(line);
                    bytes += size;
                    offset++;
                }
                await writeFile(join(dir, fileName(this.#fileSeq)), batch.join(''), { flag: 'a' });
                this.#fileBytes += bytes;
                this.#written += batch.length;
                this.#lastSinkFailureAt = 0;
                if (this.#fileBytes >= this.#maxBytesPerFile) {
                    this.#fileSeq++;
                    this.#fileBytes = 0;
                    await this.#prune(1);
                }
            }
        } catch (error) {
            const lost = lines.length - offset;
            if (lost > 0) {
                this.#droppedTotal += lost;
                this.#pendingDropped += lost;
            }
            this.#sinkFailure(error);
        }
    }

    /** 只保留最后 `maxFiles` 个文件；`reserved` 是即将新建、还没出现的名额。 */
    async #prune(reserved: number): Promise<void> {
        const dir = this.#dir;
        if (dir === undefined) return;
        try {
            const names = await readdir(dir);
            const files = names
                .map(name => ({ name, seq: /^host-(\d+)\.jsonl$/.exec(name) }))
                .filter((item): item is { name: string; seq: RegExpExecArray } => item.seq !== null)
                .map(item => ({ name: item.name, seq: Number(item.seq[1]) }))
                .sort((a, b) => b.seq - a.seq);
            const keep = Math.max(0, this.#maxFiles - reserved);
            for (const file of files.slice(keep)) {
                try {
                    await unlink(join(dir, file.name));
                } catch {
                    /* 删不掉就留着，下一轮再试 */
                }
            }
        } catch (error) {
            this.#sinkFailure(error);
        }
    }

    #sinkFailure(error: unknown): void {
        // 落盘自身的故障只记一条到环里，绝不再走落盘，避免递归；
        // 持续失败时按 5 秒一次去重，避免把环刷满。
        if (this.#closed) return;
        const now = this.#now();
        if (this.#lastSinkFailureAt !== 0 && now - this.#lastSinkFailureAt < 5000) return;
        this.#lastSinkFailureAt = now;
        const entry: LogEntry = {
            v: LOG_SCHEMA_VERSION,
            seq: ++this.#seq,
            at: new Date(now).toISOString(),
            mono: this.#mono(),
            side: 'host',
            level: 'error',
            code: LOG_CODES.logSinkFailed,
            scope: 'log',
            host_instance_id: this.#hostInstanceId,
            error: redactError(error, LOG_LIMITS.maxStackBytes),
        };
        this.#pushRing(entry);
        for (const listener of this.#listeners) {
            try {
                listener(entry);
            } catch {
                /* 订阅者自身失败不影响其它订阅者 */
            }
        }
    }
}
