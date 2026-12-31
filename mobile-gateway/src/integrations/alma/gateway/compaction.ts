/**
 * Alma 压缩网关：`POST /api/threads/:id/compact` → `CompactionOutcome`。
 *
 * 按 Alma 的返回码区分「没有可压缩区间」「已有压缩在飞」「失败」；取消信号透传
 * 到 HTTP 请求。上下文读数复用 `context-usage` 接口，映射为与 `detail.stats.context`
 * 同形的 `{used, window, percent}`。
 *
 * @module dsh-remote/integrations/alma/compaction
 */
import type { CompactionContext, CompactionGateway, CompactionOutcome } from '../../../compaction/ports.ts';
import { throwAlmaError } from '../mapping/errors.ts';
import { toWireStats } from '../mapping/session.ts';
import type { AlmaRuntime } from './runtime.ts';

/**
 * Alma 压缩网关。
 */
export class AlmaCompactionGateway implements CompactionGateway {
    /** 共享运行时。 */
    readonly #runtime: AlmaRuntime;

    /**
     * 创建网关。
     *
     * @param runtime - 共享运行时。
     */
    constructor(runtime: AlmaRuntime) {
        this.#runtime = runtime;
    }

    /**
     * 手动压缩一次会话历史。
     *
     * @param sessionId - 会话 id。
     * @param signal - 取消信号。
     * @returns 压缩结局。
     */
    async compact(sessionId: string, signal: AbortSignal): Promise<CompactionOutcome> {
        if (signal.aborted) return { kind: 'cancelled' };
        try {
            const result = await this.#runtime.http.compactThread(sessionId, signal);
            if (result.success) {
                return {
                    kind: 'compacted',
                    ...(result.compactedCount > 0 ? { items: result.compactedCount } : {}),
                    ...(result.savedTokens > 0 ? { tokens: result.savedTokens } : {}),
                };
            }
            if (result.code === 'nothing_to_compact') return { kind: 'nothing' };
            // A compaction already running, or an agent still working its turn
            // (an agent that keeps its own history compacts in itself or not at all).
            if (result.code === 'already_compacting' || result.code === 'busy') return { kind: 'busy' };
            return { kind: 'failed' };
        } catch (error) {
            if (signal.aborted) return { kind: 'cancelled' };
            const status = (error as { status?: number } | undefined)?.status;
            if (status === 404) throwAlmaError(error, 'SESSION_NOT_FOUND');
            const message = error instanceof Error ? error.message : '';
            if (/busy|already compacting|in progress/i.test(message)) return { kind: 'busy' };
            if (/cancel/i.test(message)) return { kind: 'cancelled' };
            return { kind: 'failed' };
        }
    }

    /**
     * 读取当前上下文压力。
     *
     * @param sessionId - 会话 id。
     * @returns 上下文读数；线程无模型或读取失败时返回 undefined。
     */
    async context(sessionId: string): Promise<CompactionContext | undefined> {
        try {
            const thread = await this.#runtime.threadRow(sessionId);
            if (thread === null || thread.model === null) return undefined;
            const usage = await this.#runtime.http.getContextUsage(sessionId, thread.model);
            return toWireStats(usage)?.context;
        } catch {
            return undefined;
        }
    }
}
