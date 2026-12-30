/**
 * ZCode 上下文占用与原生压缩的纯函数辅助。
 *
 * 背景：
 * - ZCode `turn.completed` 的 `payload.usage` 是整个回合多次模型请求的**累计值**，
 *   不能当作当前上下文大小（否则多步工具回合会把仪表盘推到几千%）。真实上下文占用
 *   取自 `session/read` 快照的 `contextUsage.used`（压缩后则从压缩边界 token 数回退）。
 * - ZCode 的压缩时间线事件（`compact_started`/`compact_completed` 等）经 `isl()` 映射后
 *   统一以 `session.updated` 推送，payload 带 `display: "separator"` 与 `compactReason`。
 */

export interface ZcodeContextUsage {
    /** 当前上下文 token 数（ZCode `used`）。 */
    used: number;
    /** 上下文窗口（ZCode `size` / 模型 `contextWindow`）。 */
    size?: number;
}

function positiveInt(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined;
}

function record(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** 从 `session/read` 结果里取真实上下文占用 `{used, size}`；没有则返回 undefined。 */
export function contextUsageFromRead(result: unknown): ZcodeContextUsage | undefined {
    const root = record(result);
    const runtime = record(root.runtime);
    const direct = record(runtime.contextUsage ?? root.contextUsage);
    const used = positiveInt(direct.used);
    const size = positiveInt(direct.size ?? direct.contextWindow);
    if (used === undefined) return undefined;
    return { used, ...(size === undefined ? {} : { size }) };
}

/** 当前模型的 contextWindow（从桥已缓存的模型 settings 里找）。 */
export function contextWindowOfSettings(
    settings:
        | { current?: { providerId?: string; modelId?: string }; available?: Array<{ providerId: string; modelId: string; contextWindow?: number }> }
        | undefined
): number | undefined {
    const current = settings?.current;
    if (!current?.providerId || !current?.modelId) return undefined;
    const found = settings?.available?.find(m => m.providerId === current.providerId && m.modelId === current.modelId);
    return positiveInt(found?.contextWindow);
}

/** ACP `usage_update` 通知参数（不发 `cost`，避免 Alma 误认为 Claude Code 计费结算）。 */
export function toUsageUpdate(usage: ZcodeContextUsage, fallbackSize?: number): Record<string, unknown> {
    const size = usage.size ?? fallbackSize;
    return {
        sessionUpdate: 'usage_update',
        used: usage.used,
        size: size ?? Math.max(usage.used, 200_000),
    };
}

/** ACP `session_info_update` 心跳：不含正文 text，Node/Go 流式转换都不产生可见内容，但能刷新 Alma 空闲看门狗。 */
export function toHeartbeatUpdate(): Record<string, unknown> {
    return { sessionUpdate: 'session_info_update', _meta: { zcode: { heartbeat: true } } };
}

export type CompactTimelineSignal =
    | { kind: 'started' }
    | { kind: 'completed'; preTokens?: number; postTokens?: number }
    | { kind: 'skipped'; reason?: string }
    | { kind: 'failed'; reason: string }
    | { kind: 'progress' }
    | null;

/** 解析 `session.updated` 事件中的压缩时间线信号；非压缩事件返回 null。 */
export function compactTimelineSignal(payload: unknown): CompactTimelineSignal {
    const p = record(payload);
    // ZCode Obi 构造的压缩 timeline payload 同时包含 display:'separator' 与 compactReason。
    // ModelNetworkStatus 等普通 session.updated 没有这两个字段。
    if (p.compactReason === undefined || (p.display !== 'separator' && typeof p.operationId !== 'string')) {
        return null;
    }
    const status = typeof p.status === 'string' ? p.status : '';
    switch (status) {
        case 'started':
            return { kind: 'started' };
        case 'completed':
        case 'compacted': {
            const pre = positiveInt(p.preCompactTokenCount);
            const post = positiveInt(p.truePostCompactTokenCount ?? p.postCompactTokenCount);
            return {
                kind: 'completed',
                ...(pre === undefined ? {} : { preTokens: pre }),
                ...(post === undefined ? {} : { postTokens: post }),
            };
        }
        case 'skipped':
            return { kind: 'skipped', ...(typeof p.reason === 'string' ? { reason: p.reason } : {}) };
        case 'failed':
        case 'interrupted':
        case 'cancelled':
            return { kind: 'failed', reason: typeof p.reason === 'string' && p.reason.trim() !== '' ? p.reason : `Compact ${status}` };
        case 'retrying':
            return { kind: 'progress' };
        default:
            return null;
    }
}

/** 把压缩信号折成 Alma `CompactionStatusOf` 能直接识别的状态 chunk（不产生可见正文）。 */
export function compactSignalToStatusText(signal: NonNullable<CompactTimelineSignal>): string | null {
    switch (signal.kind) {
        case 'started':
            return 'Compacting...';
        case 'completed':
            return 'Compacting completed.';
        case 'failed':
            return `Compacting failed: ${signal.reason}`;
        default:
            return null;
    }
}

/** 解析 `/compact` 或 `/compact <instructions>`；不是该命令返回 undefined。 */
export function parseCompactCommand(text: string): { instructions?: string } | undefined {
    const trimmed = text.trim();
    if (trimmed === '/compact') return {};
    if (trimmed.startsWith('/compact ') || trimmed.startsWith('/compact\n')) {
        const instructions = trimmed.slice('/compact'.length).trim();
        return instructions ? { instructions } : {};
    }
    return undefined;
}

/** 从 `session/messages` 里提取最近一次压缩摘要的正文与压缩后 token 数。 */
export function extractLatestCompactSummary(messages: unknown[]): { summary: string; postTokens?: number; summaryMessageId?: string } | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
        const entry = record(messages[i]);
        const info = record(entry.info);
        const summary = record(info.summary);
        const semantics = record(info.semantics);
        const isCompactSummary = summary.title === 'Compact summary' || semantics.kind === 'compact_summary';
        if (!isCompactSummary) continue;
        const parts = Array.isArray(entry.parts) ? entry.parts.map(record) : [];
        const textPart = parts.find(p => p.type === 'text' && typeof p.text === 'string' && p.text.trim() !== '');
        if (!textPart) continue;
        let postTokens: number | undefined;
        for (const p of parts) {
            if (p.type !== 'compaction') continue;
            const boundary = record(p.compactBoundary);
            postTokens = positiveInt(boundary.truePostCompactTokenCount ?? boundary.postCompactTokenCount);
            if (postTokens !== undefined) break;
        }
        return {
            summary: String(textPart.text).trim(),
            ...(postTokens === undefined ? {} : { postTokens }),
            ...(typeof info.id === 'string' ? { summaryMessageId: info.id } : {}),
        };
    }
    return undefined;
}
