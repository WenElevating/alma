/**
 * ZCode 子代理适配器。
 *
 * 数据源策略：
 * - 清单与过程统一以本地持久层（metadata.json + ZCode sqlite 只读 + output.txt）为准——
 *   无论 ACP bridge 进程在 Go 还是 Node、是否活跃、Alma 是否重启过，结果一致且不依赖模型在线。
 * - 若该线程在 Node 侧恰好有活跃 ACP 连接且能连到持有子代理的 bridge，停止时优先走它；
 *   否则尝试通过内部桥接询问 Go 侧持有的 ACP 会话（zcode-acp 的 bridge 通常由 Go acphost 持有）。
 * - 子会话只读：canPrompt 恒为 false（ZCode session/send 对子会话硬拒绝 -32010）。
 */
import {
    extractSubagentResultText,
    isSubagentLaunchReceipt,
    metadataOutcome,
    subagentToolCategory,
    type ZcodeSubagentRunMetadata,
} from '../../mobile-gateway/src/zcode-acp/subagents.ts';
import type { ZcodeColdStore } from './zcodeColdStore';
import type { ParentToolCallInfo, SubagentListResult, SubagentNodeInfo, SubagentRunDetail, SubagentSourceAdapter, SubagentSourceContext } from './types';

function mapProfileToAgentType(profile: string): string {
    const lower = profile.toLowerCase();
    if (/explor|scout|search/.test(lower)) return 'explore';
    if (/review|audit|inspect/.test(lower)) return 'reviewer';
    if (/executor|general|implement|coder|build|fix|test|developer/.test(lower)) return 'executor';
    return 'generic';
}

/** 通过注入的 Go/Node 桥接对持有子代理的 ACP 会话发送 extMethod；不可达返回 null。 */
export type ZcodeLiveCancel = (threadId: string, taskId: string) => Promise<{ supported: boolean; cancelled: boolean; reason?: string } | null>;

export interface ZcodeSourceDeps {
    store: ZcodeColdStore;
    /** 线程对应的底层 ZCode 父会话 id（agentBinding.sessionId）。 */
    resolveZcodeSessionId: (thread: Record<string, unknown>) => string;
    liveCancel?: ZcodeLiveCancel;
    /** 测试注入的 now。 */
    now?: () => number;
}

function nonEmpty(s: unknown): string {
    return typeof s === 'string' ? s.trim() : '';
}

/** 判断一个 Agent 调用 part 是否处于后台异步未收尾状态。 */
export function isAsyncRunningPart(part: ParentToolCallInfo): boolean {
    if (part.asyncLaunched) return true;
    const outText = extractSubagentResultText(part.output);
    if (isSubagentLaunchReceipt(outText) || (typeof part.output === 'string' && isSubagentLaunchReceipt(part.output))) return true;
    const state = part.state;
    return state === 'input-streaming' || state === 'input-available';
}

export function foldInlineChildren(children: Array<Record<string, unknown>>): { steps: SubagentRunDetail['steps']; runningCount: number } {
    const steps: SubagentRunDetail['steps'] = [];
    let runningCount = 0;
    for (let i = 0; i < children.length; i++) {
        const p = children[i]!;
        const type = typeof p.type === 'string' ? p.type : '';
        const text = typeof p.text === 'string' ? p.text.trim() : '';
        if (type === 'text' || type === 'reasoning') {
            if (!text) continue;
            steps.push({ id: `${i}-${type}`, kind: type === 'reasoning' ? 'reasoning' : 'text', text });
            continue;
        }
        const isTool = type === 'dynamic-tool' || type.startsWith('tool-');
        if (!isTool) continue;
        const name = (typeof p.toolName === 'string' && p.toolName) || type.slice(5) || 'Tool';
        const state = typeof p.state === 'string' ? p.state : '';
        const mapped: 'running' | 'done' | 'failed' =
            state === 'output-error' || state === 'permission-denied' ? 'failed' : state === 'output-available' ? 'done' : 'running';
        if (mapped === 'running') runningCount += 1;
        const output =
            typeof p.output === 'string'
                ? p.output
                : extractSubagentResultText(p.output) || (p.output !== undefined && p.output !== null ? JSON.stringify(p.output) : '');
        const inputObj = (p.input && typeof p.input === 'object' ? (p.input as Record<string, unknown>) : {}) as Record<string, unknown>;
        const detail = nonEmpty(inputObj.description) || nonEmpty(inputObj.file_path) || nonEmpty(inputObj.pattern) || nonEmpty(inputObj.command).slice(0, 160);
        steps.push({
            id: (typeof p.toolCallId === 'string' && p.toolCallId) || `tool-${i}`,
            kind: 'tool',
            ...(typeof p.toolCallId === 'string' ? { toolCallId: p.toolCallId } : {}),
            name,
            category: subagentToolCategory(name),
            detail: detail.slice(0, 160),
            state: mapped,
            ...(output ? { outputText: output.length > 4000 ? `${output.slice(0, 4000)}…` : output } : {}),
            truncated: output.length > 4000,
        });
    }
    return { steps, runningCount };
}

export class ZcodeSubagentSource implements SubagentSourceAdapter {
    readonly kind = 'zcode' as const;
    readonly #deps: ZcodeSourceDeps;
    readonly #now: () => number;

    constructor(deps: ZcodeSourceDeps) {
        this.#deps = deps;
        this.#now = deps.now ?? Date.now;
    }

    matches(ctx: { providerId: string; model: string }): boolean {
        const provider = ctx.providerId || '';
        const model = ctx.model || '';
        const haystack = `${provider} ${model}`.toLowerCase();
        return haystack.includes('zcode-acp') || haystack.includes('zcode');
    }

    /** 匹配一个父工具调用对应的子代理 metadata（优先精确 toolCallId，其次按 childSessionId / agentId 推导）。 */

    async list(ctx: SubagentSourceContext): Promise<SubagentListResult> {
        const threadObj = ctx.thread ?? {};
        const zcodeSessionId = this.#deps.resolveZcodeSessionId(threadObj);
        if (!zcodeSessionId) return { counted: true, nodes: [] };
        const metas = this.#deps.store.listRunMetadata(zcodeSessionId);
        const now = this.#now();

        const nodesFromMeta = new Map<string, SubagentNodeInfo>();
        for (const meta of metas) {
            const outcome = metadataOutcome(meta, false, now);
            nodesFromMeta.set(meta.agentId, this.#nodeFromMeta(zcodeSessionId, meta, outcome, outcome === 'running', now));
        }

        // 每个子代理节点只入清单一次；toolCallId 优先记录该节点对应的工具调用 id（供父会话卡片行反查）。
        const result: SubagentNodeInfo[] = [];
        const seenNodeIds = new Set<string>();
        const addNode = (node: SubagentNodeInfo, part?: ParentToolCallInfo): void => {
            if (seenNodeIds.has(node.id)) return;
            seenNodeIds.add(node.id);
            if (part && !node.toolCallId) node.toolCallId = part.toolCallId;
            if (part && !node.prompt && part.prompt) node.prompt = part.prompt;
            result.push(node);
        };

        const allLinks = this.#deps.store.readAgentToolLinks(zcodeSessionId);
        const linksByTool = new Map(allLinks.map(l => [l.toolCallId, l.agentId]));
        const toolIdsByAgent = new Map<string, string[]>();
        for (const l of allLinks) {
            const arr = toolIdsByAgent.get(l.agentId) ?? [];
            arr.push(l.toolCallId);
            toolIdsByAgent.set(l.agentId, arr);
        }
        for (const node of nodesFromMeta.values()) {
            node.toolCallIds = toolIdsByAgent.get(node.agentId || '') ?? (node.toolCallId ? [node.toolCallId] : []);
        }
        for (const part of ctx.toolCalls) {
            const linkedAgent = linksByTool.get(part.toolCallId);
            const direct = linkedAgent ? metas.find(m => m.agentId === linkedAgent) : metas.find(m => m.parentToolUseId === part.toolCallId);
            if (direct) {
                const node = nodesFromMeta.get(direct.agentId)!;
                // 对直接对应的工具行，卡片上的 toolCallId 优先是这次调用的 id（若该节点已被更新到更新的调用则保留原值以免反查丢失，
                // 反查端同时按 agent_id 匹配，因此两条路径都能命中）。
                addNode(node, part);
                continue;
            }
            const agentIdFromChildren = this.#agentIdFromChildren(part.inlineChildren);
            const inferred = agentIdFromChildren ? nodesFromMeta.get(agentIdFromChildren) : undefined;
            if (inferred) {
                addNode(inferred, part);
                continue;
            }
            // 工具刚创建、子代理还没写出 metadata.json：占位节点呈现（子代理行 id 暂用 toolCallId）。
            const outcome = this.#outcomeOfUnmatchedPart(part, ctx.isGenerating);
            addNode({
                id: part.toolCallId,
                toolCallId: part.toolCallId,
                parentSessionId: ctx.threadId,
                label: part.label || 'Subagent',
                ...(part.prompt ? { prompt: part.prompt } : {}),
                agentType: mapProfileToAgentType(part.subagentType || 'subagent'),
                profileName: part.subagentType || 'subagent',
                outcome,
                running: outcome === 'running',
                canPrompt: false,
                canInterrupt: false,
                createdAt: part.createdAt || now,
                ...(outcome === 'running' ? { activeSince: part.createdAt || now } : {}),
                hasChildren: part.inlineChildren.length > 0,
                depth: 1,
                kind: 'zcode',
            });
        }

        // 补充更早历史里的子代理（父工具行不在当前消息窗口内）：它们也属于这个线程。
        for (const meta of metas) {
            addNode(nodesFromMeta.get(meta.agentId)!);
        }

        // 稳定排序：运行中在前，其余按创建时间倒序。
        result.sort((a, b) => (a.running !== b.running ? (a.running ? -1 : 1) : b.createdAt - a.createdAt));
        return { counted: true, nodes: result, revision: now };
    }

    #agentIdFromChildren(children: Array<Record<string, unknown>>): string | undefined {
        for (const p of children) {
            const id = typeof p.toolCallId === 'string' ? p.toolCallId : '';
            if (!id.startsWith('tool_subagent_')) continue;
            const rest = id.slice('tool_subagent_'.length);
            // agentId 形如 agent_<uuid>，childToolCallId 通常以 call_ 开头；找 _call_ 边界。
            const marker = rest.lastIndexOf('_call_');
            if (marker > 0) return rest.slice(0, marker);
            const parts = rest.split('_');
            // 兜底：agent_ + uuid(5 段)
            if (parts.length > 5 && parts[0] === 'agent') return parts.slice(0, 6).join('_');
        }
        return undefined;
    }

    #outcomeOfUnmatchedPart(part: ParentToolCallInfo, isGenerating: boolean): 'running' | 'success' | 'failed' | 'cancelled' | 'lost' {
        if (part.state === 'output-error' || part.state === 'permission-denied') return 'failed';
        if (isAsyncRunningPart(part)) return isGenerating || part.asyncLaunched ? 'running' : 'lost';
        return 'success';
    }

    #nodeFromMeta(
        parentSessionId: string,
        meta: ZcodeSubagentRunMetadata,
        outcome: SubagentNodeInfo['outcome'],
        running: boolean,
        now: number
    ): SubagentNodeInfo {
        const cs = meta.childSessionId || `sess_subagent_${meta.agentId}`;
        const summary = meta.status === 'failed' && meta.error ? meta.error : undefined;
        return {
            id: cs,
            ...(meta.parentToolUseId ? { toolCallId: meta.parentToolUseId } : {}),
            agentId: meta.agentId,
            childSessionId: cs,
            parentSessionId,
            label: meta.description || meta.prompt?.split('\n')[0]?.slice(0, 120) || 'Subagent',
            ...(meta.prompt ? { prompt: meta.prompt } : {}),
            ...(summary ? { summary } : {}),
            agentType: mapProfileToAgentType(meta.profileId || 'subagent'),
            profileName: meta.profileId || 'subagent',
            outcome,
            running,
            canPrompt: false,
            canInterrupt: running,
            createdAt: meta.createdAt ?? meta.updatedAt ?? now,
            ...(meta.updatedAt !== undefined ? { activeSince: meta.updatedAt } : {}),
            ...(meta.completedAt !== undefined
                ? { endedAt: meta.completedAt, settledMs: meta.totalDurationMs ?? Math.max(0, meta.completedAt - (meta.createdAt ?? meta.completedAt)) }
                : {}),
            ...(meta.totalTokens !== undefined ? { tokens: meta.totalTokens } : {}),
            hasChildren: false,
            depth: 1,
            kind: 'zcode',
        };
    }

    async detail(ctx: SubagentSourceContext, node: SubagentNodeInfo): Promise<SubagentRunDetail> {
        const threadObj = ctx.thread ?? {};
        const zcodeSessionId = this.#deps.resolveZcodeSessionId(threadObj);
        const metas = this.#deps.store.listRunMetadata(zcodeSessionId);
        const meta =
            metas.find(m => m.childSessionId === node.id || m.agentId === node.agentId) ??
            (node.agentId ? metas.find(m => m.agentId === node.agentId) : undefined);
        const parentCall = ctx.toolCalls.find(p => p.toolCallId === node.toolCallId || p.toolCallId === meta?.parentToolUseId);

        let result = '';
        let error = '';
        let steps: SubagentRunDetail['steps'] = [];
        let truncated = false;
        const childSessionId = node.childSessionId || node.id;
        const folded = await this.#deps.store.readTranscript(childSessionId);
        if (folded) {
            steps = folded.steps;
            result = folded.result;
            error = folded.error;
            truncated = folded.truncated;
        }
        // 持久消息可能滞后于 output.txt（刚落盘的最终报告）；若 message 折叠没拿到结论则读 output.txt。
        if (meta && result === '') {
            const outputFile = this.#deps.store.readOutputText(meta);
            if (outputFile) result = outputFile;
        }
        if (meta && error === '' && meta.status === 'failed' && meta.error) error = meta.error;
        if (parentCall && parentCall.state === 'output-error') {
            // 只有明确的失败状态才当失败（忽略 ZCode ACP 偶发残留的 errorText 字段）。
            error = error || parentCall.errorText || '';
        }
        if (steps.length === 0 && parentCall && parentCall.inlineChildren.length > 0) {
            const inline = foldInlineChildren(parentCall.inlineChildren);
            steps = inline.steps;
        }

        const now = this.#now();
        const fresh = meta ? metadataOutcome(meta, false, now) : node.outcome;
        const outcome: SubagentNodeInfo['outcome'] = fresh !== 'lost' ? fresh : result !== '' ? 'success' : 'lost';
        const running = outcome === 'running';
        const updatedNode: SubagentNodeInfo = {
            ...node,
            outcome,
            running,
            canPrompt: false,
            canInterrupt: running && Boolean(node.agentId || meta?.agentId),
            ...(result ? { summary: result.slice(0, 2000) } : {}),
        };
        const prompt = (meta?.prompt || node.prompt || parentCall?.prompt || '').slice(0, 8000);
        return {
            node: updatedNode,
            prompt,
            result,
            ...(error && outcome === 'failed' ? { error: error.slice(0, 2000) } : {}),
            steps,
            truncated,
            revision: meta?.updatedAt ?? now,
            readAt: now,
        };
    }

    async interrupt(ctx: SubagentSourceContext, node: SubagentNodeInfo): Promise<{ ok: boolean; reason?: string }> {
        const taskId = node.agentId || (node.id.startsWith('sess_subagent_') ? node.id.slice('sess_subagent_'.length) : '');
        if (!taskId) return { ok: false, reason: 'missing_agent_id' };
        const cancel = this.#deps.liveCancel;
        if (!cancel) return { ok: false, reason: 'no_live_session' };
        const outcome = await cancel(ctx.threadId, taskId);
        if (!outcome || !outcome.supported) return { ok: false, reason: 'not_running' };
        return outcome.cancelled || outcome.reason === undefined
            ? { ok: outcome.cancelled, ...(outcome.reason ? { reason: outcome.reason } : {}) }
            : { ok: true };
    }
}
