/**
 * 统一子代理契约与适配器端口。
 *
 * 把 ZCode、Claude Code/通用 ACP、Alma 内置 Task 的子代理差异收敛在各自的适配器里；
 * `SubagentService` 只依赖这里声明的窄接口，方便用内存 fake 做穷举单元测试。
 */

export type SubagentOutcome = 'running' | 'success' | 'failed' | 'cancelled' | 'lost';

export interface SubagentStep {
    id: string;
    kind: 'reasoning' | 'text' | 'tool';
    text?: string;
    toolCallId?: string;
    /** 发起过该子代理的全部历史工具调用 id（续跑会产生多个），用于点击旧工具行时精确查找。 */
    toolCallIds?: string[];
    name?: string;
    category?: string;
    detail?: string;
    state?: 'running' | 'done' | 'failed';
    outputText?: string;
    truncated?: boolean;
}

export interface SubagentNodeInfo {
    /** 稳定子代理标识（ZCode/ACP 用 childSessionId，内置 Task 用 taskId，外部叶子兜底 toolCallId）。 */
    id: string;
    /** 父会话里发起该子代理的 Agent/Task 工具调用 id。 */
    toolCallId?: string;
    /** 子代理的 agentId（ZCode 子代理可用于多工具行/续跑关联）。 */
    agentId?: string;
    /** 子会话 id（ZCode 为 sess_subagent_<agentId>）。 */
    childSessionId?: string;
    parentSessionId: string;
    label: string;
    prompt?: string;
    summary?: string;
    /** 头像类型词表：reviewer | explore | executor | generic。 */
    agentType: string;
    /** 原始类型名（如 Explore）。 */
    profileName?: string;
    outcome: SubagentOutcome;
    running: boolean;
    canPrompt: boolean;
    canInterrupt: boolean;
    createdAt: number;
    activeSince?: number;
    endedAt?: number;
    settledMs?: number;
    tokens?: number;
    hasChildren: boolean;
    depth: number;
    kind: 'zcode' | 'acp' | 'builtin';
    /** 宿主任务注册表 taskId（内置 Task / Claude 任务恢复用）。 */
    taskId?: string;
}

export interface SubagentRunDetail {
    node: SubagentNodeInfo;
    prompt: string;
    result: string;
    error?: string;
    steps: SubagentStep[];
    truncated: boolean;
    revision: number;
    readAt: number;
}

export interface SubagentListResult {
    counted: boolean;
    nodes: SubagentNodeInfo[];
    truncated?: boolean;
    revision?: number;
}

export interface SubagentSourceContext {
    threadId: string;
    /** 线程记录（metadata.agentBinding 等）。 */
    thread: Record<string, unknown>;
    /** 父会话中的 Agent/Task 工具调用（用于按 toolCallId 关联、计算 running 和展示 prompt）。 */
    toolCalls: ParentToolCallInfo[];
    isGenerating: boolean;
}

export interface ParentToolCallInfo {
    toolCallId: string;
    toolName: string;
    label: string;
    prompt?: string;
    subagentType?: string;
    state: string;
    errorText?: string;
    output?: unknown;
    asyncLaunched: boolean;
    createdAt: number;
    /** 内联在父消息中、part.parentToolCallId 指向该工具调用的子 parts。 */
    inlineChildren: Array<Record<string, unknown>>;
}

export interface SubagentSourceAdapter {
    readonly kind: 'zcode' | 'acp' | 'builtin';
    /** 该适配器是否适用于当前线程。 */
    matches(ctx: { providerId: string; model: string; thread: Record<string, unknown> }): boolean;
    list(ctx: SubagentSourceContext): Promise<SubagentListResult>;
    detail?(ctx: SubagentSourceContext, node: SubagentNodeInfo): Promise<SubagentRunDetail>;
    prompt?(ctx: SubagentSourceContext, node: SubagentNodeInfo, text: string, steer: boolean): Promise<{ ok: boolean; reason?: string }>;
    interrupt?(ctx: SubagentSourceContext, node: SubagentNodeInfo): Promise<{ ok: boolean; reason?: string }>;
}

/** 领域异常：带 HTTP 状态与机器可读 code。 */
export class SubagentServiceError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string, message?: string) {
        super(message ?? code);
        this.name = 'SubagentServiceError';
        this.status = status;
        this.code = code;
    }
}
