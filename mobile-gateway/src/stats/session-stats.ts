/**
 * 会话统计：把 DSH 的三个投影折成手机要的一个小块。
 *
 * 为什么在宿主算：会话是**分页 + 可压缩**的，客户端窗口里的 token 数不等于会话总量；
 * 而且压缩会重写历史。`sessionStats` / `tokenUsage` 是对整份持久日志折叠的投影，
 * `contextPressure` 是当前请求压力。手机只拿结论，不重算，也就不会算错。
 *
 * 这个文件不 import 任何 cordis/宿主类型：输入是一张 `values` 映射，输出是线上形状，
 * 因此公式、缺项与截断都能被单测完整覆盖。
 *
 * 公式（与桌面 `ui-chat/StatsPills` 一致）：
 * - 速度 = decodeTokens / decodeMs，`decodeMs` 太小时不给（避免个位数毫秒换算出离谱值）；
 * - 上下文占比 = (projectedTokens ?? pressureTokens) / contextWindow；
 * - 缓存命中率不在这里：它是 `tokens` 的派生值，由客户端算，少一个会漂的冗余字段。
 *
 * @module dsh-remote/stats/session-stats
 */

/** 线上形状：整块可缺省，块内字段也可缺省；缺省即"没有这一项"。 */
export interface WireSessionStats {
    speed?: { tok_per_second: number; decode_ms: number; decode_tokens: number };
    tokens?: { uncached_input: number; cache_read: number; cache_write: number; output: number };
    context?: { used: number; window: number; percent: number };
    counts?: { turns: number; steps: number };
    time?: { llm_ms?: number; tool_ms?: number; ttft_ms?: number; ttft_steps?: number };
}

/**
 * 速度的最低可换算时长：低于 100ms 的一次解码不足以给出可信速率。
 * 100ms × 1 tok 就已经是 10 tok/s 量级，再短的样本只会放大抖动。
 */
export const MIN_DECODE_MS = 100;

/** 投影值里的合法计数：有限、非负、可安全转整数。 */
function count(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? Math.round(value) : undefined;
}

/** 一份 `projections().values` 里的对象字段；不是对象就当没有。 */
function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * 由会话投影值组装线上统计块。
 * @param values - `sessionController.projections()` 的 `values`。
 * @returns 至少一块有内容时返回统计块，否则 undefined（整块省略）。
 */
export function sessionStatsOf(values: unknown): WireSessionStats | undefined {
    const all = record(values);
    if (all === undefined) return undefined;
    const stats = record(all.sessionStats);
    const usage = record(all.tokenUsage);
    const pressure = record(all.contextPressure);

    const result: WireSessionStats = {};

    // ── 速度：需要"解码时长 + 解码 token"两边都有，且时长不能太小 ──────────────
    if (stats !== undefined) {
        const decodeMs = count(stats.decodeMs);
        const decodeTokens = count(stats.decodeTokens);
        if (decodeMs !== undefined && decodeTokens !== undefined && decodeMs >= MIN_DECODE_MS && decodeTokens > 0) {
            result.speed = {
                tok_per_second: Math.round(decodeTokens / (decodeMs / 1000)),
                decode_ms: decodeMs,
                decode_tokens: decodeTokens,
            };
        }
    }

    // ── Token 用量：四桶一起给，缺一个就不给（半套数字没有意义） ────────────────
    if (usage !== undefined) {
        const uncached = count(usage.uncachedInputTokens);
        const cacheRead = count(usage.cacheReadTokens);
        const cacheWrite = count(usage.cacheWriteTokens);
        const output = count(usage.outputTokens);
        if (uncached !== undefined && cacheRead !== undefined && cacheWrite !== undefined && output !== undefined) {
            // 一个从未计过费的会话不显示用量块（与桌面一致：全部为 0 时不出用量）。
            if (uncached + cacheRead + cacheWrite + output > 0) {
                result.tokens = { uncached_input: uncached, cache_read: cacheRead, cache_write: cacheWrite, output };
            }
        }
    }

    // ── 上下文占用：窗口与分子都要有，占比只由宿主算一次 ──────────────────────
    if (pressure !== undefined) {
        const window = count(pressure.contextWindow);
        const used = count(pressure.projectedTokens) ?? count(pressure.pressureTokens);
        if (window !== undefined && window > 0 && used !== undefined) {
            const percent = Math.min(100, Math.max(0, (used / window) * 100));
            result.context = {
                used,
                window,
                percent: Math.round(percent * 10) / 10,
            };
        }
    }

    // ── 轮次/步数：空会话（0 步）不显示，避免新会话出现"0 轮 0 步" ─────────────
    if (stats !== undefined) {
        const turns = count(stats.turns);
        const steps = count(stats.steps);
        if (turns !== undefined && steps !== undefined && steps > 0) {
            result.counts = { turns, steps };
        }
    }

    // ── 耗时：逐项给，0 的项省略（没跑过工具就不显示工具用时） ──────────────────
    if (stats !== undefined) {
        const llmMs = count(stats.llmMs);
        const toolMs = count(stats.toolMs);
        const ttftMs = count(stats.ttftMs);
        const ttftSteps = count(stats.ttftSteps);
        const time: NonNullable<WireSessionStats['time']> = {
            ...(llmMs !== undefined && llmMs > 0 ? { llm_ms: llmMs } : {}),
            ...(toolMs !== undefined && toolMs > 0 ? { tool_ms: toolMs } : {}),
            ...(ttftMs !== undefined && ttftMs > 0 && ttftSteps !== undefined && ttftSteps > 0 ? { ttft_ms: ttftMs, ttft_steps: ttftSteps } : {}),
        };
        if (Object.keys(time).length > 0) result.time = time;
    }

    return Object.keys(result).length === 0 ? undefined : result;
}
