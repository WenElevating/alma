// 压缩的业务端口：只描述"要什么"，不认识宿主、不认识 wire。
//
// 分层的理由（与 `questions/` 同构）：`compaction/compaction-service.ts` 只依赖这里的
// 类型，`integrations/dsh/compaction-gateway.ts` 是唯一接触 `ctx.compaction` 的文件。
// 以后再加一条"作用于宿主状态的单步命令"，照这三层复制即可，不必动已有代码。
import type { WireSessionStats } from '../stats/session-stats.ts';

/**
 * 一次手动压缩的结局。
 *
 * 为什么要这么多态而不是 success/failure：手机要给出**不同的下一步**——
 * `nothing` 是"已经够短了"，`busy` 是"等这一轮跑完再试"，`unavailable` 是
 * "装了个没有压缩能力的精简宿主"，`failed` 才是"出错了请重试"。
 * 合成一种，用户就只能看到一句含糊的"失败"。
 */
export type CompactionOutcome =
    /** 压成了：折叠了 [items] 条历史，估算 [tokens] 个 token。 */
    | { kind: 'compacted'; items?: number; tokens?: number }
    /** 没有可安全压缩的区间（宿主 `compactNow` 回 null）：空历史或已经足够短。 */
    | { kind: 'nothing' }
    /** 有压缩在飞，或 agent 非空闲：宿主用 `busy` 拒绝，稍后重试即可。 */
    | { kind: 'busy' }
    /** 请求被取消（设备撤销、连接断开、用户中止）。 */
    | { kind: 'cancelled' }
    /** 宿主组合里没有 compaction 服务（精简预设 / 被 profile 关掉）。 */
    | { kind: 'unavailable' }
    /** 摘要失败、历史在压缩中变动、提交或落盘失败等：需要重试或人工介入。 */
    | { kind: 'failed' };

/** 压缩端口的上下文压力读数：与 `detail.stats.context` 同一形状。 */
export type CompactionContext = NonNullable<WireSessionStats['context']>;

export interface CompactionGateway {
    /**
     * 手动压缩一次。
     * @param sessionId - 目标会话。
     * @param signal - 取消信号；透传给宿主，压缩会随之中止。
     */
    compact(sessionId: string, signal: AbortSignal): Promise<CompactionOutcome>;
    /** 当前上下文压力；读不到（老宿主 / 投影缺失）时返回 undefined。 */
    context(sessionId: string): Promise<CompactionContext | undefined>;
}
