/**
 * Alma WebSocket 客户端：`/ws/threads` 与 handoff 事件通道。
 *
 * Alma 的 `/ws/threads` 是全量广播，不提供按线程订阅；本客户端只负责连接、
 * 断线重连与把 JSON 帧分发给监听器，线程过滤由网关完成。重连采用指数退避
 * 加抖动，关闭后不再重连。测试可注入 {@link AlmaSocketLike} 替身，不启动真实
 * 网络。
 *
 * @module dsh-remote/integrations/alma/ws
 */
import WebSocket from 'ws';
import type { AlmaWsFrame } from './types.ts';
import { obj, str } from './types.ts';

/** 重连与连接参数。 */
export interface AlmaSocketOptions {
    /** 完整 ws(s) URL。 */
    url: string;
    /** 收到一帧合法 JSON 时回调；非法帧静默丢弃。 */
    onFrame: (frame: AlmaWsFrame) => void;
    /** 连接打开时回调（重连成功后也会调用）。 */
    onOpen?: () => void;
    /** 连接断开时回调（主动关闭不会触发）。 */
    onClose?: () => void;
    /** 诊断日志；只记录连接状态，不记录帧内容。 */
    log?: (message: string) => void;
    /** 初始重连延迟（毫秒），默认 500。 */
    minDelayMs?: number;
    /** 最大重连延迟（毫秒），默认 15000。 */
    maxDelayMs?: number;
}

/** 网关依赖的最小 socket 接口；真实实现与测试替身共用。 */
export interface AlmaSocketLike {
    /** 开始连接。 */
    start(): void;
    /** 永久关闭连接并取消重连。 */
    close(): void;
    /** 当前是否已连接。 */
    readonly connected: boolean;
    /** 发送一帧 JSON；未连接时返回 false。 */
    send(payload: unknown): boolean;
}

/**
 * 把 Alma 的 http(s) 入口转换为 WebSocket URL。
 *
 * @param baseUrl - 例如 `http://127.0.0.1:23001`。
 * @param path - 以 `/` 开头的路径。
 * @returns `ws://` 或 `wss://` 完整地址。
 */
export function almaWsUrl(baseUrl: string, path: string): string {
    const url = new URL(baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = path;
    url.search = '';
    url.hash = '';
    return url.toString();
}

/**
 * 可重连的 Alma WebSocket 客户端。
 *
 * 生命周期：`start()` 建立首条连接；断线后按退避延迟重连；`close()` 取消定时器、
 * 终止连接且不再重连。所有回调都在 socket 事件循环中同步调用，监听器应尽快返回，
 * 不在回调里做阻塞 I/O。
 */
export class AlmaSocket implements AlmaSocketLike {
    /** 连接参数。 */
    readonly #options: AlmaSocketOptions;
    /** 当前连接。 */
    #socket: WebSocket | null = null;
    /** 是否已永久关闭。 */
    #closed = false;
    /** 是否已启动。 */
    #started = false;
    /** 重连定时器。 */
    #timer: NodeJS.Timeout | undefined;
    /** 连续重连次数。 */
    #attempts = 0;

    /**
     * 创建 socket 客户端（不立即连接）。
     *
     * @param options - URL、回调与退避参数。
     */
    constructor(options: AlmaSocketOptions) {
        this.#options = options;
    }

    /** 当前是否已连接。 */
    get connected(): boolean {
        return this.#socket !== null && this.#socket.readyState === WebSocket.OPEN;
    }

    /** 开始连接；重复调用无效果。 */
    start(): void {
        if (this.#started || this.#closed) return;
        this.#started = true;
        this.#connect();
    }

    /**
     * 发送一帧 JSON。
     *
     * @param payload - 待序列化对象。
     * @returns 已连接并成功写出返回 true；未连接或写出失败返回 false。
     */
    send(payload: unknown): boolean {
        const socket = this.#socket;
        if (socket === null || socket.readyState !== WebSocket.OPEN) return false;
        try {
            socket.send(JSON.stringify(payload));
            return true;
        } catch {
            return false;
        }
    }

    /** 永久关闭连接并取消重连。 */
    close(): void {
        this.#closed = true;
        if (this.#timer !== undefined) {
            clearTimeout(this.#timer);
            this.#timer = undefined;
        }
        const socket = this.#socket;
        this.#socket = null;
        if (socket !== null) {
            socket.removeAllListeners();
            try {
                socket.terminate();
            } catch {
                // 连接可能已关闭；终止失败无需处理。
            }
        }
    }

    /** 建立一条连接并挂载事件。 */
    #connect(): void {
        if (this.#closed) return;
        let socket: WebSocket;
        try {
            socket = new WebSocket(this.#options.url, { handshakeTimeout: 10_000 });
        } catch (error) {
            this.#scheduleReconnect(error);
            return;
        }
        this.#socket = socket;
        socket.on('open', () => {
            if (this.#socket !== socket) return;
            this.#attempts = 0;
            this.#options.onOpen?.();
        });
        socket.on('message', data => {
            if (this.#socket !== socket) return;
            let parsed: unknown;
            try {
                parsed = JSON.parse(data.toString());
            } catch {
                return;
            }
            const record = obj(parsed);
            const type = str(record.type);
            if (type === '') return;
            this.#options.onFrame({
                type,
                // `/ws/threads` 的负载在 data 里；handoff WS 的 show/resolved 是顶层字段，
                // 因此 data 缺失时把整帧交给网关，由网关按 type 读取 request/decision。
                data: record.data !== undefined ? record.data : record,
                timestamp: str(record.timestamp),
            });
        });
        socket.on('error', () => {
            // 'close' 会紧随其后；错误本身不携带可安全记录的内容。
        });
        socket.on('close', () => {
            if (this.#socket !== socket) return;
            this.#socket = null;
            if (!this.#closed) {
                this.#options.onClose?.();
                this.#scheduleReconnect();
            }
        });
    }

    /**
     * 安排下一次重连。
     *
     * @param error - 可选的建连异常（只用于日志）。
     */
    #scheduleReconnect(error?: unknown): void {
        if (this.#closed) return;
        const min = this.#options.minDelayMs ?? 500;
        const max = this.#options.maxDelayMs ?? 15_000;
        const backoff = Math.min(max, min * 2 ** Math.min(this.#attempts, 10));
        const delay = Math.round(backoff * (0.8 + Math.random() * 0.4));
        this.#attempts += 1;
        if (error !== undefined) {
            this.#options.log?.(`socket connect failed; retrying in ${delay}ms`);
        } else {
            this.#options.log?.(`socket closed; retrying in ${delay}ms`);
        }
        this.#timer = setTimeout(() => {
            this.#timer = undefined;
            this.#connect();
        }, delay);
    }
}
