/**
 * Alma 内置 `Task` 子代理适配器（非 ACP 的普通对话子代理）。
 *
 * 数据源：行级 `parent_tool_call_id` 非空的 `chat_messages` 子代理 transcript 行、
 * 内存中的实时 `subagentAccumulators`（与 `/subagents/live` 同源）与 `taskManager` 任务状态。
 * 控制能力复用 `subagentControl.ts`（运行中 send/stop）。
 */
import { isTaskStatusActive, type TaskRecord } from '../tools/taskManager';
import { extractSubagentResultText, subagentToolCategory } from '../../mobile-gateway/src/zcode-acp/subagents.ts';
import type {
    ParentToolCallInfo,
    SubagentListResult,
    SubagentNodeInfo,
    SubagentRunDetail,
    SubagentSourceAdapter,
    SubagentSourceContext,
    SubagentStep,
} from './types';

export interface BuiltinSubagentDeps {
    /** 持久化的子代理 transcript 行（`parentToolCallId` 列非空）。 */
    listSubagentRows: (threadId: string) => Array<{
        id: string;
        parentToolCallId?: string | null;
        metadata?: Record<string, unknown>;
        message?: { id?: string; parts?: Array<Record<string, unknown>> } | Record<string, unknown>;
        timestamp?: string | number;
    }>;
    /** 实时累加器快照（与 /subagents/live 同形）。 */
    liveSnapshots: (threadId: string) => Array<{ taskId: string; parentToolCallId: string; parts: Array<Record<string, unknown>> }>;
    getTask: (taskId: string) => TaskRecord | undefined;
    listTasks: () => TaskRecord[];
    sendToSubagent: (taskId: string, text: string) => Promise<{ ok: boolean; reason?: string }>;
    stopSubagent: (taskId: string) => Promise<{ ok: boolean; reason?: string }>;
    now?: () => number;
}

export class BuiltinTaskSubagentSource implements SubagentSourceAdapter {
    readonly kind = 'builtin' as const;
    readonly #deps: BuiltinSubagentDeps;

    constructor(deps: BuiltinSubagentDeps) {
        this.#deps = deps;
    }

    matches(ctx: { providerId: string; model: string }): boolean {
        // 内置 Task 出现在非 ACP 线程（普通对话）；为避免与 ACP 的内联 parts 重复，排除 ACP provider。
        const p = (ctx.providerId || '').toLowerCase();
        const m = (ctx.model || '').toLowerCase();
        return !(p.endsWith('-acp') || m.startsWith('zcode-acp:') || p.includes('acp'));
    }

    list(ctx: SubagentSourceContext): Promise<SubagentListResult> {
        return Promise.resolve({ counted: true, nodes: this.#buildNodes(ctx) });
    }

    #buildNodes(ctx: SubagentSourceContext): SubagentNodeInfo[] {
        const now = Date.now();
        const rows = this.#deps.listSubagentRows(ctx.threadId);
        const nodes: SubagentNodeInfo[] = [];
        const seenTask = new Set<string>();

        // 优先以发起调用的工具行为锚点：内置 Task 可能有多次 run（resume 后新 taskId），按 toolCallId 聚合成一个卡片。
        for (const part of ctx.toolCalls) {
            const partRows = rows.filter(r => r.parentToolCallId === part.toolCallId);
            const taskIdsFromRows = partRows.map(r => taskIdOfRow(r)).filter(Boolean) as string[];
            const partTaskId = taskIdFromPart(part);
            const allTaskIds = [...new Set([...taskIdsFromRows, ...(partTaskId ? [partTaskId] : [])])];
            const lastTaskId = allTaskIds[allTaskIds.length - 1];
            const task = lastTaskId ? this.#deps.getTask(lastTaskId) : undefined;
            const activeTask = allTaskIds.map(id => this.#deps.getTask(id)).find(t => t && isTaskStatusActive(t.status));
            const runningTask = activeTask ?? task;
            const taskId = runningTask?.id || lastTaskId;
            if (!taskId && partRows.length === 0) continue;
            const id = taskId || `builtin-${part.toolCallId}`;
            if (seenTask.has(id)) continue;
            seenTask.add(id);

            const running = runningTask ? isTaskStatusActive(runningTask.status) : part.state === 'input-available' && ctx.isGenerating;
            const failed = runningTask?.status === 'failed' || part.state === 'output-error';
            const outcome = failed ? 'failed' : running ? 'running' : 'success';
            const label = runningTask?.description || part.label || 'Subagent';
            const summary = runningTask?.result?.result || runningTask?.result?.error || extractSubagentResultText(part.output);
            const createdAt =
                partRows.length > 0 ? parseTime(partRows[0]!.timestamp) : runningTask ? Date.parse(runningTask.createdAt || '') || part.createdAt || now : now;
            nodes.push({
                id,
                toolCallId: part.toolCallId,
                parentSessionId: ctx.threadId,
                label,
                ...(part.prompt || runningTask?.prompt ? { prompt: part.prompt || runningTask!.prompt } : {}),
                ...(summary ? { summary: summary.slice(0, 2000) } : {}),
                agentType: mapType(runningTask?.subagentType || part.subagentType || 'subagent'),
                profileName: runningTask?.subagentType || part.subagentType || 'subagent',
                outcome,
                running,
                // 只有运行中的内置子代理可以补充消息（subagentControl.sendToSubagent）；已结束的不伪造输入框。
                canPrompt: running,
                canInterrupt: running,
                createdAt: Number.isFinite(createdAt) ? createdAt : now,
                ...(running ? { activeSince: createdAt } : {}),
                ...(taskId ? { taskId } : {}),
                hasChildren: partRows.length > 0,
                depth: 1,
                kind: 'builtin',
            });
        }
        return nodes;
    }

    async detail(ctx: SubagentSourceContext, node: SubagentNodeInfo): Promise<SubagentRunDetail> {
        const liveList = this.#buildNodes(ctx);
        const current = liveList.find(n => n.id === node.id || (node.taskId && n.taskId === node.taskId)) || node;
        const rows = this.#deps.listSubagentRows(ctx.threadId).filter(r => r.parentToolCallId === (node.toolCallId || current.toolCallId));
        const taskId = current.taskId || (current.id.startsWith('builtin-') ? undefined : current.id);

        // 取该子代理最新一次 run 的 transcript（live 快照优先于落盘行）
        const liveSnap = taskId
            ? this.#deps
                  .liveSnapshots(ctx.threadId)
                  .filter(s => s.taskId === taskId)
                  .at(-1)
            : undefined;
        const lastRow = [...rows].reverse().find(r => !taskId || taskIdOfRow(r) === taskId) ?? rows[rows.length - 1];
        let parts: Array<Record<string, unknown>> = [];
        if (liveSnap && liveSnap.parts.length > 0) parts = liveSnap.parts;
        else if (lastRow?.message && typeof lastRow.message === 'object' && Array.isArray((lastRow.message as { parts?: unknown }).parts)) {
            parts = (lastRow.message as { parts: Array<Record<string, unknown>> }).parts;
        }

        const steps: SubagentStep[] = [];
        let textResult = '';
        for (let i = 0; i < parts.length; i++) {
            const p = parts[i]!;
            const type = typeof p.type === 'string' ? p.type : '';
            if (type === 'text') {
                const text = typeof p.text === 'string' ? p.text.trim() : '';
                if (text) {
                    textResult = text;
                    steps.push({ id: `p-${i}`, kind: 'text', text: (p.text as string).slice(0, 8000) });
                }
            } else if (type === 'reasoning') {
                const text = typeof p.text === 'string' ? p.text.trim() : '';
                if (text) steps.push({ id: `p-${i}`, kind: 'reasoning', text: (p.text as string).slice(0, 4000) });
            } else if (type === 'dynamic-tool' || type.startsWith('tool-')) {
                const name = (typeof p.toolName === 'string' && p.toolName) || type.slice(5) || 'Tool';
                const st = typeof p.state === 'string' ? p.state : '';
                const state = st === 'output-error' ? 'failed' : st === 'output-available' ? 'done' : 'running';
                const out = typeof p.output === 'string' ? p.output : extractSubagentResultText(p.output);
                steps.push({
                    id: (typeof p.toolCallId === 'string' && p.toolCallId) || `p-${i}`,
                    kind: 'tool',
                    name,
                    category: subagentToolCategory(name),
                    detail: '',
                    state,
                    ...(out ? { outputText: out.slice(0, 4000), truncated: out.length > 4000 } : {}),
                });
            }
        }

        const task = taskId ? this.#deps.getTask(taskId) : undefined;
        const result = (task?.result?.result && task.result.result.trim()) || current.summary || textResult;
        const error = task?.result?.error || (!current.running && current.outcome === 'failed' ? textResult : '');
        const now = Date.now();
        return {
            node: current,
            prompt: current.prompt || '',
            result: (result || '').slice(0, 32000),
            ...(error ? { error: error.slice(0, 2000) } : {}),
            steps,
            truncated: false,
            revision: now,
            readAt: now,
        };
    }

    async prompt(ctx: SubagentSourceContext, node: SubagentNodeInfo, text: string, _steer: boolean): Promise<{ ok: boolean; reason?: string }> {
        const taskId = node.taskId || (node.id.startsWith('builtin-') ? '' : node.id);
        if (!taskId) return { ok: false, reason: 'SUBAGENT_NOT_RUNNING' };
        const res = await this.#deps.sendToSubagent(taskId, text);
        if (!res.ok) return { ok: false, reason: 'SUBAGENT_NOT_RUNNING' };
        // 更新本地节点缓存提示（返回后客户端会重新拉取 detail）
        void ctx;
        return { ok: true };
    }

    async interrupt(_ctx: SubagentSourceContext, node: SubagentNodeInfo): Promise<{ ok: boolean; reason?: string }> {
        const taskId = node.taskId || (node.id.startsWith('builtin-') ? '' : node.id);
        if (!taskId) return { ok: false, reason: 'SUBAGENT_NOT_RUNNING' };
        const res = await this.#deps.stopSubagent(taskId);
        if (!res.ok) return { ok: false, reason: 'SUBAGENT_NOT_RUNNING' };
        return { ok: true };
    }
}

function taskIdOfRow(row: { id: string; metadata?: Record<string, unknown> }): string | null {
    const m = row.metadata?.subagentTaskId;
    if (typeof m === 'string' && m) return m;
    // `subagent-<taskId>-<ts>`（taskId 内部可含连字符）
    const base = row.id.includes('--') ? row.id.slice(row.id.lastIndexOf('--') + 2) : row.id;
    if (!base.startsWith('subagent-')) return null;
    const tail = base.slice('subagent-'.length);
    const dash = tail.lastIndexOf('-');
    if (dash <= 0) return null;
    return /^\d+$/u.test(tail.slice(dash + 1)) ? tail.slice(0, dash) : null;
}

function taskIdFromPart(part: ParentToolCallInfo): string | undefined {
    const o = part.output;
    if (o && typeof o === 'object') {
        const obj = o as Record<string, unknown>;
        const id = obj.taskId ?? obj.task_id;
        if (typeof id === 'string' && id) return id;
    }
    return undefined;
}

function parseTime(value: string | number | undefined): number {
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
        const n = Date.parse(value);
        return Number.isFinite(n) ? n : 0;
    }
    return 0;
}

function mapType(raw: string): string {
    const lower = raw.toLowerCase();
    if (/explor|scout|search/.test(lower)) return 'explore';
    if (/review|audit|inspect/.test(lower)) return 'reviewer';
    if (/executor|general|implement|coder|build|fix|test/.test(lower)) return 'executor';
    return 'generic';
}
