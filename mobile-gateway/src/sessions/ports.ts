import type {
    AuthenticatedDeviceContext,
    CommandReceipt,
    Device,
    Scope,
    SessionAddress,
    SessionSummary,
    Workspace,
    ModelCatalog,
    ModelSelection,
    SessionSettings,
    SelectModelCommand,
    SetApprovalPolicyCommand,
    ApprovalPolicy,
    PermissionCatalog,
    SetPermissionPresetCommand,
    SetPlanModeCommand,
    PlanModeState,
    QueuedPrompt,
    QueueUpdateCommand,
    TaskItem,
    SessionGoal,
    SetGoalCommand,
    SetTeamModeCommand,
    TeamModeResult,
    TeamState,
    TeamTasksResult,
    ProviderDetailResult,
    ProvidersResult,
    UsageOverviewResult,
} from '../../protocol/src/index.ts';
import type { ChangeReason as DirectoryChangeReason, DirectoryReader } from '../directory/ports.ts';
import type { WireSessionStats } from '../stats/session-stats.ts';

/** Host-independent shapes preserve the public DSH history boundary without importing Host internals. */
export interface RawRecord {
    readonly type: 'event';
    readonly event: {
        readonly type: string;
        readonly seq: number;
        readonly time: number;
        readonly data: unknown;
        readonly surfaceOp?: unknown;
        readonly sourceEventSeqs?: unknown;
    };
}
export interface RawPage {
    readonly records: readonly RawRecord[];
    readonly hasMore: boolean;
}
export type RawFollowFrame =
    | RawRecord
    | {
          readonly type: 'snapshot';
          readonly cursor: number;
          readonly records: readonly RawRecord[];
          readonly hasMore: boolean;
          readonly assistantStream?: unknown;
      }
    | { readonly type: 'assistant-stream'; readonly frame: Readonly<Record<string, unknown>> };
export interface HistoryOptions {
    before_seq?: number;
    through_seq?: number;
    max_messages?: number;
}

/** Optional public follow opening budget; omission preserves existing raw-sync behavior. */
export interface FollowOptions {
    readonly max_messages?: number;
    readonly assistant_stream?: boolean;
}

/**
 * 单会话详情：展示字段（标题/更新时间）与运行态。
 *
 * 详情是手机端 5 秒一次的热路径：展示字段必须由**这一次**投影读取得出，
 * 不能为了查一行摘要把整份会话列表算一遍（审查：detail 曾复用 `list()`）。
 * `title`/`updated_at` 为 null 表示宿主这一侧拿不到，由服务层回落到空标题/0。
 */
export interface SessionDetailProjection {
    readonly title: string | null;
    readonly updated_at: number | null;
    readonly run_state: string;
    readonly run_token: string | null;
    readonly turn_started_at?: number | null;
    readonly pending_approvals?: number;
    readonly plan?: PlanModeState;
    /** 待发队列（wire minor 8）；冷会话没有可读队列时整块省略。 */
    readonly queue?: QueuedPrompt[];
    /** 会话统计（wire minor 11）；投影读不出统计时整块省略。 */
    readonly stats?: WireSessionStats;
    /** 任务清单快照（wire minor 27）：整表覆盖后的最新一份；读不到时整块省略。 */
    readonly todos?: TaskItem[];
    /** 快照对应的投影位点（wire minor 27）：客户端据此判断 detail 与事件谁更新。 */
    readonly todos_seq?: number;
    /** 团队协作状态（wire minor 28）：只有三个标量，任务明细走 `teamTasks`。 */
    readonly team?: TeamState;
    /**
     * 当前目标快照（wire minor 35）。
     *
     * 字段缺失表示“这次没有读到/宿主没有目标能力”；显式 `null` 表示当前没有目标。
     * 两种状态不能合并：后者要清掉手机缓存。
     */
    readonly goal?: SessionGoal | null;
}

/**
 * 团队协作端口（wire minor 28）。
 *
 * 只有宿主适配层知道 `ctx.agentTeams` 与 `agentTeam` 投影；编排层只认这三个动作。
 * 宿主没有该能力（ZCode / profile 未加载插件）时整个端口缺席，能力位随之摘掉。
 */
export interface SessionTeamPort {
    /** 宿主此刻是否真有 Team 服务；false 时 hello 不下发能力位。 */
    available(): boolean;

    /** 读根会话的共享任务；按需调用，不进 detail 热路径。 */
    tasks(sessionId: string, signal?: AbortSignal): Promise<TeamTasksResult>;

    /** 切换根会话的协作开关；非根会话由宿主拒绝。 */
    setEnabled(request: SetTeamModeCommand, signal?: AbortSignal): Promise<TeamModeResult>;
}

/**
 * 目标端口（wire minor 35）。
 *
 * 只有宿主适配层知道 `ctx.goals`；编排层只认“是否可用 + 执行动作”。
 * 读路径不走这里：`detail` 直接带 `goal` 字段，避免额外投影读取。
 */
export interface SessionGoalPort {
    /** 宿主此刻是否真有目标服务；false 时 hello 不下发能力位。 */
    available(): boolean;

    /** 对当前目标执行一个动作；clear 成功返回 `{ goal: null }`。 */
    apply(request: SetGoalCommand, signal?: AbortSignal): Promise<{ goal: SessionGoal | null }>;
}

export interface SessionGateway {
    /**
     * 会话列表（HTTP 兜底通道）。
     *
     * 必须是**权威读**：这份列表是设备唯一的事实来源，不能返回"过期后后台刷新"
     * 的旧快照。宿主读取失败必须抛错，由路由映射成既有错误码——绝不返回一份
     * 被标为成功的旧列表，那正是"连接看着正常、数据其实很旧"的来源。
     */
    list(): Promise<SessionSummary[]>;
    /**
     * 权威列表的失效屏障（可选）。
     *
     * 宿主在"成员或工作区集合可能已变"时前进一格（工作区重建等）；分页链据此判断
     * 首屏那份快照还能不能给后续页复用。宿主不提供时按 0 处理，只受 TTL 约束。
     */
    listBarrier?(): number;
    /**
     * 授权判定用的轻量摘要：只给会话所属工作区，不读展示标题/投影。
     *
     * 授权是每个设备调用的热路径（ACK、detail、approvals、prompt…），不能为了
     * 显示字段把整份列表和标题投影都算一遍（审查 R20）。
     * 可选 signal 归属于当前请求；实现应将取消传到宿主读取并等待其真正结束。
     */
    authorizationSummary(
        sessionId: string,
        signal?: AbortSignal
    ): Promise<{ session_id: string; workspace_id: string; is_subagent: boolean; address: SessionAddress } | null>;
    workspaces(): Promise<Workspace[]>;
    create(request: {
        workspace_id: string;
        /** wire minor 10：要复用的空白会话（reuse-or-create）。 */
        session_id?: string;
        agent_provider_id?: string;
        agent_model?: string;
        ordinary?: boolean;
    }): Promise<{ session_id: string }>;
    /** 单会话详情；实时会话不触发会话列表读取。 */
    detail(sessionId: string): Promise<SessionDetailProjection>;
    /** Durable host queues recheck the originating grant just before writing to a session. */
    logGeneration?(sessionId: string): string | undefined;
    bindPromptAuthority?(authorize: (context: AuthenticatedDeviceContext, workspaceId: string) => void): void;
    prompt(
        request: {
            session_id: string;
            request_id: string;
            text: string;
            mode: 'queue' | 'steer';
            attachments?: readonly { receipt_id: string; name?: string }[];
        },
        context?: AuthenticatedDeviceContext
    ): Promise<{ accepted: true }>;
    interrupt(request: { session_id: string; run_token: string }): Promise<{ accepted: true }>;
    settings(sessionId: string, context?: AuthenticatedDeviceContext): Promise<SessionSettings>;
    modelCatalog(sessionId?: string): Promise<ModelCatalog>;
    /**
     * 供应商目录（wire minor 36）。
     *
     * 设备作用域、与会话无关：不需要 `session_id`，也不要求工作区/会话权限。
     * 必须是**权威读**：宿主目录读不出来时抛错，不能拿空目录冒充「这台机器没有
     * 供应商」——那会让手机把可用的模型路由显示成没有。
     */
    providers(): Promise<ProvidersResult>;
    /**
     * 单家供应商详情（wire minor 36）。
     *
     * 目录里没有这个 id 时回 `INVALID_REQUEST`（这里没有会话，`SESSION_NOT_FOUND`
     * 会把「供应商不存在」说成「会话不存在」）。只读，不预取会话。
     */
    providerDetail(request: { provider_id: string }): Promise<ProviderDetailResult>;
    /**
     * 累计用量占比（wire minor 36）。
     *
     * 折叠宿主全部会话的 `tokenUsage` 与 `modelSelection`；有任何一行读不到就回
     * `complete: false`，客户端整块隐藏，不用残缺数据凑比例。
     */
    usageOverview(): Promise<UsageOverviewResult>;
    selectModel(request: SelectModelCommand): Promise<{ selected: ModelSelection }>;
    setApprovalPolicy(request: SetApprovalPolicyCommand, context?: AuthenticatedDeviceContext): Promise<{ approval_policy: ApprovalPolicy }>;
    permissionCatalog(sessionId?: string): Promise<PermissionCatalog>;
    setPermissionPreset(request: SetPermissionPresetCommand, signal?: AbortSignal): Promise<{ permission_preset: string }>;
    setPlanMode(request: SetPlanModeCommand, signal?: AbortSignal): Promise<{ plan: PlanModeState }>;
    /** 改动队列里一条仍待发的消息（wire minor 8）。 */
    queueUpdate(request: QueueUpdateCommand, context?: AuthenticatedDeviceContext): Promise<{ accepted: true }>;
    history(address: SessionAddress, options: HistoryOptions, signal?: AbortSignal): Promise<RawPage>;
    /** Public point read for attachment membership; absence disables session-bound image downloads. */
    readonly readEvent?: (address: SessionAddress, seq: number, signal: AbortSignal) => Promise<RawRecord | null>;
    follow(address: SessionAddress, signal: AbortSignal, options?: FollowOptions): AsyncIterable<RawFollowFrame>;
    /**
     * 目录推送能力（wire minor 17）。宿主可以不实现：没有它时手机继续走轮询，
     * hello 也会通过 `unavailableCapabilities` 把这一位摘掉。
     */
    directory?: SessionDirectoryPort;

    /**
     * 团队协作能力（wire minor 28）。宿主可以不实现：缺席时两个 RPC 都不下发，
     * 手机端整项入口不出现（而不是灰显一个点了必失败的图标）。
     */
    team?: SessionTeamPort;

    /**
     * 目标能力（wire minor 35）。宿主没有 `ctx.goals`（ZCode / profile 未加载）
     * 时整个端口缺席，hello 随之摘掉能力位。
     */
    goal?: SessionGoalPort;
}

/**
 * 目录推送的宿主侧能力：读（权威全量 + 逐会话定向）+ 变更信号。
 *
 * 为什么读也打包进同一个端口：三件事必须由**同一个宿主适配层**提供，拆成可选
 * 方法反而更容易只实现两个、留下半个订阅。读的契约由 {@link DirectoryReader}
 * 定义，这里只补上"变更从哪来"。
 */
export interface SessionDirectoryPort extends DirectoryReader {
    /** 打脏回调；返回取消订阅。实现方不得在这里做任何 I/O。 */
    onDirty(cb: (sessionId: string | null, reason: DirectoryChangeReason, at?: number) => void): () => void;
}
export interface SessionAccess {
    current(context: AuthenticatedDeviceContext): Device;
    require(context: AuthenticatedDeviceContext, scope: Scope, workspaceId: string): void;
}
/** 事件侧（EventService/SyncService）只需要这一个授权入口；展示字段由 list/detail 提供（审查 R20）。 */
export interface SessionAuthorization {
    /** Cancel pending host authorization with the optional request signal and the device lifetime. */
    authorizeSession(
        context: AuthenticatedDeviceContext,
        sessionId: string,
        scope: Scope,
        signal?: AbortSignal
    ): Promise<{ session_id: string; workspace_id: string; is_subagent: boolean; address: SessionAddress }>;
}
export interface SessionCommands {
    requestId(context: AuthenticatedDeviceContext, commandId: string): string;
    execute(
        context: AuthenticatedDeviceContext,
        kind: string,
        request: { command_id: string },
        handler: () => Promise<{ state: 'accepted' | 'applied'; result: Record<string, unknown> }>
    ): Promise<CommandReceipt>;
}
