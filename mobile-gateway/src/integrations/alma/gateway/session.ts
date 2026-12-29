/**
 * Alma 会话网关：把 Alma 线程/消息/模型映射成 `mobile.v1` 的 `SessionGateway`。
 *
 * 负责：
 * - 列表/工作区/授权摘要/详情/创建；
 * - prompt（空闲直接发、运行中入队或 steer）、interrupt（run_token 校验）、队列编辑；
 * - 模型目录/切换、审批策略（`never` 映射为适配器侧自动批准）；
 * - 历史与 follow（由 `AlmaRuntime` 的物化日志提供）；
 * - SQLite 投递记录与 optimisticId 精确对账。
 *
 * 不实现的能力（计划模式、供应商目录、目标、团队、子智能体、附件等）
 * 在宿主层通过 `unavailableCapabilities` 摘除能力位，方法本身返回明确错误。
 *
 * @module dsh-remote/integrations/alma/session
 */
import { randomUUID } from 'node:crypto';
import {
    fail,
    type AuthenticatedDeviceContext,
    type ApprovalPolicy,
    type ModelCatalog,
    type ModelSelection,
    type PermissionCatalog,
    type PlanModeState,
    type ProviderDetailResult,
    type ProvidersResult,
    type QueueUpdateCommand,
    type SelectModelCommand,
    type SessionAddress,
    type SessionSettings,
    type SessionSummary,
    type SetApprovalPolicyCommand,
    type SetPermissionPresetCommand,
    type SetPlanModeCommand,
    type UsageOverviewResult,
    type Workspace,
} from '../../../../protocol/src/index.ts';
import type { HistoryOptions, RawFollowFrame, RawPage, RawRecord, SessionGateway, SessionDetailProjection } from '../../../sessions/ports.ts';
import { currentRequestScope, type LogRequestScope } from '../../../diagnostics/request-scope.ts';
import { AlmaHttpError } from '../client/http.ts';
import type { AlmaModel, AlmaThread } from '../client/types.ts';
import { mobileTitle } from '../mapping/title.ts';
import { throwAlmaError } from '../mapping/errors.ts';
import {
    formatModelSelection,
    sessionEffort,
    toModelCatalog,
    toPermissionCatalog,
    toSessionSettings,
    toSessionSummary,
    toTaskItems,
    toWireStats,
    unassignedWorkspace,
    UNASSIGNED_WORKSPACE_ID,
    workspaceIdOf,
} from '../mapping/session.ts';
import type { AlmaApprovalGateway } from './approvals.ts';
import type { AlmaAttachmentGateway } from './attachments.ts';
import type { AlmaQuestionGateway } from './questions.ts';
import { AlmaQueue, type AlmaQueueItem, type Delivery } from './queue.ts';
import type { AlmaRuntime } from './runtime.ts';

/** 构造会话网关的选项。 */
export interface AlmaSessionGatewayOptions {
    /** 共享运行时。 */
    runtime: AlmaRuntime;
    /** 审批网关（待决计数与自动批准）。 */
    approvals: AlmaApprovalGateway;
    /** 提问网关（待决计数）。 */
    questions: AlmaQuestionGateway;
    /** 图片附件网关（上传回执兑换与文件读取）。 */
    attachments?: AlmaAttachmentGateway;
    deliveryPath?: string;
    ackTimeoutMs?: number;
    /** 诊断日志。 */
    log?: (message: string) => void;
}

interface SendTrace {
    id: string;
    started: number;
    context: LogRequestScope;
    firstText?: boolean;
    firstReasoning?: boolean;
}

interface AgentReadback {
    id: string;
    model: string;
    permissionPreset?: string;
    options?: string[];
    reasoningEffort?: string;
}

/** Public identifiers from Alma's configured DSH profile. */
interface NativeAgent {
    providerId: string;
    name?: string;
    model: string;
    dsh?: boolean;
    permissionPreset?: string;
    options?: string[];
}

type AgentCatalog = { version: number; agents: NativeAgent[]; defaults?: NativeAgent | null };
type AgentList = { version: number; agents: NativeAgent[] };

/** Existing conversations without an explicit context keep their original model path. */
function managed(thread: AlmaThread): boolean {
    return thread.metadata.agentContextMode === 'native' || thread.metadata.agentContextMode === 'alma';
}

function untitled(thread: AlmaThread): boolean {
    return (
        (thread.title === 'New Chat' || thread.title === '新会话' || thread.title === '新对话') &&
        !thread.metadata.titleByUser &&
        thread.metadata.autoTitle == null
    );
}

/** Parse the JSON-encoded extra userMessage parts stored with a queue item. */
function queueExtraParts(value: unknown): Record<string, unknown>[] {
    if (typeof value !== 'string' || value === '' || value === '[]') return [];
    try {
        const parsed: unknown = JSON.parse(value);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((part): part is Record<string, unknown> => typeof part === 'object' && part !== null && !Array.isArray(part));
    } catch {
        return [];
    }
}

export class AlmaSessionGateway implements SessionGateway {
    /** 共享运行时。 */
    readonly #runtime: AlmaRuntime;
    /** 审批网关。 */
    readonly #approvals: AlmaApprovalGateway;
    /** 提问网关。 */
    readonly #questions: AlmaQuestionGateway;
    /** 图片附件网关；宿主未启用附件时省略。 */
    readonly #attachments: AlmaAttachmentGateway | undefined;
    /** 待发队列。 */
    readonly #queue: AlmaQueue;
    readonly #ackTimeout: number;
    readonly #stops = new Map<string, (stopped: boolean) => void>();
    readonly #waiting = new Map<string, () => void>();
    readonly #unlisten: (() => void)[] = [];
    #authorize?: (ctx: AuthenticatedDeviceContext, workspaceId: string) => void;
    /** 诊断日志。 */
    readonly #log: (message: string) => void;
    /** 每个线程当前运行令牌。 */
    readonly #runTokens = new Map<string, string>();
    readonly #traces = new Map<string, SendTrace>();
    // Preview only. The server needs its exact New Chat sentinel until auto-naming completes.
    readonly #previews = new Map<string, string>();
    #displayTitle(thread: AlmaThread): string {
        if (untitled(thread)) return this.#previews.get(thread.id) ?? '新会话';
        this.#previews.delete(thread.id);
        return thread.title;
    }

    // Before 0.28.5 Alma treated a Chinese placeholder as a real title. Only
    // ask Alma to name it after the first mobile message is actually saved.
    async #nameOldDraft(thread: AlmaThread, item: AlmaQueueItem): Promise<void> {
        const current = await this.#runtime.http.getThread(thread.id);
        if (
            this.#closed ||
            current.workspaceId !== thread.workspaceId ||
            !untitled(current) ||
            (current.title !== '新会话' && current.title !== '新对话')
        )
            return;
        if (current.messagesOffset || current.messages.find(m => m.role === 'user')?.metadata.optimisticId !== item.itemId) return;
        this.#rememberPreview(thread.id, item.text);
        await this.#runtime.http.request('POST', '/api/threads/' + encodeURIComponent(thread.id) + '/regenerate-title', {});
    }

    #rememberPreview(id: string, text: string): void {
        if (this.#previews.size >= this.#runtime.config.maxCachedThreads) this.#previews.delete(this.#previews.keys().next().value!);
        this.#previews.set(id, mobileTitle(text));
    }
    #diagnose?: (phase: string, context: LogRequestScope, ms: number) => void;

    /** Attach the host's redacted diagnostic sink after core assembly. */
    bindDiagnostics(report: (phase: string, context: LogRequestScope, ms: number) => void): void {
        this.#diagnose = report;
    }

    /** Keep diagnostics independent of message delivery and never include message content. */
    #report(phase: string, trace: SendTrace): void {
        this.#diagnose?.(phase, trace.context, Math.max(0, this.#runtime.now() - trace.started));
    }
    /** 每个线程当前轮次开始时间。 */
    readonly #turnStartedAt = new Map<string, number>();
    /** 正在 flush 队列的线程集合。 */
    readonly #flushing = new Set<string>();
    /** 取消轮次监听的函数。 */
    readonly #offTurn: () => void;
    /** 是否已关闭。 */
    #closed = false;

    /**
     * 创建会话网关。
     *
     * @param options - 运行时、审批/提问网关、journal 与日志。
     */
    constructor(options: AlmaSessionGatewayOptions) {
        this.#runtime = options.runtime;
        this.#approvals = options.approvals;
        this.#questions = options.questions;
        this.#attachments = options.attachments;
        this.#log = options.log ?? (() => {});
        this.#queue = new AlmaQueue(options.deliveryPath ?? ':memory:');
        this.#ackTimeout = options.ackTimeoutMs ?? 15_000;
        this.#unlisten.push(
            this.#runtime.onOutput((sessionId, kind) => {
                const trace = this.#traces.get(sessionId);
                if (!trace) return;
                if (kind === 'text-delta' && !trace.firstText) {
                    trace.firstText = true;
                    this.#report('first_text', trace);
                }
                if (kind === 'reasoning-delta' && !trace.firstReasoning && !trace.firstText) {
                    trace.firstReasoning = true;
                    this.#report('first_reasoning', trace);
                }
            }),
            this.#runtime.onMessage((sessionId, id) => {
                const item = this.#queue.get(sessionId, id);
                if (item?.state === 'outcome_unknown') {
                    this.#queue.transition(item, 'confirmed');
                    this.#waiting.get(id)?.();
                }
            }),
            this.#runtime.onReconnect(() => {
                for (const trace of this.#traces.values()) this.#report('disconnected', trace);
                this.#traces.clear();
                this.#runTokens.clear();
                this.#turnStartedAt.clear();
                for (const finish of this.#stops.values()) {
                    finish(false);
                }
                if (this.#authorize) {
                    void this.restoreQueued().catch(() => this.#log('queue recovery unavailable'));
                }
            })
        );
        this.#offTurn = this.#runtime.onTurn((threadId, state) => this.#onTurn(threadId, state));
    }

    /**
     * 关闭网关：取消轮次监听并停止队列 flush。
     */
    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#offTurn();
        for (const off of this.#unlisten) off();
        for (const finish of this.#waiting.values()) finish();
        for (const finish of this.#stops.values()) {
            finish(false);
        }
        this.#queue.close();
    }

    /**
     * 会话列表。
     *
     * @returns 当前线程摘要（含待决审批/提问计数）。
     */
    async list(): Promise<SessionSummary[]> {
        let threads: AlmaThread[];
        try {
            threads = await this.#runtime.http.listThreads();
        } catch (error) {
            throwAlmaError(error);
        }
        const approvals = this.#approvals.counts();
        const questions = this.#questions.counts();
        return threads.map(thread => {
            const pendingApprovals = approvals.get(thread.id) ?? 0;
            const waiting = pendingApprovals > 0 || (questions.get(thread.id) ?? 0) > 0;
            return toSessionSummary({ ...thread, title: this.#displayTitle(thread) }, pendingApprovals, waiting);
        });
    }

    /**
     * 授权摘要：只读线程元数据，不读取消息。
     *
     * @param sessionId - 线程 id。
     * @param signal - 取消信号。
     * @returns 会话归属；不存在返回 null。
     */
    async authorizationSummary(
        sessionId: string,
        signal?: AbortSignal
    ): Promise<{ session_id: string; workspace_id: string; is_subagent: boolean; address: SessionAddress } | null> {
        const thread = await this.#runtime.threadRow(sessionId, signal);
        if (thread === null) return null;
        return {
            session_id: thread.id,
            workspace_id: workspaceIdOf(thread),
            is_subagent: false,
            address: { kind: 'session', session_id: thread.id },
        };
    }

    /**
     * 工作区列表（含无项目线程的合成工作区，仅在需要时出现）。
     *
     * @returns 线上工作区列表。
     */
    async workspaces(): Promise<Workspace[]> {
        let workspaces;
        let threads: AlmaThread[];
        try {
            [workspaces, threads] = await Promise.all([this.#runtime.http.listWorkspaces(), this.#runtime.http.listThreads()]);
        } catch (error) {
            throwAlmaError(error);
        }
        const result: Workspace[] = workspaces.map(workspace => ({
            workspace_id: workspace.id,
            title: workspace.name,
            path: workspace.path,
        }));
        if (threads.some(thread => thread.workspaceId === null)) result.push(unassignedWorkspace());
        return result;
    }

    /** Read only public catalog metadata, independently of the enabled-model list. */
    #agentCatalog(signal?: AbortSignal): Promise<AgentCatalog> {
        return this.#runtime.http.request('GET', '/api/agent-catalog?defaults=1', undefined, signal);
    }

    /** Same catalog without waiting for Alma's desktop DSH defaults probe. */
    #agentList(signal?: AbortSignal): Promise<AgentList> {
        return this.#runtime.http.request('GET', '/api/agent-catalog', undefined, signal);
    }

    /** Use the same configured Agent for the picker and the eventual thread. */
    #nativeAgent(models: AlmaModel[], result: AgentCatalog): NativeAgent | null | undefined {
        if (result.version !== 1 || !Array.isArray(result.agents)) return fail('UNAVAILABLE');
        const defaults = result.defaults;
        const dsh = result.agents.some(a => a.dsh);
        const agent = result.agents.find(
            a =>
                (!dsh || (a.dsh && a.providerId === defaults?.providerId && a.model === defaults.model)) &&
                models.some(m => m.providerType === 'acp' && m.providerId === a.providerId && m.id === a.model)
        );
        if (dsh) return agent && defaults ? { ...defaults, dsh: true } : null;
        if (!agent && result.agents.length) return fail('MODEL_UNAVAILABLE');
        return agent;
    }

    /** Draft choices only. The actual thread's Agent remains authoritative for permission and effort. */
    async newSessionDefaults(signal: AbortSignal) {
        const models = await this.#runtime.http.listModels(signal);
        if (!models.some(row => row.providerType === 'acp')) return;
        // 默认预选依赖 Alma 探测 DSH profile，冷启动可能拖到 hello 超时；
        // 目录本身不依赖探测：并行读取，预选失败或超时也仍下发 Agent 目录。
        const [list, withDefaults] = await Promise.all([this.#agentList(signal), this.#agentCatalog(signal).catch(() => undefined)]);
        if (list.version !== 1 || !Array.isArray(list.agents)) return fail('UNAVAILABLE');
        const agents: AgentCatalog =
            withDefaults && withDefaults.version === 1 && Array.isArray(withDefaults.agents)
                ? withDefaults
                : { version: list.version, agents: list.agents, defaults: null };
        const available = agents.agents.filter(item =>
            models.some(row => row.providerType === 'acp' && row.providerId === item.providerId && row.id === item.model)
        );
        if (available.length === 0) return;
        const catalog = { version: 1, agents: available, defaults: agents.defaults ?? null };
        let agent: NativeAgent | null | undefined;
        try {
            agent = this.#nativeAgent(models, agents);
        } catch {
            agent = undefined;
        }
        if (agent?.dsh === true) {
            const permissions = toPermissionCatalog(agent.options);
            if (agent.permissionPreset && permissions.options.some(option => option.value === agent.permissionPreset)) {
                const modelCatalog = toModelCatalog(models.filter(row => row.providerType === 'acp' && row.providerId === agent.providerId));
                return {
                    models: { ...modelCatalog, default: { provider: agent.providerId, model: agent.model } },
                    permission_preset: agent.permissionPreset,
                    permissions,
                    catalog,
                };
            }
        }
        // 桌面默认预选暂时不可用时仍下发 Agent 目录，手机可按真实会话回读设置。
        return { catalog };
    }

    /** Resolve a complete selection before creating a thread. A desktop may not have a default. */
    async #defaultModel(native: boolean): Promise<{ model: string; agentContextMode?: 'native' }> {
        const models = await this.#runtime.http.listModels();
        if (native && models.some(row => row.providerType === 'acp')) {
            try {
                const agent = this.#nativeAgent(models, await this.#agentCatalog());
                if (agent === null) return fail('MODEL_UNAVAILABLE');
                if (agent) return { model: agent.providerId + ':' + agent.model, agentContextMode: 'native' };
            } catch (error) {
                if (!(error instanceof AlmaHttpError && error.status === 404)) throw error;
            }
        }
        const first = models.find(m => m.providerType !== 'acp' && m.providerId && m.id);
        if (!first) return fail('MODEL_UNAVAILABLE');
        return { model: first.providerId + ':' + first.id };
    }

    /** Only accept a write after Alma confirms the requested session, model and preset. */
    async #configure(
        thread: AlmaThread,
        change: { model?: string; reasoningEffort?: string | null; permissionPreset?: string },
        signal?: AbortSignal
    ): Promise<AgentReadback> {
        if (!managed(thread)) return fail('PERMISSION_UNAVAILABLE');
        // Agent 冷启动（尤其 ZCode ACP）可能明显超过普通本机请求的 15s 预算；
        // 手机对新建/设置类 RPC 的总预算是 30s，这里留出足够时间。
        const readback = await this.#runtime.http.request<AgentReadback>(
            'PUT',
            '/api/threads/' + encodeURIComponent(thread.id) + '/agent-settings',
            change,
            signal,
            { timeoutMs: 25_000 }
        );
        if (readback.id !== thread.id || readback.model !== (change.model ?? thread.model)) return fail('MODEL_UNAVAILABLE');
        if (change.permissionPreset && change.permissionPreset !== readback.permissionPreset) return fail('PERMISSION_UNAVAILABLE');
        return readback;
    }

    /** Resolve the phone's explicit Agent choice; absent fields keep the host default. */
    async #requestedModel(request: {
        agent_provider_id?: string;
        agent_model?: string;
        ordinary?: boolean;
    }): Promise<{ model: string; agentContextMode?: 'native' }> {
        if (request.ordinary === true) {
            const models = await this.#runtime.http.listModels();
            const first = models.find(m => m.providerType !== 'acp' && m.providerId && m.id);
            if (!first) return fail('MODEL_UNAVAILABLE');
            return { model: first.providerId + ':' + first.id };
        }
        if (request.agent_provider_id !== undefined && request.agent_model !== undefined) {
            const models = await this.#runtime.http.listModels();
            const exists = models.some(m => m.providerType === 'acp' && m.providerId === request.agent_provider_id && m.id === request.agent_model);
            if (!exists) return fail('MODEL_UNAVAILABLE');
            const catalog = await this.#agentList();
            if (
                catalog.version !== 1 ||
                !Array.isArray(catalog.agents) ||
                !catalog.agents.some(a => a.providerId === request.agent_provider_id && a.model === request.agent_model)
            ) {
                return fail('MODEL_UNAVAILABLE');
            }
            return { model: request.agent_provider_id + ':' + request.agent_model, agentContextMode: 'native' };
        }
        return this.#defaultModel(true);
    }

    /**
     * 新建或复用线程。
     *
     * @param request - `workspace_id`、可选的 `session_id`（存在则复用）与 Agent 选择。
     * @returns 线程 id。
     */
    async create(request: { workspace_id: string; session_id?: string; agent_provider_id?: string; agent_model?: string; ordinary?: boolean }): Promise<{
        session_id: string;
        initial_permissions?: { model: string; permission_preset: string; permissions: PermissionCatalog };
    }> {
        try {
            const selection = await this.#requestedModel(request);
            if (request.session_id !== undefined && request.session_id !== '') {
                const existing = await this.#runtime.threadRow(request.session_id);
                // 只复用空白会话（还没有消息、未在生成），且 Agent/模型必须与本次选择一致。
                if (existing !== null && existing.blank === true && workspaceIdOf(existing) === request.workspace_id && existing.model === selection.model) {
                    return { session_id: existing.id };
                }
            }
            const created = await this.#runtime.http.createThread({
                ...selection,
                title: 'New Chat',
                ...(request.workspace_id === UNASSIGNED_WORKSPACE_ID ? { noProject: true } : { workspaceId: request.workspace_id }),
            });
            if (workspaceIdOf(created) !== request.workspace_id) return fail('WORKSPACE_NOT_FOUND');
            if (created.model !== selection.model) return fail('MODEL_UNAVAILABLE');
            if (selection.agentContextMode) {
                const initial = await this.#configure(created, { model: selection.model });
                const permissions = toPermissionCatalog(initial.options);
                if (initial.permissionPreset && permissions.options.some(option => option.value === initial.permissionPreset)) {
                    // Preserve the phone's fresh-create readback without reusing it as a desktop default.
                    return {
                        session_id: created.id,
                        initial_permissions: { model: initial.model, permission_preset: initial.permissionPreset, permissions },
                    };
                }
            }
            return { session_id: created.id };
        } catch (error) {
            throwAlmaError(error);
        }
    }

    /**
     * 会话详情。
     *
     * @param sessionId - 线程 id。
     * @returns 详情投影（标题、运行态、队列、统计、任务清单等）。
     */
    async detail(sessionId: string): Promise<SessionDetailProjection> {
        const thread = await this.#runtime.threadRow(sessionId);
        if (thread === null) return fail('SESSION_NOT_FOUND');
        const pendingApprovals = this.#approvals.counts().get(sessionId) ?? 0;
        const pendingQuestions = this.#questions.counts().get(sessionId) ?? 0;
        const waiting = pendingApprovals > 0 || pendingQuestions > 0;
        const runToken = thread.isGenerating ? this.#ensureRunToken(sessionId) : this.#clearRun(sessionId);
        const queue = this.#queue.list(sessionId);
        let stats: SessionDetailProjection['stats'];
        if (thread.model !== null) {
            try {
                const usage = await this.#runtime.http.getContextUsage(sessionId, thread.model);
                stats = toWireStats(usage);
            } catch {
                stats = undefined;
            }
        }
        let todos: SessionDetailProjection['todos'];
        try {
            const list = await this.#runtime.http.getTodos(sessionId);
            if (list.length > 0) todos = toTaskItems(list);
        } catch {
            todos = undefined;
        }
        const runState: SessionDetailProjection['run_state'] = waiting ? 'waiting_approval' : thread.isGenerating ? 'running' : 'idle';
        return {
            title: this.#displayTitle(thread),
            updated_at: thread.updatedAt,
            run_state: runState,
            run_token: runToken,
            ...(this.#turnStartedAt.has(sessionId) ? { turn_started_at: this.#turnStartedAt.get(sessionId)! } : {}),
            ...(pendingApprovals > 0 ? { pending_approvals: pendingApprovals } : {}),
            ...(queue.length > 0 ? { queue } : {}),
            ...(stats === undefined ? {} : { stats }),
            ...(todos === undefined ? {} : { todos }),
        };
    }

    /**
     * 发送 prompt。
     *
     * 空闲线程直接通过 `/ws/threads` 发送 `generate_response`；运行中线程按 mode
     * 入适配器队列或发送 `steer_generation`。图片附件先兑换成会话作用域的
     * Alma file part，再随消息一起发送。
     *
     * @param request - prompt 请求。
     * @returns 已受理。
     */
    async prompt(
        request: {
            session_id: string;
            request_id: string;
            text: string;
            mode: 'queue' | 'steer';
            attachments?: readonly { receipt_id: string; name?: string }[];
        },
        context?: AuthenticatedDeviceContext
    ): Promise<{ accepted: true; delivery: Delivery }> {
        const id = request.request_id || randomUUID();
        const sid = request.session_id;
        if (!request.text.trim() && !request.attachments?.length) return fail('INVALID_REQUEST');
        let thread = await this.#runtime.threadRow(sid);
        if (!thread) return fail('SESSION_NOT_FOUND');
        if (context) this.#authorize?.(context, workspaceIdOf(thread));
        const existing = this.#queue.get(sid, id);
        if (existing) {
            const delivery = await this.promptDelivery(id, sid);
            if (!delivery || delivery === 'outcome_unknown') throw new Error('OUTCOME_UNKNOWN');
            return { accepted: true, delivery };
        }
        // Older gateways created model-less threads. Repair only on a new explicit send.
        if (!thread.model) {
            if (managed(thread)) return fail('MODEL_UNAVAILABLE');
            try {
                const selection = await this.#defaultModel(false);
                thread = await this.#runtime.http.updateThread(sid, selection);
                if (thread.model !== selection.model) return fail('MODEL_UNAVAILABLE');
            } catch (error) {
                throwAlmaError(error, 'SESSION_NOT_FOUND');
            }
        }
        const shouldQueue = request.mode === 'queue' && (thread.isGenerating || this.#queue.pending(sid).length > 0 || this.#runTokens.has(sid));
        if (!shouldQueue && !this.#runtime.connected) return fail('UNAVAILABLE');
        // Redeem receipts only after the request is accepted as a new one, so a
        // repeated command_id never consumes its images twice.
        const imageParts: Record<string, unknown>[] = [];
        if (request.attachments?.length) {
            if (this.#attachments === undefined) return fail('UNSUPPORTED_OPERATION');
            if (
                request.attachments.some(
                    attachment => !attachment || typeof attachment.receipt_id !== 'string' || !this.#attachments!.hasReceipt(sid, attachment.receipt_id)
                )
            ) {
                return fail('INVALID_REQUEST');
            }
            for (const attachment of request.attachments) {
                const image = this.#attachments.redeem(sid, attachment.receipt_id);
                if (image === undefined) return fail('INVALID_REQUEST');
                imageParts.push({
                    type: 'file',
                    filename: image.name ?? image.filename,
                    mediaType: image.mediaType,
                    url: image.url,
                    attachmentId: image.attachmentId,
                    bytes: image.bytes,
                    width: image.width,
                    height: image.height,
                });
            }
        }
        // Start materializing before dispatch. A quick generation_error may precede the first follow.
        if (!shouldQueue) await this.#runtime.logFor(sid);
        this.#queue.add(sid, id, request.text, 'queued', request.mode, context, JSON.stringify(imageParts));
        if (shouldQueue) return { accepted: true, delivery: 'queued' };
        await this.#deliver(thread, this.#queue.get(sid, id)!, thread.isGenerating);
        return { accepted: true, delivery: 'confirmed' };
    }

    /** The application supplies current device and workspace authority, also used after restarts. */
    bindPromptAuthority(authorize: (ctx: AuthenticatedDeviceContext, workspaceId: string) => void): void {
        this.#authorize = authorize;
    }

    /** Register the waiter before send so even a synchronous echo cannot get lost. */
    async #deliver(thread: AlmaThread, item: AlmaQueueItem, steer: boolean): Promise<void> {
        if (this.#closed || !this.#runtime.connected) return fail('UNAVAILABLE');
        if (item.device && !this.#authorize) return fail('UNAVAILABLE');
        if (this.#authorize) {
            const ctx = { device_id: item.device, revision: item.revision, signal: new AbortController().signal };
            try {
                this.#authorize(ctx, workspaceIdOf(thread));
            } catch (error) {
                this.#queue.transition(item, 'removed');
                throw error;
            }
        }
        if (!thread.model) return fail('MODEL_UNAVAILABLE');
        const id = item.itemId;
        const started = this.#runtime.now();
        const scope = currentRequestScope();
        const context: LogRequestScope = {
            ...(scope?.device_id === item.device ? scope : {}),
            session_id: thread.id,
            ...(item.device ? { device_id: item.device } : {}),
        };
        context.trace_id ??= id.replace(/^mobile:/u, '').slice(0, 64);
        const trace = { id, started, context };
        this.#traces.set(thread.id, trace);
        this.#report('submit', trace);
        this.#queue.transition(item, 'outcome_unknown', item.text, steer ? 'steer' : 'queue');
        let finish!: () => void;
        const ack = new Promise<void>(resolve => {
            finish = resolve;
        });
        this.#waiting.set(id, finish);
        const timer = setTimeout(finish, this.#ackTimeout);
        try {
            const extraParts = queueExtraParts(item.parts);
            if (!this.#sendPromptFrame(steer ? 'steer_generation' : 'generate_response', thread, id, item.text, extraParts)) {
                throw new Error('OUTCOME_UNKNOWN');
            }
            this.#ensureRunToken(thread.id);
            await ack;
            if (this.#closed || (await this.promptDelivery(id, thread.id)) !== 'confirmed') {
                throw new Error('OUTCOME_UNKNOWN');
            }
            if (untitled(thread) && !this.#previews.has(thread.id)) {
                if (thread.title === 'New Chat') this.#rememberPreview(thread.id, item.text);
                else void this.#nameOldDraft(thread, item).catch(() => this.#log('legacy draft title unavailable'));
            }
            this.#report('echo', trace);
        } catch (error) {
            this.#report('unconfirmed', trace);
            if (this.#traces.get(thread.id)?.id === id) this.#traces.delete(thread.id);
            throw error;
        } finally {
            clearTimeout(timer);
            this.#waiting.delete(id);
        }
    }

    /**
     * 中断当前轮次。
     *
     * @param request - 含 run_token 的中断请求。
     * @returns 已受理。
     */
    async interrupt(request: { session_id: string; run_token: string }): Promise<{ accepted: true }> {
        const token = this.#runTokens.get(request.session_id);
        if (token === undefined || token !== request.run_token) return fail('STALE_RUN');
        if (this.#stops.has(token)) return fail('STALE_RUN');
        let finish!: (stopped: boolean) => void;
        const ack = new Promise<boolean>(resolve => {
            finish = resolve;
        });
        this.#stops.set(token, finish);
        const timer = setTimeout(() => finish(false), this.#ackTimeout);
        try {
            const sent = this.#runtime.sendThreadFrame({
                type: 'stop_generation',
                data: { threadId: request.session_id },
            });
            if (!sent) return fail('UNAVAILABLE');
            if (!(await ack)) {
                const sid = request.session_id;
                const thread = await this.#runtime.threadRow(sid).catch(() => null);
                if (!thread || thread.isGenerating || this.#closed || this.#runTokens.get(sid) !== token) {
                    throw new Error('OUTCOME_UNKNOWN');
                }
                this.#clearRun(sid);
            }
            return { accepted: true };
        } finally {
            clearTimeout(timer);
            this.#stops.delete(token);
        }
    }

    /**
     * 会话设置（模型与思考强度）。
     *
     * @param sessionId - 线程 id。
     * @returns 会话设置。
     */
    async settings(sessionId: string, context?: AuthenticatedDeviceContext): Promise<SessionSettings> {
        const thread = await this.#runtime.threadRow(sessionId);
        if (thread === null) return fail('SESSION_NOT_FOUND');
        const settings = toSessionSettings(thread);
        if (!context) return settings;
        const policy = this.#approvals.policy(thread.id, workspaceIdOf(thread), context);
        return { ...settings, approval_policy: policy.effective, approval_policy_state: policy };
    }

    /**
     * 模型目录。
     *
     * @returns 模型目录。
     */
    async modelCatalog(sessionId?: string): Promise<ModelCatalog> {
        try {
            const thread = sessionId ? await this.#runtime.threadRow(sessionId) : undefined;
            if (thread === null) return fail('SESSION_NOT_FOUND');
            const models = await this.#runtime.http.listModels();
            if (thread && managed(thread)) {
                const options = thread.metadata.agentEfforts;
                const available = models.filter(m => m.providerType === 'acp' && thread.model?.startsWith(m.providerId + ':'));
                for (const row of available) {
                    if (thread.model === row.providerId + ':' + row.id && Array.isArray(options)) {
                        row.capabilities.acpEffortLevels = options.filter((level): level is string => typeof level === 'string' && !!level);
                    }
                }
                return toModelCatalog(available, thread);
            }
            return toModelCatalog(thread ? models.filter(m => m.providerType !== 'acp' || thread.model?.startsWith(m.providerId + ':')) : models, thread);
        } catch (error) {
            throwAlmaError(error);
        }
    }

    /**
     * 供应商目录（M1 不实现，能力位隐藏）。
     *
     * @returns 不返回（抛 UNSUPPORTED_OPERATION）。
     */
    async providers(): Promise<ProvidersResult> {
        return fail('UNSUPPORTED_OPERATION');
    }

    /**
     * 单家供应商详情（M1 不实现，能力位隐藏）。
     *
     * @param _request - 请求。
     * @returns 不返回（抛 UNSUPPORTED_OPERATION）。
     */
    async providerDetail(_request: { provider_id: string }): Promise<ProviderDetailResult> {
        return fail('UNSUPPORTED_OPERATION');
    }

    /**
     * 累计用量（M1 不实现，能力位隐藏）。
     *
     * @returns 不返回（抛 UNSUPPORTED_OPERATION）。
     */
    async usageOverview(): Promise<UsageOverviewResult> {
        return fail('UNSUPPORTED_OPERATION');
    }

    /**
     * 切换会话模型。
     *
     * @param request - 供应商、模型与可选思考强度。
     * @returns 已选模型。
     */
    async selectModel(request: SelectModelCommand): Promise<{ selected: ModelSelection }> {
        const model = formatModelSelection({ provider: request.provider, model: request.model });
        try {
            const thread = await this.#runtime.threadRow(request.session_id);
            if (!thread) return fail('SESSION_NOT_FOUND');
            if (managed(thread)) {
                const applied = await this.#configure(thread, { model, reasoningEffort: request.reasoning_effort ?? null });
                return {
                    selected: {
                        provider: request.provider,
                        model: request.model,
                        ...(applied.reasoningEffort ? { reasoning_effort: applied.reasoningEffort } : {}),
                    },
                };
            }
            await this.#runtime.http.updateThread(request.session_id, {
                model,
                ...(request.reasoning_effort === undefined ? {} : { reasoningEffort: request.reasoning_effort }),
            });
        } catch (error) {
            throwAlmaError(error, 'SESSION_NOT_FOUND');
        }
        return {
            selected: {
                provider: request.provider,
                model: request.model,
                ...(request.reasoning_effort === undefined ? {} : { reasoning_effort: request.reasoning_effort }),
            },
        };
    }

    /**
     * 设置审批策略。
     *
     * `never` 映射为适配器侧对该会话自动批准（不改 Alma 全局设置）；`ask` 恢复询问。
     *
     * @param request - 策略命令。
     * @returns 生效策略。
     */
    async setApprovalPolicy(request: SetApprovalPolicyCommand, context?: AuthenticatedDeviceContext): Promise<{ approval_policy: ApprovalPolicy }> {
        if (request.policy !== 'ask' && request.policy !== 'never') return fail('INVALID_REQUEST');
        const thread = await this.#runtime.threadRow(request.session_id);
        if (!thread) return fail('SESSION_NOT_FOUND');
        this.#approvals.policy(thread.id, workspaceIdOf(thread), context, request.policy);
        return { approval_policy: request.policy };
    }

    /** Read the live session's last confirmed catalog. Ordinary model chats have no sandbox. */
    async permissionCatalog(sessionId?: string): Promise<PermissionCatalog> {
        const row = sessionId ? await this.#runtime.threadRow(sessionId) : undefined;
        return toPermissionCatalog(row && managed(row) ? row.metadata.agentOptions : []);
    }

    /** DSH owns the preset. A global approval policy is never substituted for it. */
    async setPermissionPreset(request: SetPermissionPresetCommand, signal?: AbortSignal): Promise<{ permission_preset: string }> {
        const thread = await this.#runtime.threadRow(request.session_id, signal);
        if (!thread) return fail('SESSION_NOT_FOUND');
        if (!toPermissionCatalog(thread.metadata.agentOptions).options.some(o => o.value === request.preset)) return fail('PERMISSION_UNAVAILABLE');
        try {
            await this.#configure(thread, { permissionPreset: request.preset }, signal);
            return { permission_preset: request.preset };
        } catch (error) {
            throwAlmaError(error, 'SESSION_NOT_FOUND');
        }
    }

    /**
     * 设置计划模式（M1 不支持）。
     *
     * @param _request - 命令。
     * @param _signal - 取消信号。
     * @returns 不返回（抛 UNSUPPORTED_OPERATION）。
     */
    async setPlanMode(_request: SetPlanModeCommand, _signal?: AbortSignal): Promise<{ plan: PlanModeState }> {
        return fail('UNSUPPORTED_OPERATION');
    }

    /**
     * 编辑/删除/steer 队列项。
     *
     * @param request - 队列更新命令。
     * @returns 已受理。
     */
    async queueUpdate(request: QueueUpdateCommand, context?: AuthenticatedDeviceContext): Promise<{ accepted: true }> {
        const item = this.#queue.get(request.session_id, request.item_id);
        if (!item || item.state !== 'queued') return fail('NOT_FOUND');
        if (request.action.kind === 'remove') {
            this.#queue.transition(item, 'removed');
        } else if (request.action.kind === 'edit') {
            if (!request.action.text.trim()) return fail('INVALID_REQUEST');
            this.#queue.transition(item, 'queued', request.action.text);
        } else {
            const thread = await this.#runtime.threadRow(request.session_id);
            if (!thread) return fail('SESSION_NOT_FOUND');
            if (context) this.#authorize?.(context, workspaceIdOf(thread));
            await this.#deliver(thread, item, true);
        }
        return { accepted: true };
    }

    /**
     * 读取历史分页。
     *
     * @param address - 会话地址（只支持 `session`）。
     * @param options - 分页选项。
     * @param signal - 取消信号。
     * @returns 原始记录页。
     */
    logGeneration(sessionId: string): string | undefined {
        return this.#runtime.cachedLog(sessionId)?.generation;
    }

    async history(address: SessionAddress, options: HistoryOptions, signal?: AbortSignal): Promise<RawPage> {
        if (address.kind !== 'session') return fail('SESSION_NOT_FOUND');
        const log = await this.#runtime.logFor(address.session_id, signal);
        return await log.readHistory(options, signal);
    }

    /**
     * 订阅会话日志。
     *
     * @param address - 会话地址（只支持 `session`）。
     * @param signal - 取消信号。
     * @returns 原始帧流。
     */
    async *follow(address: SessionAddress, signal: AbortSignal): AsyncIterable<RawFollowFrame> {
        if (address.kind !== 'session') return fail('SESSION_NOT_FOUND');
        const log = await this.#runtime.logFor(address.session_id, signal);
        yield* log.follow(signal);
    }

    /**
     * Read one immutable event by seq for attachment reference validation.
     *
     * @param address - session address.
     * @param seq - event seq.
     * @param signal - abort signal.
     * @returns raw record, or null when not found.
     */
    async readEvent(address: SessionAddress, seq: number, signal: AbortSignal): Promise<RawRecord | null> {
        if (address.kind !== 'session' || !Number.isSafeInteger(seq) || seq <= 0) return null;
        const log = await this.#runtime.logFor(address.session_id, signal);
        const page = await log.readHistory({ before_seq: seq + 1, through_seq: seq }, signal);
        return page.records.find(record => record.event.seq === seq) ?? null;
    }

    /** Lookup is read-only at Alma. Missing evidence never authorizes a retry. */
    async promptDelivery(id: string, sid: string): Promise<Delivery | undefined> {
        const item = this.#queue.get(sid, id);
        if (item?.state !== 'outcome_unknown') return item?.state;
        try {
            // Bound each reconciliation attempt. A missing match never authorizes another send.
            let anchor: string | undefined;
            const deadline = AbortSignal.timeout(5000);
            for (let index = 0; index < 1000; index++) {
                const page = await this.#runtime.http.getThread(sid, deadline, anchor);
                if (this.#closed) return 'outcome_unknown';
                if (this.#queue.get(sid, id)?.state !== 'outcome_unknown') break;
                if (page.messages.some(row => row.threadId === sid && row.role === 'user' && row.metadata.optimisticId === id)) {
                    this.#queue.transition(item, 'confirmed');
                    break;
                }
                const first = page.messages[0]?.id;
                if (!page.messagesOffset || !first || first === anchor) break;
                anchor = first;
            }
            return this.#queue.get(sid, id)?.state;
        } catch {
            return 'outcome_unknown';
        }
    }

    /** A queue row is durable, an uncertain write must be resolved by its exact ID. */
    async reconcilePrompt(id: string, sid?: string): Promise<boolean> {
        if (!sid) return false;
        const result = await this.promptDelivery(id, sid);
        return result === 'confirmed' || result === 'queued';
    }

    /** Only recover a queue once the socket is ready. */
    async restoreQueued(): Promise<void> {
        if (this.#closed || !this.#runtime.connected) return;
        for (const sid of this.#queue.sessions()) {
            await this.#flushQueue(sid);
        }
    }

    /**
     * 处理轮次结束事件：清理运行令牌并 flush 待发队列。
     *
     * @param threadId - 线程 id。
     * @param state - 新状态。
     */
    #onTurn(threadId: string, state: 'completed' | 'failed' | 'interrupted' | 'idle'): void {
        const trace = this.#traces.get(threadId);
        if (trace && state !== 'idle') {
            this.#report(state, trace);
            this.#traces.delete(threadId);
        }
        if (state === 'completed' || state === 'failed' || state === 'interrupted' || state === 'idle') {
            const token = this.#runTokens.get(threadId);
            if (token) {
                this.#stops.get(token)?.(true);
            }
            this.#clearRun(threadId);
        }
        if (state === 'completed' || state === 'interrupted' || state === 'idle') {
            void this.#flushQueue(threadId);
        }
    }

    /**
     * 按 FIFO 投递某会话的待发队列；线程仍在生成或 socket 未连接时停止。
     *
     * @param sessionId - 线程 id。
     */
    async #flushQueue(sessionId: string): Promise<void> {
        if (this.#closed || this.#flushing.has(sessionId)) return;
        this.#flushing.add(sessionId);
        try {
            for (const item of this.#queue.pending(sessionId)) {
                if (item.state === 'outcome_unknown') {
                    if ((await this.promptDelivery(item.itemId, sessionId)) !== 'confirmed') return;
                    continue;
                }
                const thread = await this.#runtime.threadRow(sessionId);
                if (!thread || thread.isGenerating || this.#closed) return;
                await this.#deliver(thread, item, false);
                return;
            }
        } catch (error) {
            this.#log(`queue flush failed: ${error instanceof Error ? error.message : 'unknown'}`);
        } finally {
            this.#flushing.delete(sessionId);
        }
    }

    /**
     * 通过 `/ws/threads` 发送一次 prompt/steer。
     *
     * @param type - `generate_response` 或 `steer_generation`。
     * @param thread - 目标线程。
     * @param requestId - 乐观消息 id。
     * @param text - 消息正文。
     * @returns 已写出返回 true。
     */
    #sendPromptFrame(
        type: 'generate_response' | 'steer_generation',
        thread: AlmaThread,
        requestId: string,
        text: string,
        extraParts: readonly Record<string, unknown>[] = []
    ): boolean {
        const parts: Record<string, unknown>[] = [];
        if (text !== '' || extraParts.length === 0) parts.push({ type: 'text', text });
        parts.push(...extraParts);
        const data: Record<string, unknown> = {
            threadId: thread.id,
            traceId: this.#traces.get(thread.id)?.context.trace_id ?? requestId,
            userMessage: { role: 'user', parts },
            userMessageMetadata: { optimisticId: requestId },
        };
        if (thread.model !== null) data.model = thread.model;
        const effort = sessionEffort(thread);
        if (effort) data.reasoningEffort = effort;
        return this.#runtime.sendThreadFrame({ type, data });
    }

    /**
     * 确保线程有运行令牌；已有则复用。
     *
     * @param sessionId - 线程 id。
     * @returns 当前运行令牌。
     */
    #ensureRunToken(sessionId: string): string {
        let token = this.#runTokens.get(sessionId);
        if (token === undefined) {
            token = randomUUID();
            this.#runTokens.set(sessionId, token);
            this.#turnStartedAt.set(sessionId, this.#runtime.now());
        }
        return token;
    }

    /**
     * 清理运行令牌并返回 null（detail 空闲时使用）。
     *
     * @param sessionId - 线程 id。
     * @returns null。
     */
    #clearRun(sessionId: string): null {
        this.#runTokens.delete(sessionId);
        this.#turnStartedAt.delete(sessionId);
        return null;
    }
}
