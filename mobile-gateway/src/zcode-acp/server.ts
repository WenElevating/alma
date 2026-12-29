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
    interactionTimeoutMs?: number;
    /** 诊断日志（stderr）。 */
    log?: (message: string) => void;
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
        try {
            await server.request('session/stop', { sessionId: session.zcodeId });
            if (pending === this.#pendingPrompts.get(sessionId)) this.#resolvePrompt(sessionId, { stopReason: 'cancelled' });
        } catch (error) {
            if (pending === this.#pendingPrompts.get(sessionId)) {
                this.#rejectPrompt(sessionId, error instanceof Error ? error : new Error('session/stop failed'), true);
            }
        }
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
            void server
                .request('session/send', {
                    sessionId: zcodeId,
                    content: text,
                    ...(attachments.length === 0 ? {} : { attachments }),
                })
                .catch(error => {
                    if (this.#pendingPrompts.get(sessionId) === pending && !pending.cancelling) {
                        this.#rejectPrompt(sessionId, error instanceof Error ? error : new Error('session/send failed'), true);
                    }
                });
        });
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
        void (async () => {
            try {
                const found = this.#sessionByZcodeId(str(interaction.params.sessionId));
                if (!found) {
                    interaction.respond({ action: 'decline' });
                    return;
                }
                const session = found.session;
                const acpParams: Record<string, unknown> = { ...interaction.params, sessionId: found.id };
                const signal = AbortSignal.any([session.interactions.signal, AbortSignal.timeout(this.#options.interactionTimeoutMs ?? 300_000)]);
                if (interaction.method === 'interaction/requestPermission') {
                    const response = await this.#connection?.request('session/request_permission', toAcpPermissionRequest(acpParams), signal);
                    interaction.respond(permissionOutcomeToZcode(response));
                    return;
                }
                if (interaction.method === 'interaction/requestUserInput') {
                    const isPlan = str(obj(acpParams.schema).interaction) === 'plan_approval';
                    const response = await this.#connection?.request('session/request_permission', toAcpQuestionRequest(acpParams), signal);
                    interaction.respond(questionOutcomeToZcode(response, isPlan));
                    return;
                }
                interaction.respond({ action: 'decline' });
            } catch (error) {
                this.#log(`interaction failed: ${error instanceof Error ? error.message : 'unknown'}`);
                try {
                    interaction.respond({ action: 'decline' });
                } catch {
                    // app-server 可能已退出；忽略。
                }
            }
        })();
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
        this.#pendingPrompts.delete(sessionId);
        pending.reject(error);
    }
}
