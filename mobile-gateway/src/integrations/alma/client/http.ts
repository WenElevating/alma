/**
 * Alma 本机 HTTP API 客户端。
 *
 * 只覆盖适配器需要的路由；所有响应在返回前由 `types.ts` 的解析函数归一。
 * 不在这里做业务重试：GET 由调用方按需重试，写操作（审批、提问、创建、发送）
 * 必须保持单次语义，避免重复副作用。错误统一抛 {@link AlmaHttpError}，由
 * `mapping/errors.ts` 转成 `mobile.v1` 协议错误。
 *
 * @module dsh-remote/integrations/alma/http
 */
import type {
    AlmaApprovalRequest,
    AlmaCompactResult,
    AlmaContextUsage,
    AlmaHealth,
    AlmaModel,
    AlmaQuestionRequest,
    AlmaThread,
    AlmaThreadDetail,
    AlmaTodoItem,
    AlmaUploadedImage,
    AlmaWorkspace,
} from './types.ts';
import {
    num,
    obj,
    parseApprovalRequest,
    parseModel,
    parseQuestionRequest,
    parseThread,
    parseThreadDetail,
    parseTodoList,
    parseWorkspace,
    str,
} from './types.ts';

/** Alma 本机 API 的非 2xx 响应或传输失败。 */
export class AlmaHttpError extends Error {
    /** HTTP 状态码；0 表示连接失败/超时等无响应错误。 */
    readonly status: number;
    /** Alma 响应体里的稳定错误码（若有）。 */
    readonly code: string | undefined;
    /** 原始响应体（已截断），仅用于诊断；不写日志正文。 */
    readonly body: unknown;

    /**
     * 构造错误。
     *
     * @param message - 面向内部的简短说明，不含请求正文。
     * @param status - HTTP 状态码或 0。
     * @param code - Alma 错误码（若响应提供）。
     * @param body - 原始响应体（解析失败时为文本截断）。
     */
    constructor(message: string, status: number, code?: string, body?: unknown) {
        super(message);
        this.name = 'AlmaHttpError';
        this.status = status;
        this.code = code;
        this.body = body;
    }
}

/** 构造 Alma HTTP 客户端所需的选项。 */
export interface AlmaHttpClientOptions {
    /** Alma 本机入口，例如 `http://127.0.0.1:23001`。 */
    baseUrl: string;
    /** 单次请求超时（毫秒）；默认 15000。 */
    timeoutMs?: number;
    /** 测试注入的 fetch 实现；缺省使用全局 fetch。 */
    fetchImpl?: typeof fetch;
}

/** 审批响应的动作集合。 */
export type AlmaApprovalAction = 'allow_once' | 'allow_always' | 'deny' | 'deny_with_reason';

/** 提问响应的动作集合。 */
export type AlmaQuestionAction = 'accept' | 'decline' | 'cancel';

/** 提问响应的答案项（与 Alma 问题数组按下标对齐）。 */
export interface AlmaQuestionAnswer {
    /** 选中的选项标签。 */
    selected: string[];
    /** 自填答案。 */
    custom?: string;
}

/** 创建线程的请求体。 */
export interface AlmaCreateThreadInput {
    agentContextMode?: 'native';
    /** 标题（Alma 必填）。 */
    title: string;
    /** `providerId:modelId`；省略时由 Alma 取默认模型。 */
    model?: string;
    /** 工作区 id；省略时由 Alma 取默认/临时工作区。 */
    workspaceId?: string;
    noProject?: boolean;
    /** 思考强度档位。 */
    reasoningEffort?: string;
}

/** 更新线程的请求体（只发送要改的字段）。 */
export interface AlmaUpdateThreadInput {
    /** 标题。 */
    title?: string;
    /** `providerId:modelId`。 */
    model?: string;
    /** 思考强度档位。 */
    reasoningEffort?: string;
    /** 追加/覆盖的 metadata 字段。 */
    metadata?: Record<string, unknown>;
}

/**
 * Alma 本机 HTTP 客户端。
 *
 * 路径与响应形状以 Alma `electron/server.ts` 的公开路由为准；这里不读取
 * Alma 数据库，也不依赖 Node/Go 内部模块。
 */
export class AlmaHttpClient {
    /** Alma 入口基地址（无尾斜杠）。 */
    readonly baseUrl: string;
    /** 单次请求超时。 */
    readonly timeoutMs: number;
    /** fetch 实现。 */
    readonly #fetch: typeof fetch;

    /**
     * 创建客户端。
     *
     * @param options - 入口、超时与 fetch 注入。
     */
    constructor(options: AlmaHttpClientOptions) {
        this.baseUrl = options.baseUrl.replace(/\/+$/u, '');
        this.timeoutMs = options.timeoutMs ?? 15_000;
        this.#fetch = options.fetchImpl ?? fetch;
    }

    /**
     * 发送一次 JSON 请求。
     *
     * @param method - HTTP 方法。
     * @param path - 以 `/` 开头的路径（已包含查询串）。
     * @param body - 可选的 JSON 请求体。
     * @param signal - 调用方取消信号。
     * @param options - 可选单次超时覆盖（例如等待 Agent 冷启动）。
     * @returns 解析后的 JSON；204/空响应返回 undefined。
     * @throws AlmaHttpError 非 2xx、超时、取消或网络失败。
     */
    async request<T>(
        method: 'GET' | 'POST' | 'PUT' | 'DELETE',
        path: string,
        body?: unknown,
        signal?: AbortSignal,
        options?: { timeoutMs?: number }
    ): Promise<T> {
        const url = `${this.baseUrl}${path}`;
        const timeout = AbortSignal.timeout(options?.timeoutMs ?? this.timeoutMs);
        const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
        const headers: Record<string, string> = { accept: 'application/json' };
        let payload: string | undefined;
        if (body !== undefined) {
            headers['content-type'] = 'application/json';
            payload = JSON.stringify(body);
        }
        let response: Response;
        try {
            response = await this.#fetch(url, {
                method,
                headers,
                ...(payload === undefined ? {} : { body: payload }),
                signal: combined,
            });
        } catch (error) {
            if (timeout.aborted) throw new AlmaHttpError('Alma request timed out', 0, 'TIMEOUT');
            if (signal?.aborted === true) throw new AlmaHttpError('Alma request aborted', 0, 'ABORTED');
            throw new AlmaHttpError(error instanceof Error ? error.message : 'Alma request failed', 0, 'NETWORK');
        }
        if (response.status === 204) return undefined as T;
        const text = await response.text();
        let parsed: unknown;
        if (text !== '') {
            try {
                parsed = JSON.parse(text);
            } catch {
                parsed = text.length <= 200 ? text : `${text.slice(0, 200)}…`;
            }
        }
        if (!response.ok) {
            const record = obj(parsed);
            const code = str(record.code) || undefined;
            const message = str(record.error) || str(record.message) || `Alma HTTP ${response.status}`;
            throw new AlmaHttpError(message, response.status, code, parsed);
        }
        return parsed as T;
    }

    /**
     * 健康检查。
     *
     * @param signal - 取消信号。
     * @returns 归一后的健康信息。
     */
    async health(signal?: AbortSignal): Promise<AlmaHealth> {
        const value = await this.request<unknown>('GET', '/api/health', undefined, signal);
        const row = obj(value);
        return {
            status: str(row.status),
            name: str(row.name),
            deviceId: str(row.deviceId),
            instanceId: str(row.instanceId),
            version: str(row.version),
        };
    }

    /**
     * 列出工作区。
     *
     * @param signal - 取消信号。
     * @returns 未归档的工作区列表。
     */
    async listWorkspaces(signal?: AbortSignal): Promise<AlmaWorkspace[]> {
        const value = await this.request<unknown>('GET', '/api/workspaces', undefined, signal);
        const rows = Array.isArray(value) ? value : [];
        const workspaces: AlmaWorkspace[] = [];
        for (const row of rows) {
            const workspace = parseWorkspace(row);
            if (workspace !== null && !workspace.archived) workspaces.push(workspace);
        }
        return workspaces;
    }

    /**
     * 列出线程（列表投影，不包含消息）。
     *
     * @param signal - 取消信号。
     * @returns 线程列表。
     */
    async listThreads(signal?: AbortSignal): Promise<AlmaThread[]> {
        const value = await this.request<unknown>('GET', '/api/threads?fields=list', undefined, signal);
        const rows = Array.isArray(value) ? value : [];
        const threads: AlmaThread[] = [];
        for (const row of rows) {
            const thread = parseThread(row);
            if (thread !== null) threads.push(thread);
        }
        return threads;
    }

    /**
     * 读取单个线程的元数据（不含消息），用于授权与列表热路径。
     *
     * @param threadId - 线程 id。
     * @param signal - 取消信号。
     * @returns 线程行；不存在返回 null。
     */
    async getThreadRow(threadId: string, signal?: AbortSignal): Promise<AlmaThread | null> {
        const value = await this.request<unknown>('GET', `/api/threads?ids=${encodeURIComponent(threadId)}`, undefined, signal);
        const rows = Array.isArray(value) ? value : [];
        for (const row of rows) {
            const thread = parseThread(row);
            if (thread !== null && thread.id === threadId) return thread;
        }
        return null;
    }

    /**
     * 读取单个线程详情（含 active path 消息）。
     *
     * @param threadId - 线程 id。
     * @param signal - 取消信号。
     * @returns 线程详情；不存在时抛 404 AlmaHttpError。
     */
    async getThread(threadId: string, signal?: AbortSignal, before?: string): Promise<AlmaThreadDetail> {
        const window = before === undefined ? '?tail=50' : '?before=' + encodeURIComponent(before) + '&limit=50';
        const value = await this.request<unknown>('GET', `/api/threads/${encodeURIComponent(threadId)}${window}`, undefined, signal);
        const detail = parseThreadDetail(value);
        if (detail === null || detail.id !== threadId) throw new AlmaHttpError('Thread not found', 404, 'NOT_FOUND');
        if (
            detail.messages.some(row => row.threadId !== threadId) ||
            (detail.messagesOffset !== undefined && (!Number.isSafeInteger(detail.messagesOffset) || detail.messagesOffset < 0)) ||
            (detail.messagesTotal !== undefined &&
                (!Number.isSafeInteger(detail.messagesTotal) || detail.messagesTotal < (detail.messagesOffset ?? 0) + detail.messages.length))
        ) {
            throw new AlmaHttpError('Invalid history window', 409, 'window_anchor_gone');
        }
        return detail;
    }

    /**
     * 创建线程。
     *
     * @param input - 标题、模型与工作区。
     * @param signal - 取消信号。
     * @returns 新线程行。
     */
    async createThread(input: AlmaCreateThreadInput, signal?: AbortSignal): Promise<AlmaThread> {
        const value = await this.request<unknown>('POST', '/api/threads', input, signal);
        const thread = parseThread(value);
        if (thread === null) throw new AlmaHttpError('Invalid thread response', 500, 'INTERNAL_ERROR');
        return thread;
    }

    /**
     * 更新线程字段。
     *
     * @param threadId - 线程 id。
     * @param input - 要更新的字段。
     * @param signal - 取消信号。
     * @returns 更新后的线程行。
     */
    async updateThread(threadId: string, input: AlmaUpdateThreadInput, signal?: AbortSignal): Promise<AlmaThread> {
        const value = await this.request<unknown>('PUT', `/api/threads/${encodeURIComponent(threadId)}`, input, signal);
        const thread = parseThread(value);
        if (thread === null) throw new AlmaHttpError('Invalid thread response', 500, 'INTERNAL_ERROR');
        return thread;
    }

    /**
     * 读取模型目录。
     *
     * @param signal - 取消信号。
     * @returns 启用的模型列表。
     */
    async listModels(signal?: AbortSignal): Promise<AlmaModel[]> {
        const value = await this.request<unknown>('GET', '/api/models', undefined, signal);
        const rows = Array.isArray(obj(value).data) ? (obj(value).data as unknown[]) : [];
        const models: AlmaModel[] = [];
        for (const row of rows) {
            const model = parseModel(row);
            if (model !== null) models.push(model);
        }
        return models;
    }

    /**
     * 读取线程上下文用量。
     *
     * @param threadId - 线程 id。
     * @param model - `providerId:modelId`（Alma 必填）。
     * @param signal - 取消信号。
     * @returns 上下文用量。
     */
    async getContextUsage(threadId: string, model: string, signal?: AbortSignal): Promise<AlmaContextUsage> {
        const path = `/api/threads/${encodeURIComponent(threadId)}/context-usage?model=${encodeURIComponent(model)}`;
        const value = await this.request<unknown>('GET', path, undefined, signal);
        const row = obj(value);
        const rawUsage = row.lastUsage !== null && typeof row.lastUsage === 'object' ? (row.lastUsage as Record<string, unknown>) : undefined;
        const optionalNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
        let lastUsage: AlmaContextUsage['lastUsage'];
        if (rawUsage !== undefined) {
            const parsed: NonNullable<AlmaContextUsage['lastUsage']> = {};
            for (const key of [
                'inputTokens',
                'outputTokens',
                'cachedInputTokens',
                'reasoningTokens',
                'tokensPerSecond',
                'timeToFirstTokenMs',
                'streamingDurationMs',
            ] as const) {
                const number = optionalNum(rawUsage[key]);
                if (number !== undefined) parsed[key] = number;
            }
            if (Object.keys(parsed).length > 0) lastUsage = parsed;
        }
        return {
            usagePercent: num(row.usagePercent),
            totalTokens: num(row.totalTokens),
            contextWindow: num(row.contextWindow),
            ...(lastUsage === undefined ? {} : { lastUsage }),
        };
    }

    /**
     * 上传图片字节到 Alma 的 gallery cache。
     *
     * @param bytes - 图片原始字节。
     * @param mediaType - 声明的图片媒体类型。
     * @param signal - 取消信号。
     * @returns Alma 归一后的图片信息。
     * @throws AlmaHttpError 非 2xx、超时、取消或网络失败。
     */
    async uploadImage(bytes: Uint8Array, mediaType: string, signal?: AbortSignal): Promise<AlmaUploadedImage> {
        const url = `${this.baseUrl}/api/attachments/image`;
        const timeout = AbortSignal.timeout(30_000);
        const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
        let response: Response;
        try {
            response = await this.#fetch(url, {
                method: 'POST',
                headers: { 'content-type': mediaType, accept: 'application/json' },
                body: Buffer.from(bytes),
                signal: combined,
            });
        } catch (error) {
            if (timeout.aborted) throw new AlmaHttpError('Alma image upload timed out', 0, 'TIMEOUT');
            if (signal?.aborted === true) throw new AlmaHttpError('Alma image upload aborted', 0, 'ABORTED');
            throw new AlmaHttpError(error instanceof Error ? error.message : 'Alma image upload failed', 0, 'NETWORK');
        }
        const text = await response.text();
        let parsed: unknown;
        try {
            parsed = text === '' ? undefined : JSON.parse(text);
        } catch {
            parsed = text.length <= 200 ? text : `${text.slice(0, 200)}…`;
        }
        if (!response.ok) {
            const record = obj(parsed);
            throw new AlmaHttpError(str(record.error) || `Alma HTTP ${response.status}`, response.status, str(record.code) || undefined, parsed);
        }
        const row = obj(parsed);
        return {
            url: str(row.url),
            filename: str(row.filename),
            mediaType: str(row.mediaType),
            width: num(row.width),
            height: num(row.height),
            ...(typeof row.filePath === 'string' && row.filePath ? { filePath: row.filePath } : {}),
        };
    }

    /**
     * 手动压缩线程历史。
     *
     * @param threadId - 线程 id。
     * @param signal - 取消信号。
     * @returns 压缩结果。
     */
    async compactThread(threadId: string, signal?: AbortSignal): Promise<AlmaCompactResult> {
        const value = await this.request<unknown>('POST', `/api/threads/${encodeURIComponent(threadId)}/compact`, {}, signal);
        const row = obj(value);
        return {
            success: row.success === true,
            compactedCount: num(row.compactedCount),
            savedTokens: num(row.savedTokens),
            code: str(row.code),
            error: str(row.error),
        };
    }

    /**
     * 读取线程任务清单。
     *
     * @param threadId - 线程 id。
     * @param signal - 取消信号。
     * @returns 任务清单。
     */
    async getTodos(threadId: string, signal?: AbortSignal): Promise<AlmaTodoItem[]> {
        const value = await this.request<unknown>('GET', `/api/todos?threadId=${encodeURIComponent(threadId)}`, undefined, signal);
        return parseTodoList(value);
    }

    /**
     * 读取待决工具审批。
     *
     * @param signal - 取消信号。
     * @returns 待决审批列表。
     */
    async listApprovals(signal?: AbortSignal): Promise<AlmaApprovalRequest[]> {
        const value = await this.request<unknown>('GET', '/api/handoff/tool-approvals', undefined, signal);
        const rows = Array.isArray(value) ? value : [];
        const approvals: AlmaApprovalRequest[] = [];
        for (const row of rows) {
            const approval = parseApprovalRequest(row);
            if (approval !== null) approvals.push(approval);
        }
        return approvals;
    }

    /**
     * 回答一条工具审批。
     *
     * @param requestId - 审批请求 id。
     * @param action - 决策动作。
     * @param signal - 取消信号。
     */
    async respondApproval(requestId: string, action: AlmaApprovalAction, signal?: AbortSignal): Promise<void> {
        await this.request<unknown>('POST', '/api/handoff/tool-approvals', { requestId, response: { action } }, signal);
    }

    /**
     * 读取待回答提问。
     *
     * @param signal - 取消信号。
     * @returns 待回答提问列表。
     */
    async listQuestions(signal?: AbortSignal): Promise<AlmaQuestionRequest[]> {
        const value = await this.request<unknown>('GET', '/api/handoff/user-questions', undefined, signal);
        const rows = Array.isArray(value) ? value : [];
        const questions: AlmaQuestionRequest[] = [];
        for (const row of rows) {
            const question = parseQuestionRequest(row);
            if (question !== null) questions.push(question);
        }
        return questions;
    }

    /**
     * 回答一条提问。
     *
     * @param requestId - 提问请求 id。
     * @param action - `accept` / `decline` / `cancel`。
     * @param answers - `accept` 时按问题顺序提交的答案。
     * @param signal - 取消信号。
     */
    async respondQuestion(requestId: string, action: AlmaQuestionAction, answers: AlmaQuestionAnswer[] | undefined, signal?: AbortSignal): Promise<void> {
        const response: Record<string, unknown> = { action };
        if (action === 'accept') response.answers = answers ?? [];
        await this.request<unknown>('POST', '/api/handoff/user-questions', { requestId, response }, signal);
    }
}
