/**
 * 最小 JSON-RPC 2.0 行分隔连接（stdio）。
 *
 * ACP 的线上格式是一行一个 JSON 对象：客户端请求、通知、响应与本端反向请求
 * 共用同一条流。本模块只负责分帧、请求 id 关联与错误映射，不理解 ACP 方法；
 * 方法分派在 `server.ts`。写 stdout 必须只写协议帧，日志一律走 stderr。
 *
 * @module dsh-remote/zcode-acp/jsonrpc
 */
import { createInterface, type Interface } from 'node:readline';

/** JSON-RPC 请求 id。 */
export type JsonRpcId = string | number;

/** JSON-RPC 错误对象。 */
export interface JsonRpcErrorObject {
    /** 标准 JSON-RPC 错误码。 */
    code: number;
    /** 简短消息。 */
    message: string;
    /** 可选附加数据。 */
    data?: unknown;
}

/** 携带 JSON-RPC 错误码的异常。 */
export class JsonRpcError extends Error {
    /** 错误码。 */
    readonly code: number;
    /** 附加数据。 */
    readonly data: unknown;

    /**
     * 构造错误。
     *
     * @param code - JSON-RPC 错误码。
     * @param message - 错误消息。
     * @param data - 可选附加数据。
     */
    constructor(code: number, message: string, data?: unknown) {
        super(message);
        this.name = 'JsonRpcError';
        this.code = code;
        this.data = data;
    }
}

/** 构造连接所需的选项。 */
export interface JsonRpcConnectionOptions {
    /** 输入流（对端请求与响应）。 */
    input: NodeJS.ReadableStream;
    /** 输出流（只写协议帧）。 */
    output: NodeJS.WritableStream;
    /** 处理对端请求；返回值作为 result，抛出 JsonRpcError 作为 error。 */
    onRequest: (method: string, params: unknown) => Promise<unknown> | unknown;
    /** 处理对端通知。 */
    onNotification?: (method: string, params: unknown) => void;
    /** 连接关闭回调。 */
    onClose?: () => void;
    /** 诊断日志（不得写 stdout）。 */
    log?: (message: string) => void;
}

interface PendingRequest {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
}

/**
 * 行分隔 JSON-RPC 2.0 连接。
 */
export class JsonRpcConnection {
    /** 输出流。 */
    readonly #output: NodeJS.WritableStream;
    /** 请求处理器。 */
    readonly #onRequest: JsonRpcConnectionOptions['onRequest'];
    /** 通知处理器。 */
    readonly #onNotification: JsonRpcConnectionOptions['onNotification'];
    /** 关闭回调。 */
    readonly #onClose: JsonRpcConnectionOptions['onClose'];
    /** 诊断日志。 */
    readonly #log: (message: string) => void;
    /** 行读取器。 */
    #reader: Interface | null = null;
    /** 本端发起的请求等待表。 */
    readonly #pending = new Map<string, PendingRequest>();
    /** 本端请求 id 计数。 */
    #nextId = 0;
    /** 是否已关闭。 */
    #closed = false;

    /**
     * 创建连接（尚未开始读）。
     *
     * @param options - 输入输出流与处理器。
     */
    constructor(options: JsonRpcConnectionOptions) {
        this.#input = options.input;
        this.#output = options.output;
        this.#onRequest = options.onRequest;
        this.#onNotification = options.onNotification;
        this.#onClose = options.onClose;
        this.#log = options.log ?? (() => {});
    }

    /** 开始读取输入流。 */
    start(): void {
        if (this.#reader !== null || this.#closed) return;
        const reader = createInterface({ input: this.#inputStream(), crlfDelay: Infinity });
        this.#reader = reader;
        reader.on('line', line => {
            const trimmed = line.trim();
            if (trimmed === '') return;
            void this.#handleLine(trimmed);
        });
        reader.on('close', () => {
            if (this.#closed) return;
            this.#closed = true;
            for (const pending of this.#pending.values()) pending.reject(new Error('JSON-RPC connection closed'));
            this.#pending.clear();
            this.#onClose?.();
        });
    }

    /** 输入流（保存选项里的 input）。 */
    #input: NodeJS.ReadableStream | null = null;

    /**
     * 设置输入流（构造函数保存用）。
     *
     * @returns 输入流。
     */
    #inputStream(): NodeJS.ReadableStream {
        return this.#input!;
    }

    /** 关闭连接：结束读取并拒绝未决请求。 */
    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#reader?.close();
        for (const pending of this.#pending.values()) pending.reject(new Error('JSON-RPC connection closed'));
        this.#pending.clear();
    }

    /**
     * 发送本端请求。
     *
     * @param method - 方法名。
     * @param params - 参数。
     * @returns 对端 result。
     */
    request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
        if (this.#closed) return Promise.reject(new Error('JSON-RPC connection closed'));
        if (signal?.aborted) return Promise.reject(new Error('JSON-RPC request aborted'));
        const id = `acp-req-${this.#nextId}`;
        this.#nextId += 1;
        const onAbort = () => {
            const pending = this.#pending.get(id);
            this.#pending.delete(id);
            pending?.reject(new Error('JSON-RPC request aborted'));
        };
        return new Promise<unknown>((resolve, reject) => {
            signal?.addEventListener('abort', onAbort, { once: true });
            this.#pending.set(id, { resolve, reject });
            this.#write({ jsonrpc: '2.0', id, method, params });
        }).finally(() => signal?.removeEventListener('abort', onAbort));
    }

    /**
     * 发送通知。
     *
     * @param method - 方法名。
     * @param params - 参数。
     */
    notify(method: string, params: unknown): void {
        if (this.#closed) return;
        this.#write({ jsonrpc: '2.0', method, params });
    }

    /**
     * 写出一帧 JSON。
     *
     * @param message - 协议对象。
     */
    #write(message: Record<string, unknown>): void {
        if (this.#closed) return;
        try {
            this.#output.write(`${JSON.stringify(message)}\n`);
        } catch (error) {
            this.#log(`write failed: ${error instanceof Error ? error.message : 'unknown'}`);
        }
    }

    /**
     * 处理一行输入。
     *
     * @param line - JSON 文本。
     */
    async #handleLine(line: string): Promise<void> {
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            this.#log('dropped non-JSON line');
            return;
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const message = parsed as Record<string, unknown>;
        const id = message.id;
        const method = typeof message.method === 'string' ? message.method : undefined;
        if (id !== undefined && method === undefined) {
            // 对端对本端请求的响应。
            const key = String(id);
            const pending = this.#pending.get(key);
            if (pending === undefined) return;
            this.#pending.delete(key);
            if (message.error !== undefined && message.error !== null) {
                const error = message.error as Record<string, unknown>;
                pending.reject(
                    new JsonRpcError(
                        typeof error.code === 'number' ? error.code : -32603,
                        typeof error.message === 'string' ? error.message : 'JSON-RPC error',
                        error.data
                    )
                );
                return;
            }
            pending.resolve(message.result);
            return;
        }
        if (method === undefined) return;
        if (id === undefined) {
            try {
                this.#onNotification?.(method, message.params);
            } catch (error) {
                this.#log(`notification ${method} failed: ${error instanceof Error ? error.message : 'unknown'}`);
            }
            return;
        }
        try {
            const result = await this.#onRequest(method, message.params);
            this.#write({ jsonrpc: '2.0', id, result: result === undefined ? null : result });
        } catch (error) {
            const rpcError = error instanceof JsonRpcError ? error : new JsonRpcError(-32603, error instanceof Error ? error.message : 'Internal error');
            this.#write({
                jsonrpc: '2.0',
                id,
                error: { code: rpcError.code, message: rpcError.message, ...(rpcError.data === undefined ? {} : { data: rpcError.data }) },
            });
        }
    }
}
