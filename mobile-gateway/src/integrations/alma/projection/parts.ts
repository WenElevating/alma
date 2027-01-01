/**
 * Alma UIMessage → `mobile.v1` 原始事件记录（RawRecord IR）。
 *
 * 纯函数、无 I/O、无全局状态：事件投影器（`events/event-projector.ts`）只认识
 * 宿主无关的词表，这里负责把 Alma 的 `text`/`reasoning`/`tool-*` parts 翻译成
 * `user/message`、`assistant/message`、`tool/call`、`tool/result` 等记录，并保持
 * part 的原始顺序。seq 由 `SessionLog` 统一编号，这里一律写 0。
 *
 * @module dsh-remote/integrations/alma/parts
 */
import type { RawRecord } from '../../../sessions/ports.ts';
import type { AlmaMessageRow, AlmaPart } from '../client/types.ts';
import { hostMessageId, toolCallIdOf } from './ids.ts';

/** Alma 工具名 → 与 DSH/ZCode 一致的词表工具名；未列出的小写透传。 */
const TOOL_NAMES: Record<string, string> = {
    Bash: 'bash',
    PowerShell: 'pwsh',
    Read: 'read',
    Write: 'write',
    Edit: 'edit',
    NotebookEdit: 'edit',
    Glob: 'glob',
    Grep: 'grep',
    WebSearch: 'web_search',
    WebFetch: 'web_fetch',
    Task: 'subagent',
    Agent: 'subagent',
    AskUserQuestion: 'ask_user_question',
    request_user_input: 'ask_user_question',
    TodoWrite: 'todo_write',
    ExitPlanMode: 'exit_plan_mode',
};

/** 工具结果正文的本地预算；事件投影器还会再截断到 2000 字符。 */
const TOOL_RESULT_LOCAL_LIMIT = 8_000;

/**
 * 归一 Alma 工具名。
 *
 * @param name - Alma part 里的工具名。
 * @returns 词表工具名；空名返回空串。
 */
export function almaToolName(name: string): string {
    if (name === '') return '';
    return TOOL_NAMES[name] ?? name.toLowerCase();
}

/**
 * 构造一条未编号的 RawRecord。
 *
 * @param type - 事件类型。
 * @param time - 事件时间（毫秒）。
 * @param data - 事件数据。
 * @returns seq 为 0 的 RawRecord。
 */
function recordOf(type: string, time: number, data: Record<string, unknown>): RawRecord {
    return { type: 'event', event: { type, seq: 0, time, data } };
}

/**
 * 一条消息投影后的结果。
 */
export interface ProjectedMessage {
    /** 宿主消息 id。 */
    messageId: string;
    /** 按 part 顺序排列的记录（未编号）。 */
    records: RawRecord[];
    /** 消息时间（毫秒）。 */
    time: number;
}

/**
 * 判断 part 是否是工具调用。
 *
 * @param part - 消息 part。
 * @returns 是工具 part 返回 true。
 */
function isToolPart(part: AlmaPart): boolean {
    return part.type === 'dynamic-tool' || part.type.startsWith('tool-');
}

/** 是否为发起子代理的工具调用（Agent / Task / subagent_type）。 */
function isSubagentCallPart(part: AlmaPart): boolean {
    const rawName = part.toolName || (part.type.startsWith('tool-') ? part.type.slice(5) : '');
    if (rawName === 'Task' || rawName === 'Agent' || rawName === 'subagent') return true;
    if (['Read', 'Write', 'Edit', 'Bash'].includes(rawName)) return false;
    const input = (part.input && typeof part.input === 'object' ? (part.input as Record<string, unknown>) : {}) as Record<string, unknown>;
    return typeof input.subagent_type === 'string' && input.subagent_type !== '' && input.prompt !== undefined && input.prompt !== null;
}

/** 子代理调用的安全摘要字段（白名单字段，不透传完整参数）。 */
function subagentCallSummary(part: AlmaPart, callId: string): Record<string, unknown> {
    const input = (part.input && typeof part.input === 'object' ? (part.input as Record<string, unknown>) : {}) as Record<string, unknown>;
    const label = [input.description, input.title, input.prompt].map(v => (typeof v === 'string' ? v.trim().replace(/\s+/gu, ' ') : '')).find(Boolean);
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    const agentType =
        typeof input.subagent_type === 'string' && input.subagent_type !== '' ? input.subagent_type : typeof input.agent_id === 'string' ? input.agent_id : '';
    const outText = toolResultText(part);
    const asyncLaunch =
        part.asyncAgentLaunched || (outText !== null && (/async agent launched/iu.test(outText) || /resumed it in the background/iu.test(outText)));
    const outObj = part.output && typeof part.output === 'object' ? (part.output as Record<string, unknown>) : {};
    const taskId = typeof outObj.taskId === 'string' ? outObj.taskId : typeof outObj.task_id === 'string' ? outObj.task_id : '';
    return {
        toolCallId: callId,
        ...(label ? { label: label.slice(0, 200) } : {}),
        ...(prompt ? { prompt: prompt.slice(0, 2000) } : {}),
        ...(agentType ? { agentType: agentType.slice(0, 64) } : {}),
        asyncLaunched: asyncLaunch,
        ...(taskId ? { taskId: taskId.slice(0, 128) } : {}),
    };
}

/**
 * 把工具输出归一为可投影文本。
 *
 * @param part - 工具 part。
 * @returns 结果文本；无结果时返回 null。
 */
function toolResultText(part: AlmaPart): string | null {
    // ZCode ACP 偶发在 state==='output-available' 的 part 上残留 errorText：状态已成功时不拿残留 errorText 当失败。
    const erroredState = part.state === 'output-error' || part.state === 'permission-denied';
    if (part.errorText !== '' && (erroredState || part.output === null || part.output === undefined)) return part.errorText;
    if (part.output === null || part.output === undefined) return null;
    let text: string;
    if (typeof part.output === 'string') {
        text = part.output;
    } else {
        try {
            text = JSON.stringify(part.output);
        } catch {
            text = String(part.output);
        }
    }
    return text.length <= TOOL_RESULT_LOCAL_LIMIT ? text : `${text.slice(0, TOOL_RESULT_LOCAL_LIMIT)}…`;
}

/**
 * 判断工具 part 是否已产出最终结果。
 *
 * @param part - 工具 part。
 * @param text - 已提取的结果文本。
 * @returns 可发出 `tool/result` 时返回 true。
 */
function hasToolResult(part: AlmaPart, text: string | null): boolean {
    if (text !== null) return true;
    return part.state === 'output-available' || part.state === 'output-error' || part.state === 'permission-denied';
}

/** 图片 file part → 原始图片块；没有网关上传元数据的桌面图片先不投影。 */
function imageBlock(part: AlmaPart): Record<string, unknown> | null {
    if (part.type !== 'file' || !part.mediaType.startsWith('image/')) return null;
    if (!/^sha256:[0-9a-f]{64}$/u.test(part.attachmentId)) return null;
    if (part.bytes <= 0 || part.width <= 0 || part.height <= 0) return null;
    return {
        type: 'image',
        width: part.width,
        height: part.height,
        attachment: {
            attachmentId: part.attachmentId,
            mediaType: part.mediaType,
            bytes: part.bytes,
            width: part.width,
            height: part.height,
            ...(part.filename === '' ? {} : { name: part.filename }),
        },
    };
}

/**
 * 把一条 Alma 消息投影为 RawRecord 列表。
 *
 * 压缩指示消息输出一条 `compact-checkpoint`；用户消息输出一条 `user/message`；
 * 助手消息按 part 顺序输出文本/思考块与工具调用/结果，连续的文本与思考合并为
 * 一条 `assistant/message`。空消息返回空数组，由日志层跳过，不产生空行。
 *
 * @param message - 已解析的消息行。
 * @returns 投影结果（records 尚未编号）。
 */
export function projectMessage(message: AlmaMessageRow): ProjectedMessage {
    const messageId = hostMessageId(message);
    const time = message.timestamp;
    // 桌面存的压缩指示消息是"历史在这里被折叠过"的界线，不是助手发言：与实时
    // context_compacted 一样投影成 checkpoint，手机才画得出居中的压缩线，而不是一段
    // "Context compacted by …" 的正文。
    const checkpoint = compactionIndicatorRecord(message);
    if (checkpoint.length > 0) return { messageId, records: checkpoint, time };
    if (message.role === 'user') {
        const content: Record<string, unknown>[] = [];
        for (const part of message.parts) {
            if (part.type === 'text' && part.text !== '') {
                content.push({ type: 'text', text: part.text });
                continue;
            }
            const image = imageBlock(part);
            if (image !== null) content.push(image);
        }
        if (content.length === 0) return { messageId, records: [], time };
        const data: Record<string, unknown> = {
            id: messageId,
            content,
            source: { kind: 'user' },
        };
        return { messageId, records: [recordOf('user/message', time, data)], time };
    }
    if (message.role !== 'assistant') return { messageId, records: [], time };

    const records: RawRecord[] = [];
    let blocks: { type: 'text' | 'reasoning'; text: string }[] = [];

    /** 把已累积的文本/思考块收成一条 assistant/message。 */
    const flush = (): void => {
        if (blocks.length === 0) return;
        records.push(recordOf('assistant/message', time, { message: { content: blocks } }));
        blocks = [];
    };

    message.parts.forEach((part, index) => {
        // ACP 子代理的内联 parts（带 part.parentToolCallId）归属于子代理卡片，不进主对话流。
        if (part.parentToolCallId !== '') return;
        if (part.type === 'text' || part.type === 'reasoning') {
            if (part.text !== '') blocks.push({ type: part.type, text: part.text });
            return;
        }
        if (!isToolPart(part)) return;
        flush();
        const callId = toolCallIdOf(message, part, index);
        const name = almaToolName(part.toolName);
        let argumentsText: string;
        try {
            argumentsText = JSON.stringify(part.input ?? {});
        } catch {
            argumentsText = '{}';
        }
        const data: Record<string, unknown> = { name, callId, arguments: argumentsText };
        if (isSubagentCallPart(part)) data.subagentCall = subagentCallSummary(part, callId);
        records.push(recordOf('tool/call', time, data));
        const resultText = toolResultText(part);
        if (hasToolResult(part, resultText)) {
            const isError = part.state === 'output-error' || part.state === 'permission-denied' || (part.errorText !== '' && part.output === null);
            records.push(
                recordOf('tool/result', time, {
                    message: {
                        toolCallId: callId,
                        isError,
                        content: [{ type: 'text', text: resultText ?? '' }],
                    },
                })
            );
        }
    });
    flush();
    return { messageId, records, time };
}

/**
 * 构造一条压缩 checkpoint 记录（`user/message` + source `compact-checkpoint`）。
 *
 * 手机 reducer 用这个来源画出历史折叠线；正文只带摘要，不带被压缩的原文。
 *
 * @param summary - 可选的压缩摘要文本。
 * @param time - 事件时间。
 * @returns 未编号的 RawRecord。
 */
export function compactionRecord(summary: string, time: number): RawRecord {
    return recordOf('user/message', time, {
        content: summary === '' ? [] : [{ type: 'text', text: summary }],
        source: { kind: 'compact-checkpoint' },
    });
}

/** 历史里的摘要随记录同步到手机并落盘，按失败记录的口径限长。 */
const COMPACTION_SUMMARY_LIMIT = 2_000;

/**
 * 这条记录是否是压缩线（`user/message` + `compact-checkpoint`）。
 *
 * @param record - 日志记录；空值返回 false。
 * @returns 是压缩 checkpoint 返回 true。
 */
export function isCompactionCheckpoint(record: Pick<RawRecord, 'event'> | undefined): boolean {
    if (record === undefined || record.event.type !== 'user/message') return false;
    return (record.event.data as { source?: { kind?: unknown } }).source?.kind === 'compact-checkpoint';
}

/**
 * 压缩指示消息行 → checkpoint 记录；非指示消息返回空数组。
 *
 * 只带 `compactionSummary`，不带指示消息自己的分隔文案（原生压缩写的是
 * "Context compacted by …"，摘要压缩写的是给用户看的分隔行，都不是给手机读的）。
 *
 * @param message - 已解析的消息行。
 * @returns 未编号的 RawRecord；不是指示消息时为空。
 */
export function compactionIndicatorRecord(message: AlmaMessageRow): RawRecord[] {
    if (message.metadata?.isCompactionIndicator !== true) return [];
    const summary = message.metadata.compactionSummary;
    const text = typeof summary === 'string' ? summary.trim() : '';
    return [compactionRecord(text.length <= COMPACTION_SUMMARY_LIMIT ? text : `${text.slice(0, COMPACTION_SUMMARY_LIMIT)}…`, message.timestamp)];
}

/**
 * 构造一条 `todo/write` 整表快照记录。
 *
 * @param todos - 任务清单。
 * @param time - 事件时间。
 * @returns 未编号的 RawRecord。
 */
export function todoRecord(todos: readonly { content: string; status: string }[], time: number): RawRecord {
    return recordOf('todo/write', time, { todos: [...todos] });
}

/**
 * 构造一条 `session/title` 记录。
 *
 * @param title - 新标题。
 * @param time - 事件时间。
 * @returns 未编号的 RawRecord。
 */
export function titleRecord(title: string, time: number): RawRecord {
    return recordOf('session/title', time, { title });
}

/**
 * 构造一条 `turn/start` 记录。
 *
 * @param time - 事件时间。
 * @returns 未编号的 RawRecord。
 */
export function turnStartRecord(time: number): RawRecord {
    return recordOf('turn/start', time, {});
}

/**
 * 构造一条 `turn/end` 记录。
 *
 * @param kind - 结束原因：`completed` / `failed` / `interrupted`。
 * @param time - 事件时间。
 * @returns 未编号的 RawRecord。
 */
export function turnEndRecord(kind: 'completed' | 'failed' | 'interrupted', time: number): RawRecord {
    return recordOf('turn/end', time, { reason: { kind } });
}

/**
 * 构造一条失败 attempt 记录，让手机渲染失败行。
 *
 * @param message - 失败原因（已截断，不含请求正文）。
 * @param time - 事件时间。
 * @returns 未编号的 RawRecord。
 */
export function failureRecord(message: string, time: number): RawRecord {
    const text = message.length <= 200 ? message : `${message.slice(0, 200)}…`;
    return recordOf('assistant/attempt', time, {
        stream: [{ chunk: { type: 'finish', reason: { kind: 'error', failure: { message: text } } } }],
    });
}
