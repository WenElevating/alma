/**
 * 统一子代理门面：从线程的 activePath 主助手消息提取子代理工具调用、选择对应适配器、
 * 序列化为两端一致的 snake_case JSON，并处理详情与控制命令。
 */
import { extractSubagentResultText, isSubagentLaunchReceipt, subagentToolCategory } from '../../mobile-gateway/src/zcode-acp/subagents.ts';
import {
    SubagentServiceError,
    type ParentToolCallInfo,
    type SubagentListResult,
    type SubagentNodeInfo,
    type SubagentRunDetail,
    type SubagentSourceAdapter,
} from './types';
import { isAsyncRunningPart } from './zcodeSource';

export interface ThreadContext {
    threadId: string;
    providerId: string;
    model: string;
    isGenerating: boolean;
    thread: Record<string, unknown>;
    /** 已按 activePath 过滤后的主会话消息行（排除 parent_tool_call_id 非空的子代理行）。 */
    messages: Array<{ message?: { parts?: Array<Record<string, unknown>> } | Record<string, unknown>; timestamp?: string | number }>;
}

export interface SubagentServiceDeps {
    adapters: SubagentSourceAdapter[];
    loadThread: (threadId: string) => ThreadContext | null | undefined;
    now?: () => number;
}

const MAX_NODES = 200;

/** 与桌面 artIsSubagentCall 对齐：Task/Agent/subagent，或 input 含 subagent_type + prompt。 */
export function isSubagentToolPart(part: Record<string, unknown>): boolean {
    const type = typeof part.type === 'string' ? part.type : '';
    if (type !== 'dynamic-tool' && !type.startsWith('tool-')) return false;
    const name = (typeof part.toolName === 'string' && part.toolName) || (type.startsWith('tool-') ? type.slice(5) : '') || '';
    if (name === 'Task' || name === 'Agent' || name.toLowerCase() === 'subagent') return true;
    if (['Write', 'Edit', 'MultiEdit', 'apply_patch', 'Bash', 'Read'].includes(name)) return false;
    const input = inputObj(part.input);
    const kind = typeof input.subagent_type === 'string' ? input.subagent_type : '';
    return kind !== '' && input.prompt !== undefined && input.prompt !== null;
}

function inputObj(input: unknown): Record<string, unknown> {
    if (input && typeof input === 'object' && !Array.isArray(input)) {
        const o = input as Record<string, unknown>;
        if (o.args && typeof o.args === 'object' && !Array.isArray(o.args)) return o.args as Record<string, unknown>;
        return o;
    }
    if (typeof input === 'string') {
        try {
            return inputObj(JSON.parse(input));
        } catch {
            return {};
        }
    }
    return {};
}

function extractLabel(input: Record<string, unknown>): string {
    for (const k of ['description', 'title', 'task', 'prompt']) {
        if (typeof input[k] === 'string' && (input[k] as string).trim()) return (input[k] as string).replace(/\s+/g, ' ').trim().slice(0, 200);
    }
    return '';
}

function partTimestamp(part: Record<string, unknown>, fallback: number): number {
    const n = typeof part.executionStartedAt === 'number' ? part.executionStartedAt : 0;
    if (n > 0) return n;
    return fallback;
}

export class SubagentService {
    readonly #deps: SubagentServiceDeps;
    readonly #now: () => number;
    /** 短 TTL 列表缓存（仅列表；详情不缓存以保证控制后立即可见最新结果）。 */
    readonly #listCache = new Map<string, { at: number; value: SubagentListResult }>();

    constructor(deps: SubagentServiceDeps) {
        this.#deps = deps;
        this.#now = deps.now ?? Date.now;
    }

    #pickAdapters(ctx: ThreadContext): SubagentSourceAdapter[] {
        return this.#deps.adapters.filter(a => a.matches({ providerId: ctx.providerId, model: ctx.model, thread: ctx.thread }));
    }

    /** 从 activePath 主助手消息提取所有子代理工具调用（内联子 parts 按父 toolCallId 归组）。 */
    #extractToolCalls(ctx: ThreadContext): ParentToolCallInfo[] {
        const out: ParentToolCallInfo[] = [];
        const rowFallbackMs = (t: string | number | undefined) => {
            if (typeof t === 'number') return t;
            if (typeof t === 'string') {
                const ms = Date.parse(t);
                return Number.isFinite(ms) ? ms : 0;
            }
            return 0;
        };
        for (const row of ctx.messages) {
            const m = row.message;
            if (!m || typeof m !== 'object') continue;
            const parts = (m as { parts?: Array<Record<string, unknown>> }).parts;
            if (!Array.isArray(parts)) continue;
            // 行内 parentToolCallId 非空的子 part 先按父 id 聚合（兼容跨消息内联子 part 的情况）
            const baseMs = rowFallbackMs(row.timestamp);
            for (const part of parts) {
                if (!isSubagentToolPart(part)) continue;
                const toolCallId = typeof part.toolCallId === 'string' ? part.toolCallId : '';
                if (!toolCallId) continue;
                const input = inputObj(part.input);
                const inlineChildren = parts.filter(p => typeof p.parentToolCallId === 'string' && p.parentToolCallId === toolCallId);
                const state = typeof part.state === 'string' ? part.state : '';
                out.push({
                    toolCallId,
                    toolName: typeof part.toolName === 'string' && part.toolName ? part.toolName : typeof part.type === 'string' ? part.type.slice(5) : '',
                    label: extractLabel(input),
                    ...(typeof input.prompt === 'string' ? { prompt: input.prompt } : {}),
                    ...(typeof input.subagent_type === 'string' ? { subagentType: input.subagent_type } : {}),
                    state,
                    ...(typeof part.errorText === 'string' && part.errorText !== '' ? { errorText: part.errorText } : {}),
                    ...(part.output !== undefined ? { output: part.output } : {}),
                    asyncLaunched: part.asyncAgentLaunched === true,
                    createdAt: partTimestamp(part, baseMs),
                    inlineChildren,
                });
            }
        }
        return out;
    }

    /** 按 childSessionId / toolCallId 查找本线程的子代理（跨来源）。 */
    async findNode(threadId: string, subagentId: string): Promise<{ ctx: ThreadContext; source: SubagentSourceAdapter; node: SubagentNodeInfo }> {
        const ctx = this.#deps.loadThread(threadId);
        if (!ctx) throw new SubagentServiceError(404, 'THREAD_NOT_FOUND', 'Thread not found');
        const sources = this.#pickAdapters(ctx);
        for (const source of sources) {
            const res = await source.list(this.#sourceCtx(ctx));
            const hit = res.nodes.find(
                n =>
                    n.id === subagentId ||
                    (n.toolCallId !== undefined && n.toolCallId === subagentId) ||
                    n.agentId === subagentId ||
                    (n.toolCallIds?.includes(subagentId) ?? false)
            );
            if (hit) return { ctx, source, node: hit };
        }
        // 有些节点刚产生还没进 list（如内联子工具刚返回但工具行还在）：用 toolCallId 合成临时节点兜底给 detail
        for (const source of sources) {
            const sc = this.#sourceCtx(ctx);
            const part = sc.toolCalls.find(p => p.toolCallId === subagentId);
            if (!part) continue;
            const synthetic: SubagentNodeInfo = {
                id: part.toolCallId,
                toolCallId: part.toolCallId,
                parentSessionId: threadId,
                label: part.label || 'Subagent',
                ...(part.prompt ? { prompt: part.prompt } : {}),
                agentType: 'generic',
                profileName: part.subagentType || 'subagent',
                outcome: part.state === 'output-error' ? 'failed' : part.state === 'output-available' ? 'success' : 'running',
                running: part.state === 'input-available' || part.state === 'input-streaming',
                canPrompt: false,
                canInterrupt: false,
                createdAt: part.createdAt || this.#now(),
                hasChildren: part.inlineChildren.length > 0,
                depth: 1,
                kind: source.kind,
            };
            return { ctx, source, node: synthetic };
        }
        throw new SubagentServiceError(404, 'SUBAGENT_NOT_FOUND', 'Subagent not found in this thread');
    }

    #sourceCtx(ctx: ThreadContext) {
        return { threadId: ctx.threadId, thread: ctx.thread, toolCalls: this.#extractToolCalls(ctx), isGenerating: ctx.isGenerating };
    }

    async listTree(threadId: string, force = false): Promise<Record<string, unknown>> {
        const now = this.#now();
        const cached = this.#listCache.get(threadId);
        if (!force && cached && now - cached.at < 1500) {
            return this.#toTreeWire(cached.value);
        }
        const ctx = this.#deps.loadThread(threadId);
        if (!ctx) throw new SubagentServiceError(404, 'THREAD_NOT_FOUND', 'Thread not found');
        const sources = this.#pickAdapters(ctx);
        const merged: SubagentNodeInfo[] = [];
        let counted = sources.length > 0;
        for (const source of sources) {
            try {
                const res = await source.list(this.#sourceCtx(ctx));
                for (const n of res.nodes) {
                    // 跨来源按 id / toolCallId 去重
                    if (merged.some(m => m.id === n.id || (m.toolCallId && n.toolCallId && m.toolCallId === n.toolCallId))) continue;
                    merged.push(n);
                }
            } catch {
                counted = false;
            }
        }
        // 若主助手消息里发现了子代理工具调用，但适配器没返回（例如 toolCallId 为空等极端情况），直接补齐卡片行
        if (sources.length === 0) {
            const sc = this.#sourceCtx(ctx);
            for (const p of sc.toolCalls) {
                merged.push({
                    id: p.toolCallId,
                    toolCallId: p.toolCallId,
                    parentSessionId: threadId,
                    label: p.label || 'Subagent',
                    ...(p.prompt ? { prompt: p.prompt } : {}),
                    agentType: 'generic',
                    outcome: p.state === 'output-error' ? 'failed' : 'success',
                    running: false,
                    canPrompt: false,
                    canInterrupt: false,
                    createdAt: p.createdAt || now,
                    hasChildren: false,
                    depth: 1,
                    kind: 'acp',
                });
            }
        }

        const truncated = merged.length > MAX_NODES;
        const limited = merged.slice(0, MAX_NODES);
        // 树形字段：本期 sources 返回的都是根会话的直接子代理（depth=1）；内置/ACP 扁平展示符合清单原型。
        const value: SubagentListResult = { counted: sources.length === 0 ? true : counted, nodes: limited, truncated };
        if (this.#listCache.size >= 128) this.#listCache.delete(this.#listCache.keys().next().value as string);
        this.#listCache.set(threadId, { at: now, value });
        return this.#toTreeWire(value);
    }

    #toTreeWire(value: SubagentListResult): Record<string, unknown> {
        const truncated = value.truncated === true || value.nodes.length >= MAX_NODES;
        return {
            counted: value.counted,
            root_session_id: '',
            nodes: value.nodes.map(n => nodeToWire(n)),
            ...(truncated ? { truncated: true } : {}),
            read_at: this.#now(),
        };
    }

    async getDetail(threadId: string, subagentId: string): Promise<Record<string, unknown>> {
        const { ctx, source, node } = await this.findNode(threadId, subagentId);
        let detail: SubagentRunDetail;
        if (source.detail) {
            detail = await source.detail(this.#sourceCtx(ctx), node);
        } else {
            detail = {
                node,
                prompt: node.prompt || '',
                result: node.summary || '',
                steps: [],
                truncated: false,
                revision: this.#now(),
                readAt: this.#now(),
            };
        }
        return detailToWire(detail);
    }

    async prompt(threadId: string, subagentId: string, text: string, mode: string): Promise<{ accepted: boolean }> {
        if (typeof text !== 'string' || text.trim() === '') throw new SubagentServiceError(400, 'INVALID_REQUEST', 'text is required');
        const { ctx, source, node } = await this.findNode(threadId, subagentId);
        if (!node.canPrompt || !source.prompt) {
            throw new SubagentServiceError(409, 'SUBAGENT_READ_ONLY', 'This subagent does not accept user messages');
        }
        const res = await source.prompt(this.#sourceCtx(ctx), node, text, mode === 'steer');
        if (!res.ok) throw new SubagentServiceError(409, 'SUBAGENT_NOT_RUNNING', res.reason || 'Subagent is no longer running');
        this.#listCache.delete(threadId);
        return { accepted: true };
    }

    async interrupt(threadId: string, subagentId: string): Promise<{ accepted: boolean; cancelled: boolean; reason?: string }> {
        const { ctx, source, node } = await this.findNode(threadId, subagentId);
        if (!node.canInterrupt || !source.interrupt) {
            throw new SubagentServiceError(409, 'SUBAGENT_CANNOT_INTERRUPT', 'This subagent is not running or cannot be stopped');
        }
        const res = await source.interrupt(this.#sourceCtx(ctx), node);
        this.#listCache.delete(threadId);
        return { accepted: res.ok, cancelled: res.ok, ...(res.reason ? { reason: res.reason } : {}) };
    }
}

/** 序列化节点为线上 JSON（全 snake_case，字段有值才给，canPrompt/canInterrupt 始终显式给出）。 */
export function nodeToWire(n: SubagentNodeInfo): Record<string, unknown> {
    const promptSummary = n.prompt ? n.prompt.slice(0, 8000) : undefined;
    const summary = n.summary ? n.summary.slice(0, 2000) : undefined;
    const settledMs = !n.running && n.settledMs !== undefined ? n.settledMs : undefined;
    return {
        session_id: n.id,
        parent_session_id: n.parentSessionId,
        label: n.label.slice(0, 200),
        mode: n.canPrompt ? 'continuable' : 'one-shot',
        agent_type: n.agentType || 'generic',
        running: n.running,
        settled: !n.running && n.outcome === 'success',
        created_at: n.createdAt,
        ...(settledMs !== undefined ? { settled_ms: settledMs } : {}),
        ...(n.running && n.activeSince !== undefined ? { active_since: n.activeSince } : {}),
        ...(n.tokens !== undefined && n.tokens > 0 ? { tokens: n.tokens } : {}),
        has_children: n.hasChildren,
        depth: n.depth || 1,
        can_prompt: n.canPrompt,
        can_interrupt: n.canInterrupt,
        outcome: n.outcome,
        kind: n.kind,
        ...(n.toolCallId ? { tool_call_id: n.toolCallId } : {}),
        ...(n.agentId ? { agent_id: n.agentId } : {}),
        ...(n.childSessionId ? { child_session_id: n.childSessionId } : {}),
        ...(n.profileName ? { subagent_type: n.profileName } : {}),
        ...(promptSummary ? { prompt_summary: promptSummary } : {}),
        ...(summary ? { result_summary: summary } : {}),
        ...(n.taskId ? { task_id: n.taskId } : {}),
    };
}

export function detailToWire(d: SubagentRunDetail): Record<string, unknown> {
    return {
        node: nodeToWire(d.node),
        prompt: (d.prompt || '').slice(0, 8000),
        result: (d.result || '').slice(0, 32000),
        ...(d.error ? { error: d.error.slice(0, 2000) } : {}),
        steps: d.steps.slice(0, 300).map(s => ({
            id: s.id,
            kind: s.kind,
            ...(s.text !== undefined ? { text: s.text } : {}),
            ...(s.toolCallId ? { tool_call_id: s.toolCallId } : {}),
            ...(s.name ? { name: s.name } : {}),
            ...(s.category ? { category: s.category } : {}),
            ...(s.detail ? { detail: s.detail } : {}),
            ...(s.state ? { state: s.state } : {}),
            ...(s.outputText !== undefined ? { output_text: s.outputText } : {}),
            ...(s.truncated ? { truncated: true } : {}),
        })),
        truncated: d.truncated,
        revision: d.revision,
        read_at: d.readAt,
    };
}

export { extractSubagentResultText, isSubagentLaunchReceipt, isAsyncRunningPart, subagentToolCategory };
