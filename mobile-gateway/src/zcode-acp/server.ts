/**
 * ZCode ACP 桥：把 Alma 的 ACP 客户端请求转成 ZCode app-server 调用。
 *
 * 每个桥进程拥有一个 `ZcodeAppServer`（stdio NDJSON，共享给本进程内的会话）。
 * 支持：initialize / session/new / session/load / session/prompt / session/cancel /
 * session/set_model / session/set_mode；把 ZCode 的 `turn.completed` 正文与
 * `tool.updated` 工具事件映射为 ACP `session/update`；把 ZCode 的权限/提问反向
 * 请求映射为 ACP `session/request_permission`，并把用户选择折回 ZCode。
 *
 * 只写协议帧到 output；日志走 stderr。stdout 不出现任何非 JSON-RPC 内容。
 *
 * @module dsh-remote/zcode-acp/server
 */
import type { Readable, Writable } from 'node:stream';
import { JsonRpcConnection, JsonRpcError } from './jsonrpc.ts';
import {
    assistantTextFromCompleted,
    encodeModelId,
    extractPromptAttachments,
    extractPromptText,
    parseModelId,
    permissionOutcomeToZcode,
    questionOutcomeToZcode,
    streamChunkFromEvent,
    toAcpModels,
    toAcpModes,
    toAcpPermissionRequest,
    toAcpQuestionRequest,
    toAcpModelMeta,
    toolInputFromEvent,
    toolUpdateFromEvent,
    ACP_PROTOCOL_VERSION,
    type StreamedToolInput,
} from './mapping.ts';
import { ZcodeAppServer, type ZcodeInteraction } from '../integrations/zcode/process.ts';
import { parseEvent, parseModelSettings, parseSessionInfo, obj, str, type ZcodeModelSettings } from '../integrations/zcode/protocol.ts';

/**
 * Alma refreshes its reasoning selector from each model change response.
 */
function configOptions(settings: ZcodeModelSettings): Record<string, unknown>[] {
    const current = settings.current;
    if (!current?.providerId || !current.modelId || !settings.available.length) return [];
    const options: Record<string, unknown>[] = [
        {
            id: 'model',
            category: 'model',
            name: 'Model',
            type: 'select',
            currentValue: encodeModelId(current.providerId, current.modelId),
            options: settings.available.map(m => {
                const meta = toAcpModelMeta(m);
                return {
                    value: encodeModelId(m.providerId, m.modelId),
                    name: m.label,
                    ...(m.providerLabel ? { description: m.providerLabel } : {}),
                    ...(meta === undefined ? {} : { _meta: meta }),
                };
            }),
        },
    ];
    const reasoning = settings.available.find(m => m.providerId === current.providerId && m.modelId === current.modelId)?.reasoning;
    const level = current.reasoningLevel ?? reasoning?.defaultLevel;
    if (reasoning?.levels.some(item => item.value === level)) {
        options.push({
            id: 'reasoning_effort',
            category: 'thought_level',
            name: 'Reasoning effort',
            type: 'select',
            currentValue: level,
            options: reasoning.levels.map(item => ({ value: item.value, name: item.label || item.value })),
        });
    }
    return options;
}

/** 构造 ZCode ACP 桥的选项。 */
export interface ZcodeAcpServerOptions {
    /** ZCode CLI 入口（zcode.cjs 绝对路径）。 */
    zcodeEntry: string;
    /** 默认工作目录；session/new 的 cwd 优先。 */
    cwd: string;
    /** 输入流（ACP 客户端请求）。 */
    input: Readable;
    /** 输出流（只写 JSON-RPC 帧）。 */
    output: Writable;
    /** 只传给 ZCode app-server 的附加环境变量。 */
    env?: Record<string, string>;
    /** 测试注入的 spawn 替身。 */
    spawnImpl?: typeof import('node:child_process').spawn;
    requestTimeoutMs?: number;
    /** 本轮无事件的最长等待；每次收到事件都会重新计时（长回合只要还在活动就不会被截断）。 */
    promptTimeoutMs?: number;
    /** 权限等普通反向交互的最长等待（默认 5 分钟）。 */
    interactionTimeoutMs?: number;
    /** 提问交互的最长等待；必须长于 Alma 的提问等待（10 分钟），避免桥先 decline 而卡片还挂着。 */
    questionTimeoutMs?: number;
    /** 取消后等待 ZCode 终态事件的兜底时长（默认 5 秒）。 */
    cancelSettleTimeoutMs?: number;
    /** 诊断日志（stderr）。 */
    log?: (message: string) => void;
}

/** ZCode session/send 撞上刚取消还未结束的回合时的短退避（最多约 0.8s）。 */
const PROMPT_SEND_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;

function isActivePromptError(error: unknown): boolean {
    const e = error as { code?: unknown; message?: unknown } | null;
    if (Number(e?.code) === -32010 || String(e?.code) === '-32010') return true;
    const message = typeof e?.message === 'string' ? e.message : String(error ?? '');
    return /already running|active prompt/i.test(message);
}

/** 反向交互的稳定键：ZCode 重发换的是 JSON-RPC server id，requestId/toolCallId 不变。 */
function interactionKey(method: string, params: Record<string, unknown>): string | null {
    const session = str(params.sessionId);
    const id = str(params.requestId) || str(params.toolCallId);
    if (session === '' || id === '') return null;
    return `${method}|${session}|${id}`;
}

/** 一条已打开的 ACP 会话。 */
interface AcpSession {
    settings: ZcodeModelSettings;
    lastSeq: number;
    interactions: AbortController;
    /** 底层 ZCode 会话 id；正常与外部 ACP id 相同，兼容异常兜底时可能不同。 */
    zcodeId: string;
}

/** 进行中的 prompt 等待器。 */
interface PendingPrompt {
    turnId?: string;
    seenTools: Set<string>;
    /** 本轮流式到达的工具参数；scheduled 事件会省略它，只能从这里取。 */
    toolInputs: Map<string, StreamedToolInput>;
    /** 本轮是否已流式发送过正文；完成后不再重发整段回答。 */
    sentText: boolean;
    /** 已流式发送的正文，用于在完成事件只带最终回答时补齐尚未发过的尾部。 */
    streamedText: string;
    /** 空闲计时器：每收到一个事件就重新计时，长时间有进展的回合不会被截断。 */
    timer?: NodeJS.Timeout;
    /** 取消后等待 ZCode 终态事件的兜底计时。 */
    cancelSettleTimer?: NodeJS.Timeout;
    cancelling: boolean;
    /** 超时后让 ZCode 停下本轮（尽力而为）。 */
    stop: () => void;
    /** 完成时兑现 stopReason 响应。 */
    resolve: (value: Record<string, unknown>) => void;
    /** 失败时拒绝。 */
    reject: (error: Error) => void;
}

/**
 * ZCode ACP 桥服务器。
 */
export class ZcodeAcpServer {
    /** 构造选项。 */
    readonly #options: ZcodeAcpServerOptions;
    /** 诊断日志。 */
    readonly #log: (message: string) => void;
    /** JSON-RPC 连接。 */
    #connection: JsonRpcConnection | null = null;
    /** ZCode app-server（首次 session/new 时启动）。 */
    #appServer: ZcodeAppServer | null = null;
    /** 进行中的 app-server 启动，避免并发重复启动。 */
    #starting: Promise<ZcodeAppServer> | null = null;
    /** 已打开的会话。 */
    readonly #sessions = new Map<string, AcpSession>();
    /** 每个会话进行中的 prompt。 */
    readonly #pendingPrompts = new Map<string, PendingPrompt>();
    /** 进行中的反向交互：同一 requestId 的 ZCode 重发共用一次 ACP 请求。 */
    readonly #inflightInteractions = new Map<string, Promise<Record<string, unknown>>>();
    /** 刚结束的交互结果短缓存：迟到的重发直接回放同一结果，避免再弹一张卡。 */
    readonly #interactionResults = new Map<string, { response: Record<string, unknown>; at: number }>();
    static readonly interactionResultTtlMs = 60_000;
    #startingServer: ZcodeAppServer | null = null;
    #closing: Promise<void> | null = null;
    /** 是否已关闭。 */
    #closed = false;

    /**
     * 创建服务器（尚未开始读输入）。
     *
     * @param options - ZCode 入口、流与日志。
     */
    constructor(options: ZcodeAcpServerOptions) {
        this.#options = options;
        this.#log =
            options.log ??
            (message => {
                process.stderr.write(`[zcode-acp] ${message}\n`);
            });
    }

    /** 开始处理输入流。 */
    start(): void {
        if (this.#connection !== null || this.#closed) return;
        this.#connection = new JsonRpcConnection({
            input: this.#options.input,
            output: this.#options.output,
            onRequest: (method, params) => this.#handleRequest(method, params),
            onNotification: (method, params) => {
                void this.#handleNotification(method, params);
            },
            onClose: () => {
                void this.close();
            },
            log: message => this.#log(message),
        });
        this.#connection.start();
    }

    /** 关闭连接与 ZCode app-server。 */
    close(): Promise<void> {
        if (this.#closing) return this.#closing;
        this.#closed = true;
        this.#connection?.close();
        this.#forgetSessions('ACP connection closed');
        const server = this.#appServer ?? this.#startingServer;
        this.#appServer = null;
        this.#closing = server?.close() ?? Promise.resolve();
        return this.#closing;
    }

    #forgetSessions(message: string): void {
        for (const session of this.#sessions.values()) session.interactions.abort();
        this.#sessions.clear();
        this.#inflightInteractions.clear();
        this.#interactionResults.clear();
        for (const id of this.#pendingPrompts.keys()) this.#rejectPrompt(id, new JsonRpcError(-32603, message));
    }

    /**
     * 处理 ACP 客户端请求。
     *
     * @param method - 方法名。
     * @param rawParams - 原始参数。
     * @returns ACP result。
     */
    async #handleRequest(method: string, rawParams: unknown): Promise<unknown> {
        const params = obj(rawParams);
        switch (method) {
            case 'initialize':
                return {
                    protocolVersion: ACP_PROTOCOL_VERSION,
                    agentCapabilities: { loadSession: true },
                    authMethods: [],
                    serverInfo: { name: 'zcode-acp', version: '0.1.0' },
                };
            case 'authenticate':
                return {};
            case 'session/new':
                return await this.#newSession(params);
            case 'session/load':
                return await this.#loadSession(params);
            case 'session/prompt':
                return await this.#prompt(params);
            case 'session/set_model':
                return await this.#setModel(params);
            case 'session/set_mode':
                return await this.#setMode(params);
            case 'session/set_config_option':
                return await this.#setConfigOption(params);
            default:
                throw new JsonRpcError(-32601, `Method not found: ${method}`);
        }
    }

    /**
     * 处理 ACP 客户端通知。
     *
     * @param method - 方法名。
     * @param rawParams - 原始参数。
     */
    async #handleNotification(method: string, rawParams: unknown): Promise<void> {
        if (method !== 'session/cancel') return;
        const params = obj(rawParams);
        const sessionId = str(params.sessionId);
        if (sessionId === '') return;
        const server = this.#appServer;
        const session = this.#sessions.get(sessionId);
        const pending = this.#pendingPrompts.get(sessionId);
        if (!server || !session || !pending || pending.cancelling) return;
        pending.cancelling = true;
        this.#armCancelSettle(sessionId, pending);
        try {
            await server.request('session/stop', { sessionId: session.zcodeId });
        } catch (error) {
            // ZCode 的 session/stop 偶尔会超时/报错；不要因取消失败删掉可用会话。
            // cancelSettle 兜底会兑现 cancelled，之后的新 prompt 仍可用（并带 -32010 重试）。
            this.#log(`session/stop failed: ${error instanceof Error ? error.message : 'unknown'}`);
        }
    }

    /** 取消时等 ZCode 自己到达终态再兑现 ACP cancelled；超时用兜底，避免永挂。 */
    #armCancelSettle(sessionId: string, pending: PendingPrompt): void {
        if (pending.cancelSettleTimer !== undefined) return;
        pending.cancelSettleTimer = setTimeout(() => {
            pending.cancelSettleTimer = undefined;
            if (this.#pendingPrompts.get(sessionId) === pending) {
                this.#resolvePrompt(sessionId, { stopReason: 'cancelled' });
            }
        }, this.#options.cancelSettleTimeoutMs ?? 5_000);
        pending.cancelSettleTimer.unref?.();
    }

    /**
     * 打开 ACP 会话：创建 ZCode 会话、订阅事件并返回模型/模式目录。
     *
     * @param params - ACP `session/new` 参数。
     * @returns `{sessionId, models?, modes}`。
     */
    async #newSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const cwd = str(params.cwd) || this.#options.cwd;
        const server = await this.#ensureAppServer(cwd);
        let result: Record<string, unknown>;
        try {
            result = obj(await server.request('session/create', { workspace: { workspaceKey: cwd, workspacePath: cwd } }));
        } catch (error) {
            throw new JsonRpcError(-32603, error instanceof Error ? error.message : 'session/create failed');
        }
        const info = parseSessionInfo(obj(result).session) ?? parseSessionInfo(result);
        if (info === null) throw new JsonRpcError(-32603, 'ZCode did not return a session id');
        await server.request('session/subscribe', { sessionId: info.sessionId, deliveryKind: 'web-remote-replayable' });
        const modelSettings = parseModelSettings(result);
        this.#sessions.set(info.sessionId, {
            settings: modelSettings,
            lastSeq: 0,
            interactions: new AbortController(),
            zcodeId: info.sessionId,
        });
        const models = toAcpModels(modelSettings);
        return {
            sessionId: info.sessionId,
            ...(models === undefined ? {} : { models }),
            modes: toAcpModes(info.mode),
            configOptions: configOptions(modelSettings),
        };
    }

    /**
     * 恢复 ACP 会话。
     *
     * @param params - ACP `session/load` 参数。
     * @returns 空对象。
     */
    async #loadSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const sessionId = str(params.sessionId);
        if (sessionId === '') throw new JsonRpcError(-32602, 'sessionId is required');
        const cwd = str(params.cwd) || this.#options.cwd;
        const server = await this.#ensureAppServer(cwd);
        if (this.#pendingPrompts.has(sessionId)) throw new JsonRpcError(-32603, 'Session busy');
        this.#sessions.get(sessionId)?.interactions.abort();
        this.#sessions.delete(sessionId);
        let resumed: Record<string, unknown> = {};
        let zcodeId = sessionId;
        try {
            resumed = obj(await server.request('session/resume', { sessionId }));
            await server.request('session/subscribe', { sessionId, deliveryKind: 'web-remote-replayable' });
        } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (!/session not found/iu.test(message)) throw new JsonRpcError(-32603, message || 'session/load failed');
            // ZCode 只在首轮活动后才把会话落盘；空白会话在 app-server 重启后恢复不到。
            // 这类会话没有可保留的历史，用同一个 id 新建底层会话，后续落盘仍沿用
            // 原 ACP 会话 id，再重启时就能正常恢复。
            try {
                const created = obj(
                    await server.request('session/create', {
                        sessionId,
                        workspace: { workspaceKey: cwd, workspacePath: cwd },
                    })
                );
                const fresh = parseSessionInfo(obj(created).session) ?? parseSessionInfo(created);
                if (fresh === null) throw new Error('ZCode did not return a session id');
                zcodeId = fresh.sessionId;
                await server.request('session/subscribe', { sessionId: zcodeId, deliveryKind: 'web-remote-replayable' });
                resumed = created;
            } catch (fallback) {
                throw new JsonRpcError(-32603, fallback instanceof Error ? fallback.message : 'session/load failed');
            }
        }
        const settings = parseModelSettings(resumed);
        const info = parseSessionInfo(resumed.session);
        this.#sessions.set(sessionId, { settings, lastSeq: 0, interactions: new AbortController(), zcodeId });
        return { modes: toAcpModes(info?.mode), models: toAcpModels(settings), configOptions: configOptions(settings) };
    }

    /** 按底层 ZCode 会话 id 找 ACP 会话（恢复失败重建后两者可能不同）。 */
    #sessionByZcodeId(zcodeId: string): { id: string; session: AcpSession } | undefined {
        for (const [id, session] of this.#sessions) {
            if (session.zcodeId === zcodeId) return { id, session };
        }
        return undefined;
    }

    /**
     * 发送一次 prompt，并等待 ZCode 的 `turn.completed`。
     *
     * @param params - ACP `session/prompt` 参数。
     * @returns `{stopReason}`。
     */
    async #prompt(params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const sessionId = str(params.sessionId);
        if (sessionId === '' || !this.#sessions.has(sessionId)) throw new JsonRpcError(-32602, 'Unknown session');
        if (this.#pendingPrompts.has(sessionId)) throw new JsonRpcError(-32603, 'Session already has an active prompt');
        const text = extractPromptText(params.prompt);
        const attachments = extractPromptAttachments(params.prompt);
        if (text.trim() === '' && attachments.length === 0) throw new JsonRpcError(-32602, 'Prompt text or image is required');
        const server = this.#appServer;
        if (server === null) throw new JsonRpcError(-32603, 'ZCode app-server is not running');
        const zcodeId = this.#sessions.get(sessionId)!.zcodeId;
        return new Promise((resolve, reject) => {
            const pending: PendingPrompt = {
                resolve,
                reject,
                cancelling: false,
                seenTools: new Set<string>(),
                toolInputs: new Map<string, StreamedToolInput>(),
                sentText: false,
                streamedText: '',
                stop: () => void server.request('session/stop', { sessionId: zcodeId }).catch(() => {}),
            };
            this.#pendingPrompts.set(sessionId, pending);
            this.#armPromptTimeout(sessionId, pending);
            void this.#sendPromptWithRetry(server, sessionId, pending, zcodeId, text, attachments).catch(error => {
                if (this.#pendingPrompts.get(sessionId) === pending && !pending.cancelling) {
                    const busy = isActivePromptError(error);
                    this.#rejectPrompt(sessionId, error instanceof Error ? error : new Error('session/send failed'), !busy);
                }
            });
        });
    }

    /**
     * 发送 ZCode `session/send`；刚被取消的回合还没清掉 activeAbortController 时
     * 会返回 -32010 "A prompt is already running"，短退避重试后再失败。
     */
    async #sendPromptWithRetry(
        server: ZcodeAppServer,
        sessionId: string,
        pending: PendingPrompt,
        zcodeId: string,
        text: string,
        attachments: ReturnType<typeof extractPromptAttachments>,
        attempt = 0
    ): Promise<void> {
        if (this.#pendingPrompts.get(sessionId) !== pending || pending.cancelling) return;
        try {
            await server.request('session/send', {
                sessionId: zcodeId,
                content: text,
                ...(attachments.length === 0 ? {} : { attachments }),
            });
        } catch (error) {
            if (this.#pendingPrompts.get(sessionId) !== pending || pending.cancelling) return;
            const delay = PROMPT_SEND_RETRY_DELAYS_MS[attempt];
            if (delay === undefined || !isActivePromptError(error)) throw error;
            await new Promise<void>(resolve => setTimeout(resolve, delay));
            return this.#sendPromptWithRetry(server, sessionId, pending, zcodeId, text, attachments, attempt + 1);
        }
    }

    /**
     * 给进行中的 prompt 装上空闲计时：一段时间没有任何事件才算超时。
     *
     * 曾经是固定的 30 分钟总时长，多工具的长回合（例如连续几十次命令）会被
     * 拦腰截断成 `prompt timed out`；只要 ZCode 还在发事件，这一轮就还活着。
     *
     * @param sessionId - ACP 会话 id。
     * @param pending - 进行中的 prompt。
     */
    #armPromptTimeout(sessionId: string, pending: PendingPrompt): void {
        clearTimeout(pending.timer);
        pending.timer = setTimeout(
            () => {
                this.#rejectPrompt(sessionId, new JsonRpcError(-32603, 'prompt timed out'), true);
                pending.stop();
            },
            this.#options.promptTimeoutMs ?? 30 * 60_000
        );
    }

    /**
     * 切换 ZCode 模型。
     *
     * @param params - ACP `session/set_model` 参数。
     * @returns 空对象。
     */
    async #setModel(params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const sessionId = str(params.sessionId);
        const modelId = str(params.modelId);
        const parsed = parseModelId(modelId);
        if (sessionId === '' || parsed === null) throw new JsonRpcError(-32602, 'sessionId and provider:model are required');
        const server = this.#appServer;
        if (server === null) throw new JsonRpcError(-32603, 'ZCode app-server is not running');
        const session = this.#sessions.get(sessionId);
        if (!session) throw new JsonRpcError(-32602, 'Unknown session');
        const entry = session.settings.available.find(item => item.providerId === parsed.providerId && item.modelId === parsed.modelId);
        const reasoningLevel = entry?.reasoning?.defaultLevel;
        const model: Record<string, unknown> = { providerId: parsed.providerId, modelId: parsed.modelId };
        if (reasoningLevel !== undefined) model.options = { reasoningLevel };
        try {
            await server.request('session/setModel', { sessionId: session.zcodeId, model });
            session.settings.current = { ...parsed, ...(reasoningLevel ? { reasoningLevel } : {}) };
        } catch (error) {
            throw new JsonRpcError(-32603, error instanceof Error ? error.message : 'session/setModel failed');
        }
        return {};
    }

    /**
     * 切换 ZCode 模式。
     *
     * @param params - ACP `session/set_mode` 参数。
     * @returns 空对象。
     */
    async #setMode(params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const sessionId = str(params.sessionId);
        const session = this.#sessions.get(sessionId);
        if (!session) throw new JsonRpcError(-32602, 'Unknown session');
        const modeId = str(params.modeId);
        if (modeId === '') throw new JsonRpcError(-32602, 'sessionId and modeId are required');
        const server = this.#appServer;
        if (server === null) throw new JsonRpcError(-32603, 'ZCode app-server is not running');
        try {
            await server.request('session/setMode', { sessionId: session.zcodeId, mode: modeId });
        } catch (error) {
            throw new JsonRpcError(-32603, error instanceof Error ? error.message : 'session/setMode failed');
        }
        return {};
    }

    /**
     * 兼容 ACP 的 config option 设置（model 走 set_model，其余忽略）。
     *
     * @param params - ACP `session/set_config_option` 参数。
     * @returns 空对象。
     */
    async #setConfigOption(params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const sessionId = str(params.sessionId);
        const session = this.#sessions.get(sessionId);
        if (!session || !this.#appServer) throw new JsonRpcError(-32602, 'Unknown session');
        const configId = str(params.configId);
        const value = str(params.value);
        if ((configId === 'model' || configId === 'model_id') && value !== '') {
            await this.#setModel({ sessionId, modelId: value });
        } else if (configId === 'reasoning_effort') {
            const current = session.settings.current;
            const model = session.settings.available.find(m => m.modelId === current?.modelId && m.providerId === current?.providerId);
            if (!current || !model?.reasoning?.levels.some(item => item.value === value)) {
                throw new JsonRpcError(-32602, 'Unsupported reasoning effort');
            }
            await this.#appServer.request('session/setModel', {
                sessionId: session.zcodeId,
                model: { providerId: current.providerId, modelId: current.modelId, options: { reasoningLevel: value } },
            });
            current.reasoningLevel = value;
        } else {
            throw new JsonRpcError(-32602, 'Unknown option');
        }
        return { configOptions: configOptions(session.settings) };
    }

    /**
     * 确保 ZCode app-server 已启动。
     *
     * @param cwd - app-server 工作目录（首次启动时确定）。
     * @returns 运行中的 app-server。
     */
    async #ensureAppServer(cwd: string): Promise<ZcodeAppServer> {
        if (this.#appServer !== null) return this.#appServer;
        if (this.#starting !== null) return this.#starting;
        const starting = (async () => {
            const server = new ZcodeAppServer({
                zcodeEntry: this.#options.zcodeEntry,
                requestTimeoutMs: this.#options.requestTimeoutMs ?? 30_000,
                onExit: () => this.#forgetSessions('app-server exited'),
                cwd,
                ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
                ...(this.#options.spawnImpl === undefined ? {} : { spawnImpl: this.#options.spawnImpl }),
                log: message => this.#log(message),
            });
            this.#startingServer = server;
            server.onPush(push => this.#onPush(push));
            server.onInteraction(interaction => this.#onInteraction(interaction));
            try {
                await server.start();
                if (this.#closed) throw new Error('ACP closed');
            } catch (error) {
                await server.close().catch(() => {});
                throw error;
            }
            this.#appServer = server;
            return server;
        })();
        this.#starting = starting;
        try {
            return await starting;
        } finally {
            this.#startingServer = null;
            this.#starting = null;
        }
    }

    /**
     * 处理 ZCode 推送事件。
     *
     * @param push - 推送帧。
     */
    #onPush(push: { method: string; params: Record<string, unknown> }): void {
        if (push.method !== 'session/event') return;
        const event = parseEvent(push.params);
        if (event === null) return;
        const found = this.#sessionByZcodeId(event.sessionId);
        if (!found || event.seq <= found.session.lastSeq) return;
        const sessionId = found.id;
        found.session.lastSeq = event.seq;
        const pending = this.#pendingPrompts.get(sessionId);
        if (!pending) return;
        if (event.type === 'turn.started' && event.turnId) pending.turnId = event.turnId;
        if (event.turnId && pending.turnId && pending.turnId !== event.turnId) return;
        // 这一轮还在产生事件：重置空闲计时，长回合不会因总时长被截断。
        this.#armPromptTimeout(sessionId, pending);
        if (pending.cancelling) {
            // 用户已取消：忽略取消后的残余输出，等 ZCode 自己到达终态再兑现 cancelled。
            if (event.type === 'turn.completed' || event.type === 'turn.failed') {
                this.#resolvePrompt(sessionId, { stopReason: 'cancelled' });
            }
            return;
        }
        if (event.type === 'model.streaming') {
            toolInputFromEvent(event, pending.toolInputs);
            const chunk = streamChunkFromEvent(event);
            if (chunk !== null) {
                if (chunk.kind === 'reasoning') {
                    this.#notifyUpdate(sessionId, {
                        sessionUpdate: 'agent_thought_chunk',
                        content: { type: 'text', text: chunk.delta },
                    });
                } else {
                    pending.sentText = true;
                    pending.streamedText += chunk.delta;
                    this.#notifyUpdate(sessionId, {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: chunk.delta },
                    });
                }
            }
            return;
        }
        if (event.type === 'tool.updated' || event.type === 'permission.resolved') {
            const update = toolUpdateFromEvent(event, pending.seenTools, pending.toolInputs);
            if (update !== null) this.#notifyUpdate(sessionId, update);
            return;
        }
        if (event.type === 'turn.completed') {
            if (obj(event.payload).resultType === 'failed') {
                this.#rejectPrompt(sessionId, new JsonRpcError(-32603, str(obj(event.payload?.error).message) || 'ZCode turn failed'));
                return;
            }
            // 流式增量已覆盖回答时不再重发整段正文；没有流式事件时退回完成事件
            // 里的最终回答，只补尚未发过的尾部。
            const text = assistantTextFromCompleted(event);
            const remaining = !pending.sentText ? text : text.startsWith(pending.streamedText) ? text.slice(pending.streamedText.length) : '';
            if (remaining !== '') {
                this.#notifyUpdate(sessionId, {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: remaining },
                });
            }
            const resultType = str(obj(event.payload).resultType);
            this.#resolvePrompt(sessionId, { stopReason: resultType === 'cancelled' ? 'cancelled' : 'end_turn' });
            return;
        }
        if (event.type === 'turn.failed') {
            const error = obj(obj(event.payload).error);
            const reason = str(error.message) || 'ZCode turn failed';
            this.#rejectPrompt(sessionId, new JsonRpcError(-32603, reason));
        }
    }

    /**
     * 处理 ZCode 反向交互请求。
     *
     * @param interaction - 反向请求。
     */
    #onInteraction(interaction: ZcodeInteraction): void {
        const respond = (response: Record<string, unknown>): void => {
            try {
                interaction.respond(response);
            } catch {
                // app-server 可能已退出；忽略。
            }
        };
        const found = this.#sessionByZcodeId(str(interaction.params.sessionId));
        if (!found) {
            respond({ action: 'decline' });
            return;
        }
        const key = interactionKey(interaction.method, interaction.params);
        if (key !== null) {
            const cached = this.#interactionResults.get(key);
            if (cached !== undefined) {
                if (Date.now() - cached.at <= ZcodeAcpServer.interactionResultTtlMs) {
                    respond(cached.response);
                    return;
                }
                this.#interactionResults.delete(key);
            }
            const inflight = this.#inflightInteractions.get(key);
            if (inflight !== undefined) {
                void inflight.then(respond, () => respond({ action: 'decline' }));
                return;
            }
        }
        const promise = this.#performInteraction(interaction, found.session, found.id).catch(error => {
            this.#log(`interaction failed: ${error instanceof Error ? error.message : 'unknown'}`);
            return { action: 'decline' } as Record<string, unknown>;
        });
        if (key !== null) {
            this.#inflightInteractions.set(key, promise);
            void promise.then(response => {
                if (this.#inflightInteractions.get(key) === promise) this.#inflightInteractions.delete(key);
                this.#rememberInteraction(key, response);
            });
        }
        void promise.then(respond);
    }

    /** 一次真正的 ACP 反向请求；同一 requestId 的重发由 #onInteraction 合并到这里。 */
    async #performInteraction(interaction: ZcodeInteraction, session: AcpSession, sessionId: string): Promise<Record<string, unknown>> {
        const acpParams: Record<string, unknown> = { ...interaction.params, sessionId };
        const question = interaction.method === 'interaction/requestUserInput';
        const timeoutMs = question ? (this.#options.questionTimeoutMs ?? 12 * 60_000) : (this.#options.interactionTimeoutMs ?? 300_000);
        const signal = AbortSignal.any([session.interactions.signal, AbortSignal.timeout(timeoutMs)]);
        if (interaction.method === 'interaction/requestPermission') {
            const response = await this.#connection?.request('session/request_permission', toAcpPermissionRequest(acpParams), signal);
            return permissionOutcomeToZcode(response);
        }
        if (question) {
            const isPlan = str(obj(acpParams.schema).interaction) === 'plan_approval';
            const response = await this.#connection?.request('session/request_permission', toAcpQuestionRequest(acpParams), signal);
            return questionOutcomeToZcode(response, isPlan);
        }
        return { action: 'decline' };
    }

    /** 记住刚完成的交互结果，ZCode 的迟到重发直接回放；限制数量与时效。 */
    #rememberInteraction(key: string, response: Record<string, unknown>): void {
        const now = Date.now();
        this.#interactionResults.set(key, { response, at: now });
        for (const [k, v] of this.#interactionResults) {
            if (now - v.at > ZcodeAcpServer.interactionResultTtlMs) this.#interactionResults.delete(k);
        }
        while (this.#interactionResults.size > 256) {
            const first = this.#interactionResults.keys().next().value;
            if (first === undefined) break;
            this.#interactionResults.delete(first);
        }
    }

    /**
     * 发送一条 ACP `session/update` 通知。
     *
     * @param sessionId - 会话 id。
     * @param update - ACP update 对象。
     */
    #notifyUpdate(sessionId: string, update: Record<string, unknown>): void {
        this.#connection?.notify('session/update', { sessionId, update });
    }

    /**
     * 兑现进行中的 prompt。
     *
     * @param sessionId - 会话 id。
     * @param result - prompt 响应（含 stopReason）。
     */
    #resolvePrompt(sessionId: string, result: Record<string, unknown>): void {
        const pending = this.#pendingPrompts.get(sessionId);
        if (pending === undefined) return;
        clearTimeout(pending.timer);
        clearTimeout(pending.cancelSettleTimer);
        pending.cancelSettleTimer = undefined;
        this.#pendingPrompts.delete(sessionId);
        pending.resolve(result);
    }

    /**
     * 拒绝进行中的 prompt（ZCode 的 `turn.failed`，例如模型计费/网络错误）。
     *
     * @param sessionId - 会话 id。
     * @param error - 返回给 ACP 客户端的错误。
     */
    #rejectPrompt(sessionId: string, error: Error, invalidate = false): void {
        if (invalidate) {
            this.#sessions.get(sessionId)?.interactions.abort();
            this.#sessions.delete(sessionId);
        }
        const pending = this.#pendingPrompts.get(sessionId);
        if (pending === undefined) return;
        clearTimeout(pending.timer);
        clearTimeout(pending.cancelSettleTimer);
        pending.cancelSettleTimer = undefined;
        this.#pendingPrompts.delete(sessionId);
        pending.reject(error);
    }
}
