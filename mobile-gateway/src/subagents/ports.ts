import type { SubagentRunDetail, SubagentTree } from '../../protocol/src/index.ts';

/**
 * 宿主侧子智能体的只读与控制端口。
 *
 * 适配器负责把宿主公开的子智能体服务（catalog 投影、prompt、interrupt）翻成这一层；
 * 这里不出现任何宿主内部类型，服务层也不需要知道 DSH 的投影名叫什么。
 */
export interface SubagentGateway {
    /**
     * 读取一棵子智能体树。
     *
     * 宿主读不出根目录时必须返回 `counted: false` 而不是空树：空树表示"确实没有"，
     * 两者在手机上完全不同（隐藏角标 vs 显示 0）。
     */
    tree(rootSessionId: string, signal: AbortSignal): Promise<SubagentTree>;

    /** 读取一个子代理的详情与过程记录（宿主支持时实现）。 */
    detail?(rootSessionId: string, subagentId: string, signal: AbortSignal): Promise<SubagentRunDetail>;

    /** 给子会话补一句话；受理即返回，不等待这一轮结束。 */
    prompt(
        request: { parent_session_id: string; session_id: string; text: string; mode: 'queue' | 'steer'; request_id: string },
        signal: AbortSignal
    ): Promise<{ accepted: true }>;

    /** 停掉子会话当前这一轮；队列里的消息保留。 */
    interrupt(request: { parent_session_id: string; session_id: string }, signal: AbortSignal): Promise<{ accepted: true }>;
}

/** 授权判定用的最小端口：子智能体服务不复制会话授权规则。 */
export interface SubagentAuthorizer {
    authorizeSession(
        context: import('../../protocol/src/index.ts').AuthenticatedDeviceContext,
        sessionId: string,
        scope: import('../../protocol/src/index.ts').Scope
    ): Promise<{ session_id: string; workspace_id: string; is_subagent: boolean }>;
}

/** 命令身份与回执，与普通 prompt／interrupt 走同一套。 */
export interface SubagentCommands {
    execute(
        context: import('../../protocol/src/index.ts').AuthenticatedDeviceContext,
        kind: string,
        input: { command_id: string; session_id?: string; workspace_id?: string },
        handler: () => Promise<{ state: 'applied' | 'accepted'; result: unknown }>
    ): Promise<import('../../protocol/src/index.ts').CommandReceipt>;
    requestId(context: import('../../protocol/src/index.ts').AuthenticatedDeviceContext, commandId: string): string;
}
