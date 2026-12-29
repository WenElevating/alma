/**
 * ZCode 子智能体的纯解析/折叠函数（无 I/O，供 bridge 与 Alma 冷路径共用）。
 *
 * ZCode 的 `Agent`/`Task` 默认后台运行：父会话工具 part 的 `state.output` 只是启动回执
 * （文本 "Async agent launched..." 或含 `status:'async_launched'` 的 JSON），真实过程在
 * `childSessionId` 对应的消息列表里，真实结果在子代理最后一条非空 assistant 文本里。
 * 本文件把这些形状折叠成宿主无关的 `SubagentStep` / 摘要节点字段，客户端不再各自解析。
 */

const MAX_DETAIL_CHARS = 160;
const MAX_LABEL_CHARS = 200;
const MAX_SUMMARY_CHARS = 2000;
const MAX_PROMPT_CHARS = 8000;
const MAX_RESULT_CHARS = 32_000;

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'stopped', 'killed', 'cancelled', 'canceled', 'interrupted', 'lost']);
const BUSY_RUN_STATUSES = new Set(['created', 'resumed', 'running', 'async_launched', 'queued', 'pending', 'in_progress', 'parked']);

function obj(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function num(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 按 UTF-16 截断但不切断代理对。 */
export function clipSubagentText(value: string, limit: number): string {
    if (value.length <= limit) return value;
    const last = value.charCodeAt(limit - 1);
    const end = last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
    return `${value.slice(0, Math.max(0, end))}…`;
}

/** ZCode 时间字段可能是毫秒数或 ISO 字符串，统一成毫秒（缺失返回 undefined）。 */
export function timeMs(value: unknown): number | undefined {
    const n = num(value);
    if (n !== undefined && n > 0) return Math.trunc(n);
    const s = str(value);
    if (s !== '') {
        const parsed = Date.parse(s);
        if (Number.isFinite(parsed)) return parsed;
    }
    const o = obj(value);
    if (Object.keys(o).length > 0) return timeMs(o.created) ?? timeMs(o.completed);
    return undefined;
}

/** 工具名归一为手机类别词表（与 event-projector / process_catalog 对齐）。 */
export function subagentToolCategory(toolName: string): string {
    const lower = toolName.toLowerCase();
    if (lower === 'read') return 'read';
    if (lower === 'read_image') return 'readImage';
    if (lower === 'grep' || lower === 'glob' || lower === 'ls' || lower.endsWith('_inspect')) return 'search';
    if (lower === 'write') return 'write';
    if (lower === 'edit' || lower === 'multiedit' || lower === 'applypatch' || lower === 'apply_patch' || lower === 'notebookedit') return 'edit';
    if (lower === 'bash' || lower === 'powershell' || lower === 'pwsh' || lower.startsWith('terminal_')) return 'commands';
    if (lower === 'web_search' || lower === 'websearch') return 'webSearch';
    if (lower === 'web_fetch' || lower === 'webfetch') return 'webFetch';
    if (lower === 'agent' || lower === 'task' || lower === 'subagent' || lower.startsWith('subagent_')) return 'subagents';
    if (lower === 'todowrite' || lower === 'todo_write' || lower === 'exitplanmode' || lower === 'exit_plan_mode') return 'plan';
    if (lower === 'askuserquestion' || lower === 'ask_user_question') return 'questions';
    return 'tools';
}

const DETAIL_KEYS = ['description', 'file_path', 'filePath', 'path', 'pattern', 'query', 'url', 'command', 'cmd', 'title', 'prompt'] as const;

/** 从工具 input 提取一行参数摘要。 */
export function subagentToolDetail(input: unknown): string {
    const o = obj(input);
    const nested = obj(o.args ?? o.input ?? o.rawInput);
    const source = Object.keys(nested).length > 0 ? nested : o;
    for (const key of DETAIL_KEYS) {
        const value = source[key];
        if (typeof value === 'string' && value.trim() !== '') {
            return clipSubagentText(value.replace(/\s+/gu, ' ').trim(), MAX_DETAIL_CHARS);
        }
    }
    return '';
}

/** 工具输出归一为可读纯文本（支持字符串、内容块数组、{content:...} 包装）。 */
export function subagentContentText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
        return value
            .map(item => subagentContentText(item))
            .filter(part => part !== '')
            .join('\n');
    }
    if (value !== null && typeof value === 'object') {
        const o = value as Record<string, unknown>;
        if (typeof o.text === 'string') return o.text;
        if (o.content !== undefined) return subagentContentText(o.content);
        if (typeof o.output === 'string') return o.output;
        try {
            return JSON.stringify(value);
        } catch {
            return String(value);
        }
    }
    return value === undefined || value === null ? '' : String(value);
}

/** 启动/续跑回执文本（"Async agent launched..." / "...resumed it in the background..."）不应作为结果展示。 */
export function isSubagentLaunchReceipt(text: string): boolean {
    const trimmed = text.trim();
    return (
        /^async agent launched/iu.test(trimmed) ||
        /^agent started in background/iu.test(trimmed) ||
        /^task is still running/iu.test(trimmed) ||
        /resumed it in the background/iu.test(trimmed)
    );
}

function isTaskNotificationText(text: string): boolean {
    return /<task-notification>[\s\S]*<\/task-notification>/iu.test(text) || /^<task-notification>/iu.test(text.trim());
}

/** 从工具 output 提取真实结论文本（过滤启动回执与占位符）。 */
export function extractSubagentResultText(output: unknown): string {
    if (typeof output === 'string') {
        const trimmed = output.trim();
        if (trimmed.startsWith('{')) {
            try {
                const parsed = obj(JSON.parse(trimmed));
                if (str(parsed.status) === 'async_launched' || parsed.isAsync === true) return '';
                const inner = str(parsed.result) || str(parsed.content) || str(parsed.message);
                if (inner !== '') return extractSubagentResultText(inner);
            } catch {
                /* 普通文本 */
            }
        }
        return isSubagentLaunchReceipt(trimmed) ? '' : output;
    }
    const o = obj(output);
    if (Object.keys(o).length > 0) {
        if (str(o.status) === 'async_launched' || o.isAsync === true) return '';
        const direct = str(o.result) || str(o.output);
        if (direct !== '') return extractSubagentResultText(direct);
        if (Array.isArray(o.content)) return extractSubagentResultText(subagentContentText(o.content));
        if (typeof o.content === 'string') return extractSubagentResultText(o.content);
    }
    const text = subagentContentText(output);
    return isSubagentLaunchReceipt(text) ? '' : text;
}

/** 子代理产物元数据文件（~/.zcode/cli/agents/<parent>/<agentId>/metadata.json）的宽松视图。 */
export interface ZcodeSubagentRunMetadata {
    agentId: string;
    childSessionId?: string;
    parentSessionId?: string;
    parentToolUseId?: string;
    profileId?: string;
    description?: string;
    prompt?: string;
    status?: string;
    error?: string;
    createdAt?: number;
    updatedAt?: number;
    completedAt?: number;
    totalDurationMs?: number;
    totalTokens?: number;
    totalToolUseCount?: number;
}

/** 解析 metadata.json 内容（JSON 字符串或对象）；缺 agentId 返回 null。 */
export function parseRunMetadata(value: unknown): ZcodeSubagentRunMetadata | null {
    let raw: unknown = value;
    if (typeof value === 'string') {
        try {
            raw = JSON.parse(value);
        } catch {
            return null;
        }
    }
    const o = obj(raw);
    const agentId = str(o.agentId);
    if (agentId === '') return null;
    return {
        agentId,
        ...(str(o.childSessionId) !== '' ? { childSessionId: str(o.childSessionId) } : {}),
        ...(str(o.parentSessionId) !== '' ? { parentSessionId: str(o.parentSessionId) } : {}),
        ...(str(o.parentToolUseId) !== '' ? { parentToolUseId: str(o.parentToolUseId) } : {}),
        ...(str(o.profileId) !== '' ? { profileId: str(o.profileId) } : {}),
        ...(str(o.description) !== '' ? { description: str(o.description) } : {}),
        ...(str(o.prompt) !== '' ? { prompt: str(o.prompt) } : {}),
        ...(str(o.status) !== '' ? { status: str(o.status) } : {}),
        ...(str(o.error) !== '' ? { error: str(o.error) } : {}),
        ...(timeMs(o.createdAt) !== undefined ? { createdAt: timeMs(o.createdAt) } : {}),
        ...(timeMs(o.updatedAt) !== undefined ? { updatedAt: timeMs(o.updatedAt) } : {}),
        ...(timeMs(o.completedAt) !== undefined ? { completedAt: timeMs(o.completedAt) } : {}),
        ...(num(o.totalDurationMs) !== undefined ? { totalDurationMs: num(o.totalDurationMs) } : {}),
        ...(num(o.totalTokens) !== undefined ? { totalTokens: num(o.totalTokens) } : {}),
        ...(num(o.totalToolUseCount) !== undefined ? { totalToolUseCount: num(o.totalToolUseCount) } : {}),
    };
}

/**
 * 元数据 status → 统一 outcome。
 * `liveConfirmed=false`（没有活跃连接证实）时，running 的记录在 `staleMs`（默认 10 分钟，
 * 与 ZCode 自身的 RUN_STALE_MS 一致）内有过更新仍视为 running，超过则视为 lost（僵尸记录）。
 */
export function metadataOutcome(
    meta: ZcodeSubagentRunMetadata,
    liveConfirmed = true,
    now = Date.now(),
    staleMs = 10 * 60_000
): 'running' | 'success' | 'failed' | 'cancelled' | 'lost' {
    const status = (meta.status ?? '').toLowerCase();
    if (BUSY_RUN_STATUSES.has(status)) {
        if (liveConfirmed) return 'running';
        const last = meta.updatedAt ?? meta.createdAt ?? 0;
        return last > 0 && now - last <= staleMs ? 'running' : 'lost';
    }
    if (status === 'completed') return 'success';
    if (status === 'failed' || status === 'spawn_error' || status === 'timed_out') return 'failed';
    if (status === 'stopped' || status === 'killed' || status === 'cancelled' || status === 'canceled' || status === 'interrupted') return 'cancelled';
    if (TERMINAL_RUN_STATUSES.has(status)) return 'failed';
    const last = meta.updatedAt ?? meta.createdAt ?? 0;
    return last > 0 && now - last <= staleMs ? 'running' : 'lost';
}

/** `session/subagents` 的一条 running/ended 记录。 */
export interface ZcodeCatalogEntry {
    childSessionId: string;
    agentId?: string;
    toolCallId?: string;
    subagentType: string;
    title: string;
    summary?: string;
    startedAt?: number;
    endedAt?: number;
    running: boolean;
    status: string;
}

export interface ParsedSubagentCatalog {
    revision: number;
    childSessionIds: string[];
    entries: ZcodeCatalogEntry[];
}

/** 解析 `session/subagents` 的一次返回（分页循环在外层做，逐步合并）。 */
export function parseSubagentCatalogPage(raw: unknown): ParsedSubagentCatalog & { endedNextCursor?: string; endedTotal: number } {
    const o = obj(raw);
    const entries: ZcodeCatalogEntry[] = [];
    const running = Array.isArray(o.running) ? o.running : [];
    for (const item of running) {
        const r = obj(item);
        const childSessionId = str(r.childSessionId);
        if (childSessionId === '') continue;
        const startedAt = timeMs(r.startedAt);
        entries.push({
            childSessionId,
            ...(str(r.agentId) !== '' ? { agentId: str(r.agentId) } : {}),
            ...(str(r.toolCallId) !== '' ? { toolCallId: str(r.toolCallId) } : {}),
            subagentType: str(r.subagentType) || 'subagent',
            title: str(r.title) || 'Subagent',
            ...(str(r.summary) !== '' ? { summary: str(r.summary) } : {}),
            ...(startedAt !== undefined ? { startedAt } : {}),
            running: true,
            status: str(r.status) || 'running',
        });
    }
    const endedObj = obj(o.ended);
    const items = Array.isArray(endedObj.items) ? endedObj.items : [];
    for (const item of items) {
        const r = obj(item);
        const childSessionId = str(r.childSessionId);
        if (childSessionId === '') continue;
        const startedAt = timeMs(r.startedAt);
        const endedAt = timeMs(r.endedAt);
        entries.push({
            childSessionId,
            ...(str(r.agentId) !== '' ? { agentId: str(r.agentId) } : {}),
            ...(str(r.toolCallId) !== '' ? { toolCallId: str(r.toolCallId) } : {}),
            subagentType: str(r.subagentType) || 'subagent',
            title: str(r.title) || 'Subagent',
            ...(str(r.summary) !== '' ? { summary: str(r.summary) } : {}),
            ...(startedAt !== undefined ? { startedAt } : {}),
            ...(endedAt !== undefined ? { endedAt } : {}),
            running: false,
            status: str(r.status) || 'success',
        });
    }
    const nextCursor = str(endedObj.nextCursor);
    return {
        revision: num(o.revision) ?? 0,
        childSessionIds: Array.isArray(o.childSessionIds) ? o.childSessionIds.map(str).filter(Boolean) : entries.map(e => e.childSessionId),
        entries,
        endedTotal: num(endedObj.total) ?? items.length,
        ...(nextCursor !== '' ? { endedNextCursor: nextCursor } : {}),
    };
}

export type SubagentCatalogOutcome = 'running' | 'success' | 'failed' | 'cancelled' | 'lost';

/** ZCode ended.status → 统一 outcome。 */
export function catalogOutcome(status: string): SubagentCatalogOutcome {
    switch (status) {
        case 'success':
            return 'success';
        case 'cancelled':
            return 'cancelled';
        case 'lost':
            return 'lost';
        case 'failed':
        default:
            return 'failed';
    }
}

export interface SubagentStepView {
    id: string;
    kind: 'reasoning' | 'text' | 'tool';
    text?: string;
    toolCallId?: string;
    name?: string;
    category?: string;
    detail?: string;
    state?: 'running' | 'done' | 'failed';
    outputText?: string;
    truncated?: boolean;
    agentType?: string;
}

export interface FoldedSubagentRun {
    steps: SubagentStepView[];
    result: string;
    error: string;
    truncated: boolean;
    toolCallCount: number;
    lastText: string;
}

function looksLikeHiddenUserMessage(info: Record<string, unknown>): boolean {
    const semantics = obj(info.semantics);
    const origin = str(semantics.origin);
    const kind = str(semantics.kind);
    const uiVisibility = str(semantics.uiVisibility);
    return (
        info.synthetic === true ||
        str(info.visibility) === 'model-only' ||
        origin === 'agent_runtime' ||
        kind === 'compact_summary' ||
        uiVisibility === 'hidden' ||
        info.summary !== undefined
    );
}

/**
 * 把 ZCode 子会话的消息列表（`{info, parts}`）折叠成统一 steps IR。
 *
 * - assistant 的 reasoning/text/tool parts 按顺序输出；同一工具 `callId` 多次出现时更新原位置。
 * - user 消息不进 steps（任务 prompt 由外层单独展示）；但真实 user 注入消息若可见也不作为结论。
 * - `result` 取最后一条非空 assistant 文本（排除启动回执与 task-notification XML）。
 */
export function foldSubagentMessages(messages: unknown, options: { maxSteps?: number; maxOutputChars?: number } = {}): FoldedSubagentRun {
    const maxSteps = Math.max(1, options.maxSteps ?? 300);
    const maxOutputChars = Math.max(64, options.maxOutputChars ?? 4000);
    const list = Array.isArray(messages) ? messages : [];
    // 按创建时间稳定排序（sessionStore.messages 本身有序，这里兜底冷路径查询无序的情况）。
    const ordered = [...list].sort((a, b) => {
        const ta = timeMs(obj(obj(a).info).time) ?? 0;
        const tb = timeMs(obj(obj(b).info).time) ?? 0;
        return ta - tb;
    });

    const steps: SubagentStepView[] = [];
    const toolIndex = new Map<string, number>();
    let lastText = '';
    let lastError = '';
    let toolCallCount = 0;
    let truncated = false;

    for (const raw of ordered) {
        const message = obj(raw);
        const info = obj(message.info);
        const role = str(info.role);
        const parts = Array.isArray(message.parts) ? message.parts : [];
        if (role === 'assistant') {
            const err = obj(info.error);
            const errMsg = str(err.message) || str(obj(err.data).message) || str(err.name);
            if (errMsg !== '') lastError = clipSubagentText(errMsg, 1000);
            const textPieces: string[] = [];
            for (let pi = 0; pi < parts.length; pi++) {
                const part = obj(parts[pi]);
                const type = str(part.type);
                if (type === 'text') {
                    if (part.ignored === true) continue;
                    const text = str(part.text).trim();
                    if (text === '' || isSubagentLaunchReceipt(text) || isTaskNotificationText(text)) continue;
                    textPieces.push(text);
                    if (steps.length >= maxSteps) {
                        truncated = true;
                        continue;
                    }
                    steps.push({ id: str(part.id) || `t${steps.length}`, kind: 'text', text: clipSubagentText(str(part.text), maxOutputChars * 2) });
                } else if (type === 'reasoning') {
                    const text = str(part.text).trim();
                    if (text === '') continue;
                    if (steps.length >= maxSteps) {
                        truncated = true;
                        continue;
                    }
                    steps.push({ id: str(part.id) || `r${steps.length}`, kind: 'reasoning', text: clipSubagentText(str(part.text), maxOutputChars * 2) });
                } else if (type === 'tool') {
                    const callId = str(part.callID) || str(part.toolCallId) || `call_${pi}_${steps.length}`;
                    const name = str(part.tool) || 'Tool';
                    const state = obj(part.state);
                    const status = str(state.status);
                    const mappedState: 'running' | 'done' | 'failed' = status === 'completed' ? 'done' : status === 'error' ? 'failed' : 'running';
                    const rawOutput =
                        status === 'completed'
                            ? str(state.output) || subagentContentText(state.output)
                            : status === 'error'
                              ? str(state.error) || subagentContentText(state.error)
                              : '';
                    const outText = clipSubagentText(rawOutput, maxOutputChars);
                    const detail = subagentToolDetail(state.input);
                    const existingIdx = toolIndex.get(callId);
                    const existing = existingIdx !== undefined ? steps[existingIdx] : undefined;
                    if (existing !== undefined) {
                        existing.state = mappedState;
                        existing.detail = detail || existing.detail || '';
                        if (status === 'completed' || status === 'error') {
                            existing.outputText = outText;
                            existing.truncated = rawOutput.length > maxOutputChars;
                        } else if (outText !== '') {
                            existing.outputText = outText;
                        }
                    } else {
                        if (steps.length >= maxSteps) {
                            truncated = true;
                            continue;
                        }
                        toolCallCount += 1;
                        toolIndex.set(callId, steps.length);
                        const meta = obj(part.metadata);
                        const agentType = str(meta.agentType);
                        steps.push({
                            id: callId,
                            kind: 'tool',
                            toolCallId: callId,
                            name,
                            category: subagentToolCategory(name),
                            detail,
                            state: mappedState,
                            ...(outText !== '' ? { outputText: outText } : {}),
                            truncated: rawOutput.length > maxOutputChars,
                            ...(agentType !== '' ? { agentType } : {}),
                        });
                    }
                }
            }
            if (textPieces.length > 0) lastText = textPieces.join('\n\n');
        } else if (role === 'user' && !looksLikeHiddenUserMessage(info)) {
            // 真实用户补充消息（例如恢复子代理）不是结论，忽略。
            continue;
        }
    }

    const cleanResult = isSubagentLaunchReceipt(lastText) || isTaskNotificationText(lastText) ? '' : clipSubagentText(lastText, MAX_RESULT_CHARS);
    return { steps, result: cleanResult, error: lastError, truncated, toolCallCount, lastText: cleanResult };
}

/** 把 `Agent`/`Task` 工具 part 的 output/metadata 解析出 agentId 与 childSessionId。 */
export function parseAgentLaunchInfo(part: unknown): { agentId?: string; childSessionId?: string } {
    const p = obj(part);
    const state = obj(p.state);
    const meta = obj(p.metadata);
    const stateMeta = obj(state.metadata);
    const findInObj = (o: Record<string, unknown>) => ({
        agentId: str(o.agentId) || undefined,
        childSessionId: str(o.childSessionId) || undefined,
    });
    let agentId: string | undefined = findInObj(stateMeta).agentId ?? findInObj(meta).agentId ?? (str(obj(state.input).agentId) || undefined);
    let childSessionId: string | undefined = findInObj(stateMeta).childSessionId ?? findInObj(meta).childSessionId ?? undefined;

    const rawOutput = str(state.output);
    if (rawOutput !== '') {
        try {
            const parsed = obj(JSON.parse(rawOutput));
            agentId = agentId ?? (str(parsed.agentId) || undefined);
            childSessionId = childSessionId ?? (str(parsed.childSessionId) || undefined);
        } catch {
            const idMatch = /(?:^|\n)\s*agentId:\s*([^\s(]+)/u.exec(rawOutput);
            if (!agentId && idMatch) agentId = idMatch[1];
        }
    }
    if (!childSessionId && agentId) childSessionId = `sess_subagent_${agentId}`;
    return { ...(agentId ? { agentId } : {}), ...(childSessionId ? { childSessionId } : {}) };
}

/** 判断消息 part 是否是一次 `Agent`/`Task` 工具调用。 */
export function isAgentToolPart(part: unknown): boolean {
    const p = obj(part);
    if (p.type !== 'tool' && !str(p.type).startsWith('tool-') && p.type !== 'dynamic-tool') return false;
    const name = str(p.tool) || str(p.toolName);
    if (name === 'Agent' || name === 'Task' || name.toLowerCase() === 'subagent') return true;
    const input = obj(obj(p.state).input ?? p.input);
    return str(input.subagent_type) !== '' && str(input.prompt) !== '' && !['Read', 'Write', 'Edit', 'Bash'].includes(name);
}

export interface AgentCallLink {
    toolCallId: string;
    agentId?: string;
    childSessionId?: string;
    description?: string;
    prompt?: string;
    subagentType?: string;
    runInBackground?: boolean;
}

/** 从 ZCode 父会话消息中提取所有 Agent/Task 工具调用链接（按 callId 去重，后者覆盖前者以保留最新 state）。 */
export function findAgentCallLinks(messages: unknown): AgentCallLink[] {
    const list = Array.isArray(messages) ? messages : [];
    const byCallId = new Map<string, AgentCallLink>();
    for (const raw of list) {
        const message = obj(raw);
        if (str(obj(message.info).role) !== 'assistant') continue;
        const parts = Array.isArray(message.parts) ? message.parts : [];
        for (const part of parts) {
            if (!isAgentToolPart(part)) continue;
            const p = obj(part);
            const callId = str(p.callID) || str(p.toolCallId);
            if (callId === '') continue;
            const state = obj(p.state);
            const input = obj(state.input ?? p.input);
            const launch = parseAgentLaunchInfo(p);
            const prev = byCallId.get(callId);
            const prompt = str(input.prompt);
            const description = str(input.description);
            byCallId.set(callId, {
                toolCallId: callId,
                ...(launch.agentId ? { agentId: launch.agentId } : prev?.agentId ? { agentId: prev.agentId } : {}),
                ...(launch.childSessionId ? { childSessionId: launch.childSessionId } : prev?.childSessionId ? { childSessionId: prev.childSessionId } : {}),
                ...(description || prev?.description ? { description: description || prev!.description! } : {}),
                ...(prompt || prev?.prompt ? { prompt: prompt || prev!.prompt! } : {}),
                ...(str(input.subagent_type) !== ''
                    ? { subagentType: str(input.subagent_type) }
                    : prev?.subagentType
                      ? { subagentType: prev.subagentType }
                      : {}),
                ...(input.run_in_background === true ? { runInBackground: true } : {}),
            });
        }
    }
    return [...byCallId.values()];
}

export interface UnifiedSubagentNodeInput {
    id: string;
    toolCallId?: string;
    childSessionId?: string;
    agentId?: string;
    parentSessionId: string;
    parentToolCallIdForChild?: string;
    depth?: number;
    title?: string;
    label?: string;
    agentType?: string;
    prompt?: string;
    summary?: string;
    outcome: SubagentCatalogOutcome;
    running: boolean;
    /** 原始类型名（如 Explore），下发为 subagent_type 供文案展示。 */
    profileName?: string;
    canPrompt: boolean;
    canInterrupt: boolean;
    createdAt: number;
    activeSince?: number;
    settledMs?: number;
    endedAt?: number;
    tokens?: number;
    hasChildren?: boolean;
    truncated?: boolean;
}

/** 把内部节点视图序列化为两端一致的线上下发 JSON（snake_case，与 mobile.v1 子代理协议兼容）。 */
export function toWireSubagentNode(node: UnifiedSubagentNodeInput): Record<string, unknown> {
    const prompt = node.prompt ? clipSubagentText(node.prompt, MAX_PROMPT_CHARS) : undefined;
    const summary = node.summary ? clipSubagentText(node.summary, MAX_SUMMARY_CHARS) : undefined;
    const label = (node.label || node.title || '').trim();
    const activeSince = node.running ? (node.activeSince ?? node.createdAt) : undefined;
    const settledMs = !node.running && node.endedAt !== undefined && node.createdAt > 0 ? Math.max(0, node.endedAt - node.createdAt) : undefined;
    return {
        session_id: node.id,
        parent_session_id: node.parentSessionId,
        ...(label !== '' ? { label: clipSubagentText(label, MAX_LABEL_CHARS) } : {}),
        mode: node.canPrompt ? 'continuable' : 'one-shot',
        agent_type: node.agentType || 'subagent',
        running: node.running,
        settled: !node.running && node.outcome === 'success',
        created_at: node.createdAt,
        ...(settledMs !== undefined ? { settled_ms: settledMs } : {}),
        ...(activeSince !== undefined ? { active_since: activeSince } : {}),
        ...(node.tokens !== undefined && node.tokens > 0 ? { tokens: node.tokens } : {}),
        has_children: node.hasChildren === true,
        depth: node.depth ?? 1,
        ...(node.truncated ? { truncated: true } : {}),
        ...(node.toolCallId ? { tool_call_id: node.toolCallId } : {}),
        can_prompt: node.canPrompt,
        can_interrupt: node.canInterrupt,
        outcome: node.outcome,
        ...(prompt ? { prompt_summary: prompt } : {}),
        ...(summary ? { result_summary: summary } : {}),
        ...(node.agentId ? { agent_id: node.agentId } : {}),
        ...(node.profileName ? { subagent_type: node.profileName } : {}),
        ...(node.childSessionId ? { child_session_id: node.childSessionId } : {}),
        ...(node.parentToolCallIdForChild ? { parent_agent_tool_call_id: node.parentToolCallIdForChild } : {}),
    };
}

/** 拼装完整详情的线上 JSON。 */
export function toWireSubagentDetail(input: {
    node: Record<string, unknown>;
    prompt?: string;
    result?: string;
    error?: string;
    steps: SubagentStepView[];
    truncated?: boolean;
    revision?: number;
    readAt: number;
}): Record<string, unknown> {
    return {
        node: input.node,
        prompt: input.prompt ? clipSubagentText(input.prompt, MAX_PROMPT_CHARS) : '',
        result: input.result ? clipSubagentText(input.result, MAX_RESULT_CHARS) : '',
        ...(input.error ? { error: clipSubagentText(input.error, 2000) } : {}),
        steps: input.steps,
        truncated: input.truncated === true,
        revision: input.revision ?? 0,
        read_at: input.readAt,
    };
}
