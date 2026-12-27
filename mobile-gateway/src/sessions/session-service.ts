import { randomUUID } from 'node:crypto';
import { fail } from '../../protocol/src/index.ts';
import type {
    AuthenticatedDeviceContext,
    CreateCommand,
    InterruptCommand,
    PromptCommand,
    QueueUpdateCommand,
    Scope,
    SessionAddress,
    SessionSummary,
    SelectModelCommand,
    SetApprovalPolicyCommand,
    SetPermissionPresetCommand,
    SetPlanModeCommand,
    SetGoalCommand,
    SetTeamModeCommand,
    ProviderDetailResult,
    ProvidersResult,
    UsageOverviewResult,
} from '../../protocol/src/index.ts';
import { allowsWorkspace, visibleWorkspaces } from '../access/workspace-grant.ts';
import type { SessionAccess, SessionCommands, SessionGateway } from './ports.ts';

/**
 * 一条分页链的快照。
 *
 * `items` 存**宿主原表**（未按设备过滤）：后续页每次按当前授权重新过滤，授权
 * 收窄在下一跳就生效，不必等链过期。
 */
interface ListChainSnapshot {
    readonly device_id: string;
    readonly chain: string;
    readonly at: number;
    readonly barrier: number;
    readonly items: readonly SessionSummary[];
}

/** 分页链存活时间：覆盖真机实测的一轮四页（约 5 秒）并留裕量。 */
const listChainTtlMs = 15_000;

/** 同时保留的链条数上限：多台设备并发轮询也不会无界增长。 */
const maxListChains = 8;

export class SessionService {
    readonly #gateway: SessionGateway;
    readonly #access: SessionAccess;
    readonly #commands: SessionCommands;
    /** 分页链快照：按链标识索引，顺序即创建顺序，超出上限从最旧一条淘汰。 */
    readonly #chains = new Map<string, ListChainSnapshot>();

    constructor(options: { gateway: SessionGateway; access: SessionAccess; commands: SessionCommands }) {
        this.#gateway = options.gateway;
        this.#access = options.access;
        this.#commands = options.commands;
        this.#gateway.bindPromptAuthority?.((context, workspaceId) => this.#access.require(context, 'control.session', workspaceId));
    }

    /**
     * 设备可见的会话列表（HTTP 兜底通道）。
     *
     * 列表一律是权威读：无论这台设备是否持有目录推送，都不能把宿主的旧快照
     * 当成成功结果——那正是"连接看着正常、数据其实很旧"的来源。宿主读取失败
     * 按既有错误封装上抛，客户端保留原列表并显示陈旧，而不是收到伪成功。
     */
    async list(context: AuthenticatedDeviceContext): Promise<SessionSummary[]> {
        const device = this.#authorizeRead(context);
        const sessions = await this.#hostList(context);
        // `all` 授权按宿主当前注册表现算：新建工作区里的会话无需重新授权即可见。
        return sessions.filter(session => allowsWorkspace(device, session.workspace_id));
    }

    /** 读列表的准入：设备必须持有 read.session；返回当前记录供过滤用。 */
    #authorizeRead(context: AuthenticatedDeviceContext) {
        const device = this.#access.current(context);
        if (!device.scopes.includes('read.session')) fail('FORBIDDEN');
        return device;
    }

    /**
     * 设备作用域只读的准入：只确认设备此刻仍然有效（撤销/过期即拒），不要求工作区
     * 或会话权限。
     *
     * 供应商目录与累计用量是整台桌面的事实，不随设备的工作区授权变化；需要按会话
     * 隔离的内容仍走 `authorizeSession`。这里只做撤销检查，不额外读取宿主。
     */
    #authorizeDevice(context: AuthenticatedDeviceContext): void {
        this.#access.current(context);
    }

    /** 一次宿主权威读；读完重验设备状态，撤销窗口与串行读取时保持一致。 */
    async #hostList(context: AuthenticatedDeviceContext): Promise<SessionSummary[]> {
        const sessions = await this.#gateway.list();
        this.#access.current(context);
        return sessions;
    }

    /**
     * 分页读取的一跳：首屏做一次权威读，同一链的后续页复用这份快照。
     *
     * 为什么不是每页都重算：客户端把整份列表分页拉走，而宿主一次全量要重算整份
     * 列表（真机实测 310 行约 1.4 秒），四页就是四倍宿主开销；四页还来自四个不同
     * 快照，成员变化时前后不一致。这里让「一次逻辑读取 = 一次权威计算」。
     *
     * 复用边界：仅同一设备、[listChainTtlMs] 内、且宿主失效屏障没前进。链过期、
     * 跨设备、屏障前进都退回各自的权威读——绝不把更旧的快照冒充本次结果；首屏
     * （`chain === null`）永远是权威读，读取失败一律上抛。
     */
    async listForPage(context: AuthenticatedDeviceContext, chain: string | null): Promise<{ items: SessionSummary[]; chain: string }> {
        const device = this.#authorizeRead(context);
        const cached = chain === null ? undefined : this.#chains.get(chain);
        const now = Date.now();
        if (cached !== undefined && cached.device_id === device.device_id && now - cached.at <= listChainTtlMs && cached.barrier === this.#barrier()) {
            // 复用也要再过一次授权：设备可能在两页之间被撤销或收窄授权。
            this.#access.current(context);
            return { items: cached.items.filter(session => allowsWorkspace(device, session.workspace_id)), chain: cached.chain };
        }
        const sessions = await this.#hostList(context);
        const minted = randomUUID();
        this.#rememberChain({ device_id: device.device_id, chain: minted, at: now, barrier: this.#barrier(), items: sessions });
        return { items: sessions.filter(session => allowsWorkspace(device, session.workspace_id)), chain: minted };
    }

    /** 当前失效屏障；宿主不提供该端口时按 0（只受 TTL 约束）。 */
    #barrier(): number {
        return this.#gateway.listBarrier?.() ?? 0;
    }

    /** 记住一条链，并按创建顺序淘汰最旧的一条，保证缓存有界。 */
    #rememberChain(snapshot: ListChainSnapshot): void {
        this.#chains.set(snapshot.chain, snapshot);
        while (this.#chains.size > maxListChains) {
            const oldest = this.#chains.keys().next();
            if (oldest.done === true) break;
            this.#chains.delete(oldest.value);
        }
    }

    async workspaces(context: AuthenticatedDeviceContext) {
        const device = this.#access.current(context);
        if (!device.scopes.includes('read.session')) fail('FORBIDDEN');
        const workspaces = await this.#gateway.workspaces();
        this.#access.current(context);
        return visibleWorkspaces(device, workspaces);
    }

    /**
     * 供应商目录（wire minor 36）。
     *
     * 设备作用域只读：没有 `session_id`，也不筛工作区——目录是整台桌面的模型路由。
     * 纯转发，宿主读失败原样上抛，不回落空目录。
     */
    async providers(context: AuthenticatedDeviceContext): Promise<ProvidersResult> {
        this.#authorizeDevice(context);
        return this.#gateway.providers();
    }

    /**
     * 单家供应商详情（wire minor 36）。
     *
     * 未知 `provider_id` 由网关回 `INVALID_REQUEST`，这一层只做设备准入与转发。
     */
    async providerDetail(context: AuthenticatedDeviceContext, request: { provider_id: string }): Promise<ProviderDetailResult> {
        this.#authorizeDevice(context);
        return this.#gateway.providerDetail(request);
    }

    /**
     * 累计用量占比（wire minor 36）。
     *
     * 只读聚合，不产生任何会话状态；60 秒内的重复读取由网关缓存，服务层不另加一层。
     */
    async usageOverview(context: AuthenticatedDeviceContext): Promise<UsageOverviewResult> {
        this.#authorizeDevice(context);
        return this.#gateway.usageOverview();
    }

    /**
     * 授权判定只需「这个会话属于哪个工作区」。
     *
     * 以前复用完整 `gateway.list()`：为了展示标题要扫全部会话、按 indexOf 查工作区、
     * 还可能串行读最多 8 次精确投影。ACK/detail/approvals/prompt 等热路径都付这份
     * 展示成本（审查 R20）。现在走轻量端口；撤销检查仍按当前设备 revision 执行。
     * 请求取消与设备撤销一并传给宿主读取；仍等待读取真正结束，不遗弃已占用的工作。
     */
    async authorizeSession(
        context: AuthenticatedDeviceContext,
        sessionId: string,
        scope: Scope,
        signal: AbortSignal = context.signal
    ): Promise<{ session_id: string; workspace_id: string; is_subagent: boolean; address: SessionAddress }> {
        const combined = signal === context.signal ? signal : AbortSignal.any([signal, context.signal]);
        combined.throwIfAborted();
        this.#access.current(context);
        const summary = await this.#gateway.authorizationSummary(sessionId, combined);
        combined.throwIfAborted();
        if (!summary) return fail('SESSION_NOT_FOUND');
        this.#access.require(context, scope, summary.workspace_id);
        return summary;
    }

    /**
     * 会话详情。
     *
     * 标题与更新时间由网关的单会话投影直接给出，**不再**为了一行摘要把整份会话
     * 列表算一遍：手机端每 5 秒轮询一次 detail，旧实现让宿主每分钟多算十几次
     * 全量列表（真机实测 detail p50 550ms，几乎全花在这条多余路径上）。
     */
    async detail(context: AuthenticatedDeviceContext, sessionId: string) {
        const auth = await this.authorizeSession(context, sessionId, 'read.session');
        const detail = await this.#gateway.detail(sessionId);
        this.#access.require(context, 'read.session', auth.workspace_id);
        return {
            session_id: sessionId,
            workspace_id: auth.workspace_id,
            title: detail.title ?? '',
            updated_at: detail.updated_at ?? 0,
            address: auth.address,
            run_state: detail.run_state,
            ...(detail.pending_approvals === undefined ? {} : { pending_approvals: detail.pending_approvals }),
            run_token: detail.run_token,
            turn_started_at: detail.turn_started_at ?? null,
            ...(detail.plan === undefined ? {} : { plan: detail.plan }),
            // 会话统计（wire minor 11）：网关算出什么就转发什么，缺块靠网关省略。
            // 这一层是白名单投影，**新增字段必须在这里再写一次**，否则网关算得再对也到不了手机。
            ...(detail.stats === undefined ? {} : { stats: detail.stats }),
            // 待发队列（wire minor 8）：老宿主不返回该字段，手机端按"没有队列"处理。
            ...(detail.queue === undefined ? {} : { queue: detail.queue }),
            // 任务清单（wire minor 27）：整表快照；网关读不到就省略，客户端据此不渲染任务条。
            ...(detail.todos === undefined ? {} : { todos: detail.todos }),
            ...(detail.todos_seq === undefined ? {} : { todos_seq: detail.todos_seq }),
            // 团队协作（wire minor 28）：三个标量，随每次 detail 走，不搬任务板。
            ...(detail.team === undefined ? {} : { team: detail.team }),
        };
    }

    /**
     * 改动队列里一条仍待发的消息（wire minor 8）。
     *
     * 和 `prompt` 一样是控制类命令：命令号去重、授权按 `control.session`，
     * 回执里 `accepted` 表示宿主已把变更提交给会话控制器。
     */
    async queueUpdate(context: AuthenticatedDeviceContext, request: QueueUpdateCommand) {
        await this.#authorizeControl(context, request.session_id);
        return this.#commands.execute(context, 'queueUpdate', request, async () => {
            await this.#authorizeControl(context, request.session_id);
            return { state: 'applied', result: await this.#gateway.queueUpdate(request, context) };
        });
    }

    async create(context: AuthenticatedDeviceContext, request: CreateCommand) {
        this.#access.require(context, 'control.session', request.workspace_id);
        if (!(await this.#gateway.workspaces()).some(workspace => workspace.workspace_id === request.workspace_id)) fail('WORKSPACE_NOT_FOUND');
        return this.#commands.execute(context, 'create', request, async () => {
            this.#access.require(context, 'control.session', request.workspace_id);
            return {
                state: 'applied',
                result: await this.#gateway.create({
                    workspace_id: request.workspace_id,
                    ...(request.session_id === undefined ? {} : { session_id: request.session_id }),
                    ...(request.agent_provider_id === undefined || request.agent_model === undefined
                        ? {}
                        : { agent_provider_id: request.agent_provider_id, agent_model: request.agent_model }),
                    ...(request.ordinary === true ? { ordinary: true } : {}),
                }),
            };
        });
    }

    async prompt(context: AuthenticatedDeviceContext, request: PromptCommand) {
        await this.#authorizeControl(context, request.session_id);
        return this.#commands.execute(context, 'prompt', request, async () => {
            await this.#authorizeControl(context, request.session_id);
            const requestId = this.#commands.requestId(context, request.command_id);
            const result = await this.#gateway.prompt(
                {
                    session_id: request.session_id,
                    request_id: requestId,
                    text: request.text,
                    mode: request.mode,
                    ...(request.attachments === undefined ? {} : { attachments: request.attachments }),
                },
                context
            );
            return { state: 'accepted', result };
        });
    }

    async interrupt(context: AuthenticatedDeviceContext, request: InterruptCommand) {
        await this.#authorizeControl(context, request.session_id);
        return this.#commands.execute(context, 'interrupt', request, async () => {
            await this.#authorizeControl(context, request.session_id);
            const result = await this.#gateway.interrupt({ session_id: request.session_id, run_token: request.run_token });
            return { state: 'applied', result };
        });
    }

    async settings(context: AuthenticatedDeviceContext, sessionId: string) {
        const summary = await this.authorizeSession(context, sessionId, 'read.session');
        const settings = await this.#gateway.settings(sessionId, context);
        this.#access.require(context, 'read.session', summary.workspace_id);
        return settings;
    }

    async modelCatalog(context: AuthenticatedDeviceContext, sessionId: string) {
        const summary = await this.authorizeSession(context, sessionId, 'read.session');
        const catalog = await this.#gateway.modelCatalog(sessionId);
        this.#access.require(context, 'read.session', summary.workspace_id);
        return catalog;
    }

    async selectModel(context: AuthenticatedDeviceContext, request: SelectModelCommand) {
        await this.#authorizeControl(context, request.session_id);
        return this.#commands.execute(context, 'selectModel', request, async () => {
            const catalog = await this.#gateway.modelCatalog(request.session_id);
            const model = catalog.groups.find(group => group.id === request.provider)?.models.find(model => model.id === request.model);
            if (!model || (request.reasoning_effort !== undefined && !model.reasoning?.efforts.some(effort => effort.id === request.reasoning_effort)))
                fail('MODEL_UNAVAILABLE');
            await this.#authorizeControl(context, request.session_id);
            return { state: 'applied', result: await this.#gateway.selectModel(request) };
        });
    }

    async setApprovalPolicy(context: AuthenticatedDeviceContext, request: SetApprovalPolicyCommand) {
        await this.#authorizeControl(context, request.session_id);
        return this.#commands.execute(context, 'setApprovalPolicy', request, async () => {
            await this.#authorizeControl(context, request.session_id);
            return { state: 'applied', result: await this.#gateway.setApprovalPolicy(request, context) };
        });
    }

    async permissionCatalog(context: AuthenticatedDeviceContext, sessionId: string) {
        const summary = await this.authorizeSession(context, sessionId, 'read.session');
        const catalog = await this.#gateway.permissionCatalog(sessionId);
        this.#access.require(context, 'read.session', summary.workspace_id);
        return catalog;
    }

    async setPermissionPreset(context: AuthenticatedDeviceContext, request: SetPermissionPresetCommand) {
        await this.#authorizeControl(context, request.session_id);
        return this.#commands.execute(context, 'setPermissionPreset', request, async () => {
            const catalog = await this.#gateway.permissionCatalog(request.session_id);
            if (!catalog.options.some(option => option.value === request.preset)) fail('PERMISSION_UNAVAILABLE');
            await this.#authorizeControl(context, request.session_id);
            return { state: 'applied', result: await this.#gateway.setPermissionPreset(request, context.signal) };
        });
    }

    /** 切换计划模式（wire minor 5 退出 / minor 7 起可进入）：与桌面 `/plan` 同一条命令路径。 */
    async setPlanMode(context: AuthenticatedDeviceContext, request: SetPlanModeCommand) {
        await this.#authorizeControl(context, request.session_id);
        return this.#commands.execute(context, 'setPlanMode', request, async () => {
            await this.#authorizeControl(context, request.session_id);
            return { state: 'applied', result: await this.#gateway.setPlanMode(request, context.signal) };
        });
    }

    /**
     * 执行一次目标动作（wire minor 35）。
     *
     * 与 `setPlanMode` 同一条授权/回执路径；动作语义由宿主目标端口决定。
     * 结果只带结构化的 `goal` 或 `null`，不搬内部 revision/id 以外的领域对象。
     */
    async setGoal(context: AuthenticatedDeviceContext, request: SetGoalCommand) {
        await this.#authorizeControl(context, request.session_id);
        return this.#commands.execute(context, 'setGoal', request, async () => {
            await this.#authorizeControl(context, request.session_id);
            const goal = this.#gateway.goal;
            if (goal === undefined || !goal.available()) return fail('GOAL_UNAVAILABLE');
            return { state: 'applied', result: await goal.apply(request, context.signal) };
        });
    }

    /**
     * 读取根会话的共享任务（wire minor 28）。
     *
     * 只读、按需：不进 detail 热路径。宿主没有 Team 端口时回 `TEAM_UNAVAILABLE`；
     * 正常情况下能力位已先行摘掉，客户端根本发不出这条请求。
     */
    async teamTasks(context: AuthenticatedDeviceContext, sessionId: string) {
        const auth = await this.authorizeSession(context, sessionId, 'read.session');
        const team = this.#gateway.team;
        if (team === undefined || !team.available()) return fail('TEAM_UNAVAILABLE');
        const result = await team.tasks(sessionId, context.signal);
        this.#access.require(context, 'read.session', auth.workspace_id);
        return result;
    }

    /**
     * 切换根会话的团队协作（wire minor 28）。
     *
     * 与 `setPlanMode` 同一条路径：授权 → 命令回执 → 端口写入 → 回读校验。
     * 回执里的 `persisted` 表示"是否已写进会话日志"：false 时选择**已经生效**，
     * 客户端必须按"已切换"提示，不能引导用户重试成"没开"。
     */
    async setTeamMode(context: AuthenticatedDeviceContext, request: SetTeamModeCommand) {
        await this.#authorizeControl(context, request.session_id);
        return this.#commands.execute(context, 'setTeamMode', request, async () => {
            await this.#authorizeControl(context, request.session_id);
            const team = this.#gateway.team;
            if (team === undefined || !team.available()) return fail('TEAM_UNAVAILABLE');
            const outcome = await team.setEnabled(request, context.signal);
            return { state: 'applied', result: { team: outcome.team, persisted: outcome.persisted } };
        });
    }

    async #authorizeControl(context: AuthenticatedDeviceContext, sessionId: string) {
        const summary = await this.authorizeSession(context, sessionId, 'control.session');
        if (summary.is_subagent) fail('UNSUPPORTED_OPERATION');
        return summary;
    }
}
