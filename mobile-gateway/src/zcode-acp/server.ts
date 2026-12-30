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
    isZcodeMode,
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
import { ZcodeSubagentBridge } from './subagent-bridge.ts';
import { persistedPlanMode, planMode, snapshotPlanMode } from './plan-mode.ts';
import {
    compactSignalToStatusText,
    compactTimelineSignal,
    contextUsageFromRead,
    contextWindowOfSettings,
    extractLatestCompactSummary,
    parseCompactCommand,
    toHeartbeatUpdate,
    toUsageUpdate,
    type ZcodeContextUsage,
} from './context.ts';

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
    /** 回合结束且没有后台任务后，等待可能的后台通知续轮启动的静默宽限（默认 200ms）。 */
    backgroundSettleMs?: number;
    /** 回合结束时查询 ZCode 会话快照（后台任务）的超时；失败按无后台任务处理。 */
    backgroundCheckTimeoutMs?: number;
    /** 主回合结束后最多等待后台任务续轮的总时长（默认 25 分钟；超过则先交付已有回复，避免无限挂起）。 */
    backgroundWaitTimeoutMs?: number;
    /** 等待后台任务/原生压缩期间向 Alma 发送 session_info_update 心跳的间隔（默认 30 秒，测试可调小）。 */
    heartbeatIntervalMs?: number;
    /** 测试注入的子代理产物根目录（默认 `~/.zcode/cli/agents`）。 */
    subagentAgentsRootDir?: string;
    /** 测试注入的子代理文件读取器。 */
    subagentFs?: ConstructorParameters<typeof ZcodeSubagentBridge>[0]['fs'];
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
    currentMode?: string;
    /** Invalidate asynchronous readbacks on every newer mode event or explicit setter. */
    modeRevision: number;
    modeSeq: number;
    interactions: AbortController;
    /** 最近一次已知的真实上下文占用（usage_update 用，避免使用回合累计值）。 */
    contextUsage?: ZcodeContextUsage;
    /** 底层 ZCode 会话 id；正常与外部 ACP id 相同，兼容异常兜底时可能不同。 */
    zcodeId: string;
    /** A missing persisted session was recreated, so it cannot prove a previous plan exit. */
    recreated?: boolean;
    cwd: string;
}

/** 进行中的 prompt 等待器。 */
interface PendingPrompt {
    turnId?: string;
    /** 当前 ZCode 回合是否仍在执行（false = 刚完成，等待后台任务或静默收尾）。 */
    turnRunning: boolean;
    /** 本逻辑 prompt 已接受的 ZCode 回合数（主回合为 1，后台通知续轮递增）。 */
    turnIndex: number;
    seenTools: Set<string>;
    /** 本轮流式到达的工具参数；scheduled 事件会省略它，只能从这里取。 */
    toolInputs: Map<string, StreamedToolInput>;
    /** 见过的工具名（progress/result 不带 toolName 时保持正确名称）。 */
    toolNames: Map<string, string>;
    /** 当前回合是否已流式发送过正文；完成后不再重发整段回答。 */
    sentText: boolean;
    /** 当前回合已流式发送的正文，用于在完成事件只带最终回答时补齐尚未发过的尾部。 */
    streamedText: string;
    /** 当前回合是否已开始输出正文（续轮首段前补段落分隔）。 */
    turnTextStarted: boolean;
    /** 本次逻辑 prompt 是否已向 ACP 输出过正文。 */
    emittedText: boolean;
    /** 空闲计时器：每收到一个事件就重新计时，长时间有进展的回合不会被截断。 */
    timer?: NodeJS.Timeout;
    /** 取消后等待 ZCode 终态事件的兜底计时。 */
    cancelSettleTimer?: NodeJS.Timeout;
    /** 回合结束后的后台任务确认/静默宽限计时。 */
    settleTimer?: NodeJS.Timeout;
    /** 当前有效的后台任务确认批次；重排后旧批次的结果作废。 */
    backgroundCheckId?: number;
    /** 等待后台续轮或原生压缩期间的轻量心跳定时器。 */
    heartbeatTimer?: NodeJS.Timeout;
    /** 进入后台等待的起始时间戳。 */
    backgroundSince?: number;
    /** 本回合最近一次已知的真实上下文占用。 */
    lastUsage?: ZcodeContextUsage;
    /** 本轮是否为 `/compact` 原生压缩（结束不自动续接后续后台任务）。 */
    compactRun?: boolean;
    /** 当前是否有一组尚未配对的 `Compacting...` UI 状态需要收尾。 */
    compactActive?: boolean;
    /** 本次压缩被 ZCode 判定无需压缩（skipped，如 "Context is up to date"）。 */
    compactSkipped?: boolean;
    /** 压缩前上下文 token 数（用于计算压缩节省量）。 */
    compactPreTokens?: number;
    /** 压缩完成后的 token 数（压缩时间线给出时记录）。 */
    compactPostTokens?: number;
    /** 后台任务仍在跑/等待 ZCode 自动续轮；prompt 保持打开。 */
    awaitingBackground: boolean;
    /** 每个被接受的事件自增；异步确认回来发现变化就放弃本次收尾。 */
    activity: number;
    cancelling: boolean;
    /** 超时后让 ZCode 停下本轮（尽力而为）。 */
    stop: () => void;
    /** 完成时兑现 stopReason 响应。 */
    resolve: (value: Record<string, unknown>) => void;
    /** 失败时拒绝。 */
    reject: (error: Error) => void;
}

type ExternalCompactOutcome = { state: 'compacted' | 'skipped' | 'failed'; message: string; postTokens?: number };

interface ExternalCompactWaiter {
    heartbeatTimer?: NodeJS.Timeout;
    /** 尚未兑现时暂存 resolve；同步完成的 skipped 压缩可能在 RPC 响应返回前就推完终态事件。 */
    resolve?: (value: ExternalCompactOutcome) => void;
    done?: ExternalCompactOutcome;
    timer?: NodeJS.Timeout;
    preTokens?: number;
    postTokens?: number;
}

/** ACP PromptResponse.usage（zUsage: inputTokens/outputTokens/totalTokens/cachedReadTokens?）。 */
function toAcpUsage(usage: ZcodeContextUsage): Record<string, number> {
    return { inputTokens: usage.used, outputTokens: 0, totalTokens: usage.used, cachedReadTokens: 0 };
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
    readonly #subagents: ZcodeSubagentBridge;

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
        this.#subagents = new ZcodeSubagentBridge({
            appServer: cwd => this.#ensureAppServer(cwd ?? this.#options.cwd),
            resolveZcodeSessionId: sessionId => this.#sessions.get(sessionId)?.zcodeId ?? sessionId,
            cwdForSession: sessionId => this.#sessions.get(sessionId)?.cwd,
            isKnownSession: sessionId => this.#sessions.has(sessionId),
            ...(options.subagentAgentsRootDir === undefined ? {} : { agentsRootDir: options.subagentAgentsRootDir }),
            ...(options.subagentFs === undefined ? {} : { fs: options.subagentFs }),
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
                    agentCapabilities: { loadSession: true, _meta: { zcodeSubagents: true } },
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
            default: {
                if (method === '_alma/zcode/planState') return await this.#readPlanState(params);
                if (method === '_alma/zcode/compact') return await this.#compactSession(params);
                if (method.startsWith('_alma/zcode/')) {
                    const handled = await this.#subagents.handle(method, params);
                    if (handled !== undefined) return handled;
                }
                throw new JsonRpcError(-32601, `Method not found: ${method}`);
            }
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
        const external = this.#externalCompact.get(sessionId);
        if (!pending) {
            if (!server || !session || !external) return;
            this.#settleExternalCompact(sessionId, external, { state: 'failed', message: 'Cancelled' });
            await server.request('session/stop', { sessionId: session.zcodeId }).catch(() => {});
            return;
        }
        if (!server || !session || pending.cancelling) return;
        pending.cancelling = true;
        this.#clearSettleTimer(pending);
        this.#armCancelSettle(sessionId, pending);
        try {
            await server.request('session/stop', { sessionId: session.zcodeId });
        } catch (error) {
            // ZCode 的 session/stop 偶尔会超时/报错；不要因取消失败删掉可用会话。
            // cancelSettle 兜底会兑现 cancelled，之后的新 prompt 仍可用（并带 -32010 重试）。
            this.#log(`session/stop failed: ${error instanceof Error ? error.message : 'unknown'}`);
        }
        // 主回合已经结束、只是在等后台通知时没有活跃回合可等终态：停完直接兑现。
        if (!pending.turnRunning && this.#pendingPrompts.get(sessionId) === pending) {
            this.#resolvePrompt(sessionId, { stopReason: 'cancelled' });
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
            currentMode: planMode(result.session)?.currentModeId ?? info.mode,
            modeRevision: 0,
            modeSeq: 0,
            interactions: new AbortController(),
            zcodeId: info.sessionId,
            cwd,
        });
        const models = toAcpModels(modelSettings);
        return {
            sessionId: info.sessionId,
            ...(models === undefined ? {} : { models }),
            modes: { ...toAcpModes(info.mode), ...planMode(result.session) },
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
        let recreated = false;
        try {
            resumed = obj(await server.request('session/resume', { sessionId }));
            const owner = str(obj(resumed.session).sessionId);
            if (owner && owner !== sessionId) throw new JsonRpcError(-32603, 'Wrong session resumed');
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
                const owner = obj(created.session);
                const fresh = parseSessionInfo(owner);
                const path = fresh?.workspace?.workspacePath;
                if (
                    fresh?.sessionId !== sessionId ||
                    (path != null && path !== cwd) ||
                    owner.parentSessionId != null ||
                    fresh.sessionKind === 'subagent' ||
                    !isZcodeMode(fresh.mode) ||
                    fresh.mode === 'plan' ||
                    (owner.planEnabled !== undefined && owner.planEnabled !== false)
                )
                    throw new Error('Unverified ZCode draft');
                recreated = true;
                resumed = created;
            } catch (fallback) {
                throw new JsonRpcError(-32603, fallback instanceof Error ? fallback.message : 'session/load failed');
            }
        }
        // A failed subscription is not a missing session. Only a failed resume may create one.
        await server.request('session/subscribe', { sessionId, deliveryKind: 'web-remote-replayable' });
        const settings = parseModelSettings(resumed);
        const info = parseSessionInfo(resumed.session);
        const last = obj(resumed.runtime).eventSeq;
        const lastSeq = typeof last === 'number' && Number.isSafeInteger(last) && last > 0 ? last : 0;
        const session: AcpSession = {
            settings,
            lastSeq,
            modeSeq: lastSeq,
            modeRevision: 0,
            currentMode: info?.mode,
            interactions: new AbortController(),
            zcodeId: sessionId,
            recreated,
            cwd,
        };
        this.#sessions.set(sessionId, session);
        const proof =
            !recreated && info?.sessionId === sessionId
                ? ((await snapshotPlanMode(server, sessionId, resumed)) ??
                  (await persistedPlanMode(this.#options.env?.ZCODE_SESSION_DB_PATH, sessionId, cwd, info.mode ?? null)))
                : undefined;
        if (this.#sessions.get(sessionId) !== session || session.modeRevision !== 0) throw new JsonRpcError(-32603, 'Session changed while loading');
        session.currentMode = proof?.currentModeId ?? info?.mode;
        // An unpersisted draft starts at ZCode defaults. Never use recreation as proof
        // that a plan ended. The host must independently verify its thread is empty.
        return {
            ...(recreated ? { _meta: { almaRecreatedSessionId: sessionId } } : {}),
            modes: { ...toAcpModes(info?.mode), ...proof },
            models: toAcpModels(settings),
            configOptions: configOptions(settings),
        };
    }

    /** Inspect the exact live owner only. Loading a missing session here can create a blank one. */
    async #readPlanState(params: Record<string, unknown>) {
        const sessionId = str(params.sessionId);
        const session = this.#sessions.get(sessionId);
        const server = this.#appServer;
        const unknown = { known: false };
        if (!session || !server || session.recreated || session.zcodeId !== sessionId || session.cwd !== params.cwd) return unknown;
        const revision = session.modeRevision;
        const busy = () => this.#pendingPrompts.has(sessionId) || this.#autoCompacting.has(sessionId) || this.#externalCompact.has(sessionId);
        if (busy()) return unknown;
        try {
            const snapshot = obj(await server.request('session/read', { sessionId, contentProfile: 'index', messageLimit: 1 }));
            const owner = obj(snapshot.session);
            const cwd = obj(owner.workspace).workspacePath;
            const last = obj(snapshot.runtime).eventSeq;
            if (
                owner.sessionId !== sessionId ||
                owner.parentSessionId != null ||
                owner.sessionKind === 'subagent' ||
                (cwd != null && cwd !== session.cwd) ||
                (owner.planEnabled !== undefined && !planMode(owner)) ||
                (last !== undefined && (typeof last !== 'number' || !Number.isSafeInteger(last) || last < session.lastSeq)) ||
                (last === undefined && session.lastSeq > 0)
            )
                return unknown;
            const mode = await snapshotPlanMode(server, sessionId, snapshot);
            if (
                !mode ||
                mode._meta.zcodeBaseMode === 'plan' ||
                this.#sessions.get(sessionId) !== session ||
                this.#appServer !== server ||
                session.modeRevision !== revision ||
                busy()
            )
                return unknown;
            return { known: true, sessionId, mode: mode._meta.zcodeBaseMode, planEnabled: mode._meta.zcodePlanEnabled };
        } catch {
            return unknown;
        }
    }

    /** 外部触发的原生压缩等待器（key 为 ACP sessionId）。 */
    readonly #externalCompact = new Map<string, ExternalCompactWaiter>();
    /** 正在进行的 `_alma/zcode/compact` 请求去重（key 为 ACP sessionId）。 */
    readonly #compactSessionInflight = new Map<string, Promise<Record<string, unknown>>>();
    /** 每个 ACP 会话当前是否处于 ZCode 自身的压缩过程中。 */
    readonly #autoCompacting = new Set<string>();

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
        const session = this.#sessions.get(sessionId)!;
        const zcodeId = session.zcodeId;
        const compactCommand = attachments.length === 0 ? parseCompactCommand(text) : undefined;
        if (compactCommand !== undefined) return this.#runNativeCompactPrompt(sessionId, session, compactCommand.instructions);
        return new Promise((resolve, reject) => {
            const pending: PendingPrompt = {
                resolve,
                reject,
                cancelling: false,
                turnRunning: true,
                turnIndex: 0,
                seenTools: new Set<string>(),
                toolInputs: new Map<string, StreamedToolInput>(),
                toolNames: new Map<string, string>(),
                sentText: false,
                streamedText: '',
                turnTextStarted: false,
                emittedText: false,
                awaitingBackground: false,
                activity: 0,
                stop: () => void server.request('session/stop', { sessionId: zcodeId }).catch(() => {}),
            };
            pending.lastUsage = session.contextUsage;
            this.#pendingPrompts.set(sessionId, pending);
            this.#armPromptTimeout(sessionId, pending);
            this.#armHeartbeat(sessionId, pending);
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
                // 主回合已结束、后台任务还在跑时没有活跃回合可停；继续等它的续轮事件，
                // 不把正常的长后台任务当成超时。用户仍可显式取消。
                if (pending.awaitingBackground && !pending.turnRunning) {
                    const maxWait = this.#options.backgroundWaitTimeoutMs ?? 25 * 60_000;
                    pending.backgroundSince ??= Date.now();
                    if (Date.now() - pending.backgroundSince >= maxWait) {
                        // 后台任务等得太久仍未触发续轮：先交付已有结果，不拖死会话。
                        this.#finishPrompt(sessionId, pending);
                        return;
                    }
                    this.#armPromptTimeout(sessionId, pending);
                    return;
                }
                this.#rejectPrompt(sessionId, new JsonRpcError(-32603, 'prompt timed out'), true);
                pending.stop();
            },
            this.#options.promptTimeoutMs ?? 30 * 60_000
        );
        pending.timer.unref?.();
    }

    /**
     * 周期性发 `session_info_update` 心跳：Node(mcpc-tech) 与 Go 的流式转换都不把它变成正文，
     * 但 Alma 的 onSessionActivity 会据此重置 240s 空闲看门狗。这样等待后台 Bash/子代理续轮
     * 或 ZCode 原生压缩时，Alma 不会把正常的长等待误判成流式超时。
     */
    #armHeartbeat(sessionId: string, pending: PendingPrompt): void {
        if (pending.heartbeatTimer !== undefined) clearTimeout(pending.heartbeatTimer);
        pending.heartbeatTimer = setTimeout(
            () => {
                pending.heartbeatTimer = undefined;
                if (this.#pendingPrompts.get(sessionId) !== pending || pending.cancelling) return;
                this.#notifyUpdate(sessionId, toHeartbeatUpdate());
                this.#armHeartbeat(sessionId, pending);
            },
            Math.max(50, this.#options.heartbeatIntervalMs ?? 30_000)
        );
        pending.heartbeatTimer.unref?.();
    }

    /** ACP `session/prompt` 收到 `/compact`：走 ZCode 原生压缩，完成后返回精简响应（不进正文）。 */
    #runNativeCompactPrompt(sessionId: string, session: AcpSession, instructions?: string): Promise<Record<string, unknown>> {
        return new Promise((resolve, reject) => {
            const pending: PendingPrompt = {
                resolve,
                reject,
                cancelling: false,
                turnRunning: true,
                turnIndex: 0,
                seenTools: new Set<string>(),
                toolInputs: new Map<string, StreamedToolInput>(),
                toolNames: new Map<string, string>(),
                sentText: true,
                streamedText: '',
                turnTextStarted: false,
                emittedText: true,
                awaitingBackground: false,
                activity: 0,
                compactRun: true,
                compactActive: true,
                stop: () => void this.#appServer?.request('session/stop', { sessionId: session.zcodeId }).catch(() => {}),
            };
            this.#pendingPrompts.set(sessionId, pending);
            this.#notifyUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacting...' } });
            this.#armPromptTimeout(sessionId, pending);
            this.#armHeartbeat(sessionId, pending);
            void this.#callSessionCompact(sessionId, instructions).catch(error => {
                if (this.#pendingPrompts.get(sessionId) !== pending) return;
                if (pending.compactSkipped) {
                    if (pending.compactActive) {
                        pending.compactActive = false;
                        this.#notifyUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacting completed.' } });
                    }
                    this.#resolvePrompt(sessionId, { stopReason: 'end_turn' });
                    return;
                }
                if (pending.compactActive) {
                    pending.compactActive = false;
                    this.#notifyUpdate(sessionId, {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: 'Compacting failed: compact request rejected' },
                    });
                }
                this.#rejectPrompt(sessionId, error instanceof Error ? error : new Error('session/compact failed'), false);
            });
        });
    }

    /** 发起 ZCode `session/compact`；若会话已删除（如超时拒绝）则按 zcodeId 直接调用。 */
    async #callSessionCompact(zcodeId: string, instructions?: string): Promise<Record<string, unknown>> {
        const server = this.#appServer ?? (await this.#ensureAppServer(this.#options.cwd));
        const id = this.#sessions.get(zcodeId)?.zcodeId ?? zcodeId;
        return obj(await server.request('session/compact', { sessionId: id, ...(instructions ? { instructions } : {}) }));
    }

    /**
     * `_alma/zcode/compact` 扩展：供 Alma 手动压缩在原生 ZCode 会话上执行 `session/compact`。
     * 等待压缩终态后读取 `session/messages` 的最近摘要返回给 Alma 落库，不替换底层 sessionId。
     */
    async #compactSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const sessionId = str(params.sessionId);
        const existingRun = this.#compactSessionInflight.get(sessionId);
        if (existingRun) return existingRun;
        const run = this.#runCompactSession(params).finally(() => {
            if (this.#compactSessionInflight.get(sessionId) === run) this.#compactSessionInflight.delete(sessionId);
        });
        this.#compactSessionInflight.set(sessionId, run);
        return run;
    }

    async #runCompactSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const requestedId = str(params.sessionId);
        const instructions = str(params.instructions);
        const sessionId = requestedId || (this.#sessions.size === 1 ? [...this.#sessions.keys()][0] : '');
        if (!sessionId) return { ok: false, code: 'session_not_found' };
        let session = this.#sessions.get(sessionId);
        if (!session) {
            await this.#loadSession({ sessionId, cwd: this.#options.cwd });
            session = this.#sessions.get(sessionId);
        }
        if (!session) return { ok: false, code: 'session_not_found' };
        const active = this.#pendingPrompts.get(sessionId);
        if (active) {
            if (active.turnRunning || active.compactRun) return { ok: false, code: 'busy' };
            this.#finishPrompt(sessionId, active);
        }
        // 先注册等待器再发 RPC：skipped（如 "Context is up to date"）可在 20ms 内推完 skipped 与 turn.completed，
        // 都早于 session/compact 响应返回。事件若在注册前已到达会暂存在 token.done，await 时立刻兑现。
        const waiter = this.#registerExternalCompactWaiter(sessionId);
        const before = await this.#readContextUsage(session);
        if (before && waiter.preTokens === undefined) waiter.preTokens = before.used;
        const server = this.#appServer ?? (await this.#ensureAppServer(session.cwd));
        let alreadyRunning = false;
        try {
            const accepted = obj(
                await server.request('session/compact', {
                    sessionId: session.zcodeId,
                    ...(instructions ? { instructions } : {}),
                })
            );
            alreadyRunning = str(obj(accepted.compact).state) === 'already_running';
        } catch (error) {
            this.#settleExternalCompact(sessionId, waiter, undefined);
            const message = error instanceof Error ? error.message : String(error);
            if (/method not found|-32601/iu.test(message)) return { ok: false, code: 'unsupported', error: message };
            if (/already running|while a prompt is running|session busy/iu.test(message)) return { ok: false, code: 'busy', message };
            return { ok: false, code: 'failed', error: message };
        }
        const outcome = await this.#awaitExternalCompact(sessionId, waiter);
        if (outcome.state === 'failed') return { ok: false, code: 'failed', error: outcome.message };
        if (outcome.state === 'skipped') {
            const current = await this.#readContextUsage(session);
            return { ok: true, state: 'skipped', message: outcome.message, ...(current ? { postTokens: current.used } : {}) };
        }
        const after = await this.#readContextUsage(session);
        const extracted = await this.#readLatestCompactSummary(session);
        // 本次压缩已推进压缩边界后，session/messages 里的摘要就是本次结果；若用户在等 already_running 时
        // 桥刚挂上（边界晚于 before），token 优先取 session/read 的实时占用，再用时间线值兜底。
        const postTokens = after?.used ?? outcome.postTokens ?? extracted?.postTokens ?? waiter.postTokens;
        this.#notifyUpdate(sessionId, toUsageUpdate(after ?? { used: postTokens ?? 0 }, contextWindowOfSettings(session.settings)));
        return {
            ok: true,
            state: 'compacted',
            alreadyRunning,
            ...(before ? { preTokens: before.used } : {}),
            ...(postTokens !== undefined ? { postTokens } : {}),
            ...(extracted ? { summary: extracted.summary } : {}),
        };
    }

    /** 注册外部压缩等待器并启动心跳与超时计时；终态事件通过 #settleExternalCompact 兑现。 */
    #registerExternalCompactWaiter(sessionId: string): ExternalCompactWaiter {
        const token: ExternalCompactWaiter = {};
        this.#externalCompact.set(sessionId, token);
        const timeoutMs = this.#options.promptTimeoutMs ?? 15 * 60_000;
        const beatMs = Math.max(50, this.#options.heartbeatIntervalMs ?? 30_000);
        const beat = () => {
            if (this.#externalCompact.get(sessionId) !== token) return;
            this.#notifyUpdate(sessionId, toHeartbeatUpdate());
            token.heartbeatTimer = setTimeout(beat, beatMs);
            token.heartbeatTimer.unref?.();
        };
        token.heartbeatTimer = setTimeout(beat, beatMs);
        token.heartbeatTimer.unref?.();
        token.timer = setTimeout(() => {
            this.#settleExternalCompact(sessionId, token, { state: 'failed', message: 'session/compact timed out' });
        }, timeoutMs);
        token.timer.unref?.();
        return token;
    }

    #settleExternalCompact(sessionId: string, token: ExternalCompactWaiter, outcome: ExternalCompactOutcome | undefined): void {
        if (token.done && outcome !== undefined) return;
        if (this.#externalCompact.get(sessionId) === token) this.#externalCompact.delete(sessionId);
        if (token.timer) clearTimeout(token.timer);
        if (token.heartbeatTimer) clearTimeout(token.heartbeatTimer);
        if (outcome === undefined) return;
        token.done = outcome;
        const resolve = token.resolve;
        token.resolve = undefined;
        resolve?.(outcome);
    }

    async #awaitExternalCompact(sessionId: string, token: ExternalCompactWaiter): Promise<ExternalCompactOutcome> {
        if (token.done) return token.done;
        return new Promise(resolve => {
            token.resolve = value => resolve(value);
        });
    }

    async #readContextUsage(session: AcpSession): Promise<ZcodeContextUsage | undefined> {
        const server = this.#appServer;
        if (!server) return session.contextUsage;
        try {
            const result = await server.request('session/read', { sessionId: session.zcodeId, contentProfile: 'index', messageLimit: 1 });
            const usage = contextUsageFromRead(result);
            if (usage) {
                // 优先使用桥目录里该模型的真实窗口（ZCode session/read 的 size 有时回落到 200k 默认值）。
                session.contextUsage = { ...usage, size: contextWindowOfSettings(session.settings) ?? usage.size };
            }
            return session.contextUsage;
        } catch {
            return session.contextUsage;
        }
    }

    async #readLatestCompactSummary(session: AcpSession): Promise<{ summary: string; postTokens?: number } | undefined> {
        const server = this.#appServer;
        if (!server) return undefined;
        try {
            const result = obj(
                await server.request('session/messages', {
                    sessionId: session.zcodeId,
                    direction: 'newest',
                    limit: 40,
                })
            );
            const messages = Array.isArray(result.messages) ? result.messages : [];
            return extractLatestCompactSummary(messages);
        } catch {
            return undefined;
        }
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
            session.modeRevision++;
            await server.request('session/setMode', { sessionId: session.zcodeId, mode: modeId });
            if (this.#sessions.get(sessionId) !== session) throw new Error('Session changed while setting mode');
            session.modeSeq = session.lastSeq;
            session.currentMode = modeId;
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
        if (event.type === 'session.updated') {
            const mode = planMode(event.payload);
            if (mode) this.#publishMode(sessionId, found.session, mode);
            // 原生自动压缩 / 手动压缩时间线与模型重试状态：刷新桥空闲计时，并向 ACP 转发状态/心跳。
            const pendingForSession = this.#pendingPrompts.get(sessionId);
            if (pendingForSession && !pendingForSession.cancelling) {
                pendingForSession.activity++;
                this.#armPromptTimeout(sessionId, pendingForSession);
            }
            this.#onSessionUpdated(sessionId, found.session, obj(event.payload), pendingForSession);
            return;
        }
        const pending = this.#pendingPrompts.get(sessionId);
        if (!pending) {
            if (event.type === 'turn.failed' || event.type === 'turn.completed') {
                const external = this.#externalCompact.get(sessionId);
                if (external) {
                    const message = assistantTextFromCompleted(event) || 'Compact ended';
                    const failed =
                        event.type === 'turn.failed' || str(obj(event.payload).resultType) === 'failed' || str(obj(event.payload).resultType) === 'error';
                    const skipped = /no compression needed|up to date/iu.test(message);
                    this.#settleExternalCompact(
                        sessionId,
                        external,
                        failed ? { state: 'failed', message } : skipped ? { state: 'skipped', message } : { state: 'compacted', message }
                    );
                }
            }
            return;
        }
        // ZCode 的后台任务完成通知会在主回合结束后自动开启续轮（新 turnId）；
        // 它们属于同一个逻辑 prompt，不能按 turnId 过滤掉。
        pending.activity++;
        // 这一轮还在产生事件：重置空闲计时，长回合不会因总时长被截断。
        this.#armPromptTimeout(sessionId, pending);
        if (pending.cancelling) {
            // 用户已取消：忽略取消后的残余输出，等 ZCode 自己到达终态再兑现 cancelled。
            if (event.type === 'turn.completed' || event.type === 'turn.failed') {
                this.#resolvePrompt(sessionId, { stopReason: 'cancelled' });
            }
            return;
        }
        if (event.type === 'turn.started') {
            pending.turnId = event.turnId;
            pending.turnRunning = true;
            pending.turnIndex++;
            pending.awaitingBackground = false;
            pending.backgroundSince = undefined;
            pending.sentText = false;
            pending.streamedText = '';
            pending.turnTextStarted = false;
            this.#clearSettleTimer(pending);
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
                    this.#emitText(sessionId, pending, chunk.delta);
                }
            }
            return;
        }
        if (event.type === 'tool.updated' || event.type === 'permission.resolved') {
            const update = toolUpdateFromEvent(event, pending.seenTools, pending.toolInputs, pending.toolNames);
            if (update !== null) this.#notifyUpdate(sessionId, update);
            // A successful review can still ask for revisions. Confirm the effective bit
            // rather than treating an approval answer or a tool's text as a mode change.
            if (update?.status === 'completed' && found.session.currentMode === 'plan' && pending.toolNames.get(str(update.toolCallId)) === 'ExitPlanMode') {
                void this.#readPlanExit(sessionId, found.session, event.seq);
            }
            return;
        }
        if (event.type === 'turn.completed') {
            const external = this.#externalCompact.get(sessionId);
            if (external) {
                const text = assistantTextFromCompleted(event);
                const failed = str(obj(event.payload).resultType) === 'failed' || str(obj(event.payload).resultType) === 'error';
                const skipped = /no compression needed|up to date/iu.test(text);
                this.#settleExternalCompact(
                    sessionId,
                    external,
                    failed
                        ? { state: 'failed', message: text || 'Compact failed' }
                        : skipped
                          ? { state: 'skipped', message: text }
                          : { state: 'compacted', message: text || 'Compacted' }
                );
            }
            if (pending.compactRun) {
                const resultType = str(obj(event.payload).resultType);
                const text = assistantTextFromCompleted(event);
                const skipped = pending.compactSkipped || /no compression needed|up to date/iu.test(text);
                if (pending.compactActive) {
                    pending.compactActive = false;
                    // "Compacting completed." 会被 Alma 的 acpCompactionStatus 拦截用于关闭 byAgent 压缩动画，
                    // 不会进入助手正文。skipped 也必须发它配对开头的 Compacting...，否则会话会一直停在压缩中。
                    if (resultType !== 'cancelled') {
                        this.#notifyUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacting completed.' } });
                    }
                }
                if (skipped && resultType !== 'cancelled') {
                    void this.#readContextUsage(found.session).then(u => {
                        if (u) this.#notifyUpdate(sessionId, toUsageUpdate(u, contextWindowOfSettings(found.session.settings)));
                    });
                }
                this.#resolvePrompt(sessionId, { stopReason: resultType === 'cancelled' ? 'cancelled' : 'end_turn' });
                return;
            }
            if (obj(event.payload).resultType === 'failed') {
                this.#rejectPrompt(sessionId, new JsonRpcError(-32603, str(obj(event.payload?.error).message) || 'ZCode turn failed'));
                return;
            }
            // 流式增量已覆盖回答时不再重发整段正文；没有流式事件时退回完成事件
            // 里的最终回答，只补尚未发过的尾部。
            const text = assistantTextFromCompleted(event);
            const remaining = !pending.sentText ? text : text.startsWith(pending.streamedText) ? text.slice(pending.streamedText.length) : '';
            if (remaining !== '') this.#emitText(sessionId, pending, remaining);
            if (str(obj(event.payload).resultType) === 'cancelled') {
                this.#resolvePrompt(sessionId, { stopReason: 'cancelled' });
                return;
            }
            void this.#readContextUsage(found.session).then(usage => {
                if (!usage || this.#pendingPrompts.get(sessionId) !== pending) return;
                pending.lastUsage = usage;
            });
            // 这个 ZCode 回合结束不代表逻辑任务结束：后台子代理/任务完成会自动
            // 开始续轮。先确认还有没有后台任务；没有也要等一个短静默窗，避免
            // 后台通知续轮恰好正在启动时把 prompt 过早关掉。
            pending.turnRunning = false;
            pending.sentText = false;
            pending.streamedText = '';
            pending.turnTextStarted = false;
            pending.awaitingBackground = true;
            pending.backgroundSince ??= Date.now();
            this.#scheduleBackgroundCheck(sessionId, pending);
            return;
        }
        if (event.type === 'turn.failed') {
            const external = this.#externalCompact.get(sessionId);
            const error = obj(obj(event.payload).error);
            const reason = str(error.message) || assistantTextFromCompleted(event) || 'ZCode turn failed';
            if (external) this.#settleExternalCompact(sessionId, external, { state: 'failed', message: reason });
            this.#rejectPrompt(sessionId, new JsonRpcError(-32603, reason));
        }
    }

    #publishMode(sessionId: string, session: AcpSession, mode: NonNullable<ReturnType<typeof planMode>>): void {
        session.modeRevision++;
        session.modeSeq = session.lastSeq;
        if (session.currentMode === mode.currentModeId) return;
        session.currentMode = mode.currentModeId;
        this.#notifyUpdate(sessionId, { sessionUpdate: 'current_mode_update', ...mode });
    }

    async #readPlanExit(sessionId: string, session: AcpSession, resultSeq: number): Promise<void> {
        const server = this.#appServer;
        if (!server) return;
        const revision = ++session.modeRevision;
        try {
            const snapshot = obj(await server.request('session/read', { sessionId: session.zcodeId, contentProfile: 'index', messageLimit: 1 }));
            const last = obj(snapshot.runtime).eventSeq;
            if (last !== undefined && (typeof last !== 'number' || last < resultSeq)) return;
            const mode = await snapshotPlanMode(server, session.zcodeId, snapshot, session.modeSeq);
            if (mode && this.#sessions.get(sessionId) === session && session.modeRevision === revision) this.#publishMode(sessionId, session, mode);
        } catch {
            // A failed read is inconclusive. Keep the last confirmed mode until resume.
        }
    }

    /** 向 ACP 输出正文；主回合与后台通知续轮之间补一个段落分隔。 */
    #emitText(sessionId: string, pending: PendingPrompt, delta: string): void {
        if (delta === '') return;
        let text = delta;
        if (!pending.turnTextStarted) {
            if (pending.turnIndex > 1 && pending.emittedText) text = `\n\n${text}`;
            pending.turnTextStarted = true;
        }
        pending.emittedText = true;
        this.#notifyUpdate(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
        });
    }

    #clearSettleTimer(pending: PendingPrompt): void {
        if (pending.settleTimer === undefined) return;
        clearTimeout(pending.settleTimer);
        pending.settleTimer = undefined;
    }

    /**
     * `turn.completed` 之后确认是否还有后台任务在跑。
     *
     * 有后台任务（或已有续轮开始）就保持 ACP prompt 打开；没有则等一个短静默窗后
     * 兑现 end_turn。检查期间又收到事件（标题/状态更新、续轮等）时不能丢掉收尾
     * 路径：按最新活动重新确认，静默窗被事件打断时也重排一次检查。
     */
    #scheduleBackgroundCheck(sessionId: string, pending: PendingPrompt): void {
        this.#clearSettleTimer(pending);
        const server = this.#appServer;
        const session = this.#sessions.get(sessionId);
        if (server === null || session === undefined) return;
        const checkId = (pending.backgroundCheckId ?? 0) + 1;
        pending.backgroundCheckId = checkId;
        void this.#checkCompletedPrompt(sessionId, pending, server, session.zcodeId, checkId);
    }

    async #checkCompletedPrompt(sessionId: string, pending: PendingPrompt, server: ZcodeAppServer, zcodeId: string, checkId: number): Promise<void> {
        const current = (): boolean => this.#isCurrentPrompt(sessionId, pending) && pending.backgroundCheckId === checkId;
        while (current() && !pending.turnRunning) {
            const activity = pending.activity;
            const busy = await this.#hasBackgroundWork(server, zcodeId);
            if (!current() || pending.turnRunning) return;
            if (pending.activity !== activity) continue;
            if (busy) {
                // 后台任务仍在跑：保持 prompt 打开，等它们的工具事件与续轮（心跳定时器持续保活 Alma 看门狗）。
                pending.awaitingBackground = true;
                pending.backgroundSince ??= Date.now();
                return;
            }
            const settleActivity = pending.activity;
            pending.settleTimer = setTimeout(() => {
                pending.settleTimer = undefined;
                if (!current() || pending.turnRunning) return;
                if (pending.activity !== settleActivity) {
                    if (pending.awaitingBackground) this.#scheduleBackgroundCheck(sessionId, pending);
                    return;
                }
                pending.awaitingBackground = false;
                this.#finishPrompt(sessionId, pending);
            }, this.#options.backgroundSettleMs ?? 200);
            pending.settleTimer.unref?.();
            return;
        }
    }

    #isCurrentPrompt(sessionId: string, pending: PendingPrompt): boolean {
        return this.#pendingPrompts.get(sessionId) === pending && !pending.cancelling;
    }

    /** 无后台续轮时兑现回合结束：在流关闭前发一次真实 usage_update（Alma 据此锚定上下文用量），再结束 prompt。 */
    #finishPrompt(sessionId: string, pending: PendingPrompt): void {
        if (pending.lastUsage) {
            const session = this.#sessions.get(sessionId);
            this.#notifyUpdate(sessionId, toUsageUpdate(pending.lastUsage, contextWindowOfSettings(session?.settings)));
        }
        this.#resolvePrompt(sessionId, { stopReason: 'end_turn', ...(pending.lastUsage ? { usage: toAcpUsage(pending.lastUsage) } : {}) });
    }

    /**
     * 处理 `session.updated`：
     * - ACP prompt（`/compact` 或普通回合内自动压缩）：发配对的 Compacting.../Compacting completed.，Alma 拦截并驱动 byAgent 动画，不进正文。
     * - 外部扩展压缩 `_alma/zcode/compact`（无 pending prompt）：由 Node 的 HTTP 手动压缩接口统一发广播，这里只发无正文心跳保活看门狗，
     *   避免压缩尚未真正完成时就用一条过早的 `Compacting completed.` 关掉动画或失败原因丢失。
     */
    #onSessionUpdated(sessionId: string, _session: AcpSession, payload: Record<string, unknown>, pending: PendingPrompt | undefined): void {
        const signal = compactTimelineSignal(payload);
        if (signal) {
            const active = pending ?? this.#pendingPrompts.get(sessionId);
            const external = this.#externalCompact.get(sessionId);
            if (signal.kind === 'started') {
                this.#autoCompacting.add(sessionId);
                const preTokens = typeof payload.preCompactTokenCount === 'number' ? payload.preCompactTokenCount : undefined;
                if (active) {
                    if (preTokens !== undefined && active.compactPreTokens === undefined) active.compactPreTokens = preTokens;
                    if (!active.compactActive) {
                        active.compactActive = true;
                        this.#notifyUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacting...' } });
                    }
                }
                if (external && external.preTokens === undefined && preTokens !== undefined) external.preTokens = preTokens;
            } else {
                // 压缩过程中的重试/进度信号也发一次无正文心跳，保证 Alma 的空闲看门狗持续续期。
                if (signal.kind === 'progress') this.#notifyUpdate(sessionId, toHeartbeatUpdate());
                const isTerminal = signal.kind === 'completed' || signal.kind === 'skipped' || signal.kind === 'failed';
                if (isTerminal) this.#autoCompacting.delete(sessionId);
                if (signal.kind === 'completed' && signal.postTokens !== undefined) {
                    if (active) active.compactPostTokens = signal.postTokens;
                    if (external) external.postTokens = signal.postTokens;
                }
                if (signal.kind === 'skipped' && active) active.compactSkipped = true;
                if (active?.compactRun && (signal.kind === 'completed' || signal.kind === 'skipped')) {
                    // `/compact` 的 turn.completed 还会带同一条 status，统一在 turn.completed 里收尾并补 usage。
                } else if (active?.compactActive) {
                    // skipped 也必须关闭配对过的 Compacting...（Alma 的 byAgent 动画），否则压缩图标一直转。
                    const text = signal.kind === 'skipped' ? 'Compacting completed.' : compactSignalToStatusText(signal);
                    if (text !== null) {
                        active.compactActive = false;
                        this.#notifyUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
                    }
                }
                if (external && isTerminal) {
                    this.#settleExternalCompact(
                        sessionId,
                        external,
                        signal.kind === 'completed'
                            ? {
                                  state: 'compacted',
                                  message: 'Compacted',
                                  ...(signal.postTokens !== undefined ? { postTokens: signal.postTokens } : {}),
                              }
                            : signal.kind === 'skipped'
                              ? { state: 'skipped', message: signal.reason ?? 'skipped' }
                              : { state: 'failed', message: signal.reason }
                    );
                }
            }
            return;
        }
        if (pending || this.#autoCompacting.has(sessionId) || this.#externalCompact.has(sessionId)) {
            this.#notifyUpdate(sessionId, toHeartbeatUpdate());
        }
    }

    /** ZCode 会话快照里是否有未结束的后台任务；老协议/查询失败按无处理。 */
    async #hasBackgroundWork(server: ZcodeAppServer, zcodeId: string): Promise<boolean> {
        let timer: NodeJS.Timeout | undefined;
        try {
            const result = await Promise.race([
                server.request<Record<string, unknown>>('session/read', { sessionId: zcodeId, contentProfile: 'index', messageLimit: 1 }),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error('session/read timed out')), this.#options.backgroundCheckTimeoutMs ?? 2_000);
                    timer.unref?.();
                }),
            ]);
            const projection = obj(obj(result).projection);
            const jobs = Array.isArray(projection.backgroundJobs) ? projection.backgroundJobs : [];
            return jobs.some(job => {
                const status = str(obj(job).status);
                // 运行中/等待中的后台任务；完成、失败、取消等终态不再占住 prompt。
                return status === '' || !['completed', 'failed', 'timed_out', 'cancelled', 'spawn_error', 'lost'].includes(status);
            });
        } catch {
            return false;
        } finally {
            clearTimeout(timer);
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
        if (pending.heartbeatTimer !== undefined) clearTimeout(pending.heartbeatTimer);
        pending.heartbeatTimer = undefined;
        pending.cancelSettleTimer = undefined;
        this.#clearSettleTimer(pending);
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
        const external = this.#externalCompact.get(sessionId);
        if (external) {
            this.#settleExternalCompact(sessionId, external, { state: 'failed', message: error.message });
        }
        if (pending === undefined) return;
        clearTimeout(pending.timer);
        clearTimeout(pending.cancelSettleTimer);
        if (pending.heartbeatTimer !== undefined) clearTimeout(pending.heartbeatTimer);
        pending.heartbeatTimer = undefined;
        pending.cancelSettleTimer = undefined;
        this.#clearSettleTimer(pending);
        this.#pendingPrompts.delete(sessionId);
        if (pending.compactActive) {
            pending.compactActive = false;
            this.#notifyUpdate(sessionId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `Compacting failed: ${error.message}` },
            });
        }
        pending.reject(error);
    }
}
