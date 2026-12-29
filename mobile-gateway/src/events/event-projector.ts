import { parseTodos, type ImageAttachmentRef, type ImageContentBlock, type SessionEvent, type TaskItem } from '../../protocol/src/index.ts';
import type { RawRecord } from '../sessions/ports.ts';
import { clampPlan, planArgument, planTitle, truncateText } from './plan-text.ts';

const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const fields = (source: Record<string, unknown>, keys: readonly string[]) =>
    Object.fromEntries(
        keys
            .filter(key => typeof source[key] === 'string' || typeof source[key] === 'number' || typeof source[key] === 'boolean')
            .map(key => [key, source[key]])
    );
const visibleContent = (value: unknown) =>
    Array.isArray(value)
        ? value.flatMap(block => {
              const item = record(block);
              return item.type === 'text' && typeof item.text === 'string' ? [{ type: 'text', text: item.text }] : [];
          })
        : [];

/** 单条事件帧里整份任务清单的内容预算（UTF-16 码元），远离 64 KiB 的帧上限。 */
const TODO_EVENT_CHARS = 3000;

/** 截断长文本；只保留人类可读的前缀，超出部分用省略号标记。 */
const clampText = (value: unknown, max: number): string | null => {
    if (typeof value !== 'string' || value.length === 0) return null;
    return value.length <= max ? value : `${truncateText(value, max)}…`;
};

/**
 * 子智能体收尾通知的来源字段。
 *
 * 这类 `user/message` 不是用户打的字：`source.kind` 是 `subagent-settled`，正文是
 * 子级最终回答。只透传归属、一行摘要与结束原因，供手机渲染结果卡；名字由清单补，
 * 事件里没有就不编。
 *
 * @param value 原始 `source`。
 * @returns 投影后的字段；不是子智能体通知时返回 undefined。
 */
const subagentNoticeSource = (value: unknown): Record<string, unknown> | undefined => {
    const source = record(value);
    if (source.kind !== 'subagent-settled') return undefined;
    const sessionId = typeof source.senderSessionId === 'string' && source.senderSessionId.length <= 200 ? source.senderSessionId : null;
    if (sessionId === null) return undefined;
    const summary = clampText(source.summary, 200);
    const stopReason = typeof source.stopReason === 'string' && /^[a-z][a-z-]{0,31}$/.test(source.stopReason) ? source.stopReason : null;
    return {
        session_id: sessionId,
        ...(summary === null ? {} : { summary }),
        ...(stopReason === null ? {} : { stop_reason: stopReason }),
    };
};

/** 失败摘要：只外传可枚举的错误码与人类可读消息，不含请求/响应正文。 */
const failureSummary = (value: unknown): Record<string, unknown> => {
    const failure = record(value);
    const code = typeof failure.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(failure.code) ? failure.code : null;
    const message = clampText(failure.message, 200);
    return { ...(code ? { code } : {}), ...(message ? { message } : {}) };
};

/**
 * 图片块投影预算：单条消息最多 6 张；单张上限与 DSH 的图片准入限额同量级。
 *
 * 只外传**引用**（内容寻址 id + 媒体类型 + 字节数 + 尺寸 + 显示名），
 * 字节由手机端带会话及事件序号走 `/dsh-remote/attachments/v2/<id>` 取；事件帧里永远不含
 * 附件字节或本地路径（DSH 附件契约本身就是这个边界）。
 */
const MAX_IMAGE_BLOCKS = 6;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_EDGE = 20_000;
const IMAGE_NAME_CHARS = 120;
const ATTACHMENT_ID = /^sha256:[0-9a-f]{64}$/;
const IMAGE_MEDIA_TYPE = /^image\/(png|jpeg|webp|gif)$/;

/** 单条图片附件引用；字段不合法时返回 null（宁可不给，也不外传半截数据）。 */
const attachmentRef = (value: unknown): ImageAttachmentRef | null => {
    const attachment = record(value);
    const id = attachment.attachmentId;
    const mediaType = attachment.mediaType;
    const bytes = attachment.bytes;
    const width = attachment.width;
    const height = attachment.height;
    if (typeof id !== 'string' || !ATTACHMENT_ID.test(id)) return null;
    if (typeof mediaType !== 'string' || !IMAGE_MEDIA_TYPE.test(mediaType)) return null;
    if (!Number.isSafeInteger(bytes) || (bytes as number) <= 0 || (bytes as number) > MAX_ATTACHMENT_BYTES) return null;
    for (const edge of [width, height]) {
        if (!Number.isSafeInteger(edge) || (edge as number) <= 0 || (edge as number) > MAX_ATTACHMENT_EDGE) return null;
    }
    const name = clampText(attachment.name, IMAGE_NAME_CHARS);
    return {
        attachment_id: id,
        media_type: mediaType,
        bytes: bytes as number,
        width: width as number,
        height: height as number,
        ...(name ? { name } : {}),
    };
};

/** 图片块：块级宽高（旧宿主形状）+ 可选附件引用（minor 4）。 */
const imageContent = (value: unknown): ImageContentBlock[] => {
    if (!Array.isArray(value)) return [];
    const images: ImageContentBlock[] = [];
    for (const block of value) {
        if (images.length >= MAX_IMAGE_BLOCKS) break;
        const item = record(block);
        if (item.type !== 'image') continue;
        const attachment = attachmentRef(item.attachment);
        const blockWidth = Number.isSafeInteger(item.width) ? (item.width as number) : null;
        const blockHeight = Number.isSafeInteger(item.height) ? (item.height as number) : null;
        const width = attachment === null ? blockWidth : attachment.width;
        const height = attachment === null ? blockHeight : attachment.height;
        images.push({
            type: 'image',
            ...(width !== null && height !== null ? { width, height } : {}),
            ...(attachment === null ? {} : { attachment }),
        });
    }
    return images;
};

/** Returns only image references that the existing public message projection exposes. */
export function attachmentReferences(raw: RawRecord): readonly ImageAttachmentRef[] {
    const data = record(raw.event.data);
    let content: unknown;
    if (raw.event.type === 'user/message') {
        content = data.content;
    } else if (raw.event.type === 'assistant/message' || raw.event.type === 'tool/result') {
        content = record(data.message).content;
    } else {
        return [];
    }
    const refs: ImageAttachmentRef[] = [];
    for (const image of imageContent(content)) {
        if (image.attachment !== undefined) {
            refs.push(image.attachment);
        }
    }
    return refs;
}

/** 工具结果正文的投影预算（字符）：单帧字节预算之外再限一次，避免长输出撑爆时间线。 */
const TOOL_RESULT_CHARS = 2_000;

/** 思考正文的投影预算：每段字符数与每消息段数各限一次。 */
const REASONING_CHARS = 2_000;
const REASONING_BLOCKS = 8;

/** 工具调用摘要的字段优先级（与桌面 step-process 的活动详情顺序一致）。 */
const DETAIL_FIELDS = [
    'title',
    'description',
    'objective',
    'task',
    'task_name',
    'name',
    'question',
    'questions',
    'prompt',
    'message',
    'command',
    'cmd',
    'queries',
    'query',
    'pattern',
    'url',
    'uri',
    'file_path',
    'path',
    'target',
    'action',
    'status',
] as const;

const collapse = (value: string): string => value.replace(/\s+/g, ' ').trim();

/**
 * 工具名 → 过程类别。分类只看记录的工具名：不改写大小写、不剥离命名空间、
 * 不根据参数推断；规则顺序与桌面 conversation-nodes 分类表逐条一致。
 */
export function toolCategory(name: string): string {
    if (name === 'read') return 'read';
    if (name === 'read_image') return 'readImage';
    if (name === 'grep' || name === 'glob' || name.endsWith('_inspect')) return 'search';
    if (name === 'write') return 'write';
    if (name === 'edit' || name === 'apply_patch') return 'edit';
    if (['bash', 'pwsh', 'exec_command', 'write_stdin'].includes(name) || name.startsWith('terminal_')) return 'commands';
    if (name === 'run_code') return 'code';
    if (name === 'web_search') return 'webSearch';
    if (name === 'web_fetch') return 'webFetch';
    if (name === 'subagent' || name.startsWith('subagent_')) return 'subagents';
    if (name === 'exit_plan_mode') return 'planReview';
    if (['todo_write', 'create_goal', 'update_goal', 'get_goal'].includes(name)) return 'plan';
    if (['ask_user_question', 'request_user_input'].includes(name)) return 'questions';
    return 'tools';
}

/** 从工具参数里取一行人类可读摘要；参数不是合法 JSON 对象时返回 null。 */
export function toolDetail(argumentsValue: unknown): string | null {
    if (typeof argumentsValue !== 'string' || argumentsValue.length === 0) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(argumentsValue);
    } catch {
        return null;
    }
    const args = record(parsed);
    for (const field of DETAIL_FIELDS) {
        const value = args[field];
        if (typeof value === 'string') {
            const text = clampText(collapse(value), 160);
            if (text) return text;
            continue;
        }
        if (!Array.isArray(value)) continue;
        if (field === 'questions') {
            for (const item of value) {
                const question = record(item).question;
                if (typeof question !== 'string') continue;
                const text = clampText(collapse(question), 160);
                if (text) return text;
            }
            continue;
        }
        if (value.every(item => typeof item === 'string')) {
            const text = clampText(collapse(value.join(', ')), 160);
            if (text) return text;
        }
    }
    return null;
}

/** 思考块：逐段截断，超出段数时给出截断标记。 */
const reasoningContent = (value: unknown) => {
    if (!Array.isArray(value)) return { blocks: [] as { text: string }[], truncated: false };
    const blocks: { text: string }[] = [];
    let truncated = false;
    for (const block of value) {
        const item = record(block);
        if (item.type !== 'reasoning' || typeof item.text !== 'string') continue;
        const text = collapse(item.text);
        if (!text) continue;
        if (blocks.length >= REASONING_BLOCKS) {
            truncated = true;
            break;
        }
        const clamped = text.length <= REASONING_CHARS ? text : `${truncateText(text, REASONING_CHARS)}…`;
        if (clamped.length < text.length) truncated = true;
        blocks.push({ text: clamped });
    }
    return { blocks, truncated };
};

export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/**
 * 每个已识别事件都有自己的显式投影：Host 的新字段永不默认外泄。
 *
 * 可读内容（对话正文、思考、工具命令与结果摘要、后台任务、交付文件、失败原因）
 * 必须投影出来，否则手机端只能显示占位文案；敏感内容（工具参数原文、系统提示、
 * 请求头、附件字节）一律不投影。
 */
export function projectEvent(raw: RawRecord, sessionId: string, generation: string, maxBytes: number): SessionEvent {
    const { event } = raw;
    const data = record(event.data);
    let payload: Record<string, unknown> = {};
    let schemaState: SessionEvent['schema_state'] = 'known';
    switch (event.type) {
        case 'user/message': {
            const images = imageContent(data.content);
            // 来源种类决定客户端把它渲染成用户气泡还是系统提示：
            // `user` 才是用户亲手输入，其余是时间/运行时/模型切换等注入消息。
            const sourceKind = record(data.source).kind;
            const source = typeof sourceKind === 'string' && /^[a-z][a-z-]{0,31}$/.test(sourceKind) ? sourceKind : null;
            const subagent = subagentNoticeSource(data.source);
            payload = {
                ...fields(data, ['id']),
                content: visibleContent(data.content),
                ...(images.length > 0 ? { images } : {}),
                ...(source ? { source } : {}),
                ...(subagent === undefined ? {} : { subagent }),
            };
            break;
        }
        case 'assistant/message': {
            const content = record(data.message).content;
            const reasoning = reasoningContent(content);
            const images = imageContent(content);
            payload = {
                ...fields(data, ['turn', 'step', 'interrupted']),
                content: visibleContent(content),
                ...(images.length > 0 ? { images } : {}),
                ...(reasoning.blocks.length > 0 ? { reasoning: reasoning.blocks } : {}),
                ...(reasoning.truncated ? { reasoning_truncated: true } : {}),
            };
            break;
        }
        case 'turn/start':
        case 'step/start':
        case 'step/end':
            payload = fields(data, ['turn', 'step']);
            break;
        case 'turn/end': {
            const outcome = record(data.reason).kind;
            payload = {
                ...fields(data, ['turn']),
                ...(typeof outcome === 'string' && ['completed', 'failed', 'interrupted', 'aborted', 'error'].includes(outcome)
                    ? { reason: { kind: outcome } }
                    : {}),
            };
            break;
        }
        case 'tool/call': {
            const name = typeof data.name === 'string' ? data.name : '';
            // 计划审阅：`exit_plan_mode` 的唯一内容就是计划正文，按 32 KiB 预算投影出来；
            // 其它工具仍只给一行摘要，参数原文继续不外传。
            if (name === 'exit_plan_mode') {
                const plan = planArgument(data.arguments);
                if (plan !== null) {
                    const clamped = clampPlan(plan);
                    const title = planTitle(plan);
                    payload = {
                        ...fields(data, ['turn', 'step', 'callId']),
                        name,
                        category: 'planReview',
                        plan_text: clamped.text,
                        plan_chars: clamped.chars,
                        ...(clamped.truncated ? { plan_truncated: true } : {}),
                        ...(title ? { plan_title: title } : {}),
                    };
                    break;
                }
            }
            const detail = toolDetail(data.arguments);
            payload = {
                ...fields(data, ['turn', 'step', 'callId', 'name']),
                ...(name ? { category: toolCategory(name) } : {}),
                ...(detail ? { detail } : {}),
            };
            const sc = data.subagentCall;
            if (sc !== null && typeof sc === 'object' && !Array.isArray(sc)) {
                const s = sc as Record<string, unknown>;
                const toolCallId = typeof s.toolCallId === 'string' && s.toolCallId.length <= 128 ? s.toolCallId : '';
                if (toolCallId !== '') {
                    const label = clampText(s.label, 200);
                    const prompt = clampText(s.prompt, 2000);
                    const agentType = typeof s.agentType === 'string' && s.agentType.length <= 64 ? s.agentType : null;
                    const taskId = typeof s.taskId === 'string' && s.taskId.length <= 128 ? s.taskId : null;
                    payload.subagent_call = {
                        tool_call_id: toolCallId,
                        ...(label ? { label } : {}),
                        ...(prompt ? { prompt } : {}),
                        ...(agentType ? { agent_type: agentType } : {}),
                        async_launched: s.asyncLaunched === true,
                        ...(taskId ? { task_id: taskId } : {}),
                    };
                }
            }
            break;
        }
        // 计划模式状态：持久、只记日志的整值替换事件；最后一条即当前状态。
        case 'plan/mode': {
            if (typeof data.active !== 'boolean') {
                schemaState = 'unknown';
                payload = { reason: 'invalid_plan_mode' };
                break;
            }
            payload = { active: data.active };
            break;
        }
        // 任务清单：整表覆盖的只读快照，最后一条即当前全表。手机端据此显示输入框
        // 上方的任务条，不把它当时间线条目。帧预算 64 KiB：这里再按内容字符数收一次，
        // 超出的整条丢弃并标记 truncated，避免整帧被降级成 oversized_event。
        case 'todo/write': {
            const snapshot = parseTodos(data.todos);
            if (snapshot === null) {
                schemaState = 'unknown';
                payload = { reason: 'invalid_todos' };
                break;
            }
            let budget = TODO_EVENT_CHARS;
            const todos: TaskItem[] = [];
            let truncated = snapshot.truncated === true;
            for (const item of snapshot.todos) {
                if (item.content.length > budget) {
                    truncated = true;
                    break;
                }
                budget -= item.content.length;
                todos.push(item);
            }
            payload = { todos, ...(truncated ? { truncated: true } : {}) };
            break;
        }
        case 'assistant/attempt': {
            // 只投影 attempt 的结局：流式正文、reasoning 与工具参数一律不外传。
            // 没有结局的 attempt（仍在流式中）保持空 payload，客户端不会为它出行。
            const stream = Array.isArray(data.stream) ? data.stream.map(record) : [];
            const finish = stream
                .map(item => record(item.chunk))
                .reverse()
                .find(chunk => chunk.type === 'finish');
            const reason = record(finish?.reason);
            const kind = typeof reason.kind === 'string' && /^[a-z][a-z-]{0,31}$/.test(reason.kind) ? reason.kind : null;
            const failure = failureSummary(reason.failure);
            payload = {
                ...fields(data, ['turn', 'step']),
                ...(kind ? { outcome: { kind, ...(Object.keys(failure).length > 0 ? { failure } : {}) } } : {}),
            };
            break;
        }
        case 'llm/retry': {
            const failure = failureSummary(data.failure);
            payload = {
                ...fields(data, ['turn', 'step', 'retry', 'maxRetries']),
                ...(Object.keys(failure).length > 0 ? { failure } : {}),
            };
            break;
        }
        case 'tool/result': {
            // 结果正文、错误标记与调用 id 都挂在 data.message 上（与 DSH 记录结构一致）。
            const message = record(data.message);
            const images = imageContent(message.content);
            const content = visibleContent(message.content);
            const blocks: { type: 'text'; text: string }[] = [];
            let budget = TOOL_RESULT_CHARS;
            let truncated = false;
            for (const block of content) {
                if (budget <= 0) {
                    truncated = true;
                    break;
                }
                const text = truncateText(block.text, budget);
                budget -= text.length;
                blocks.push({ type: 'text', text });
                if (text.length < block.text.length) {
                    truncated = true;
                    break;
                }
            }
            payload = {
                ...fields(data, ['turn', 'step']),
                ...(typeof message.toolCallId === 'string' && message.toolCallId.length <= 128 ? { call_id: message.toolCallId } : {}),
                ...(typeof message.isError === 'boolean' ? { is_error: message.isError } : {}),
                content: blocks,
                ...(images.length > 0 ? { images } : {}),
                truncated,
            };
            break;
        }
        case 'job/registered':
        case 'job/settled': {
            const label = clampText(data.label, 200);
            const detail = clampText(data.detail, 200);
            const callId = record(data.toolCall).callId;
            payload = {
                ...fields(data, ['turn', 'step', 'kind', 'status']),
                ...(typeof data.jobId === 'string' && data.jobId.length <= 128 ? { job_id: data.jobId } : {}),
                ...(typeof callId === 'string' && callId.length <= 128 ? { call_id: callId } : {}),
                ...(label ? { label } : {}),
                ...(detail ? { detail } : {}),
            };
            break;
        }
        case 'deliverables/presented': {
            const files = Array.isArray(data.files)
                ? data.files
                      .map(record)
                      .slice(0, 20)
                      .flatMap(file => {
                          const path = clampText(file.path, 300);
                          const description = clampText(file.description, 200);
                          return path ? [{ path, ...(description ? { description } : {}) }] : [];
                      })
                : [];
            payload = { ...fields(data, ['turn']), files };
            break;
        }
        case 'session/title':
            payload = fields(data, ['title']);
            break;
        case 'request/header':
        case 'system/message':
        case 'developer/message':
            schemaState = 'redacted';
            payload = { reason: 'sensitive_event' };
            break;
        default:
            schemaState = 'unknown';
            payload = { reason: 'unsupported_event' };
    }
    if (schemaState === 'known') {
        const placement = record(event.surfaceOp);
        if (event.surfaceOp === 'append') payload.surface_op = 'append';
        else if (
            placement.op === 'replace' &&
            Number.isSafeInteger(placement.startSeq) &&
            Number.isSafeInteger(placement.endSeq) &&
            (placement.startSeq as number) >= 0 &&
            (placement.endSeq as number) >= (placement.startSeq as number) &&
            (placement.endSeq as number) < event.seq
        ) {
            payload.surface_op = { op: 'replace', start_seq: placement.startSeq, end_seq: placement.endSeq };
        }
        if (Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.every(seq => Number.isSafeInteger(seq) && seq >= 0 && seq < event.seq)) {
            payload.source_event_seqs = [...event.sourceEventSeqs];
        }
    }
    const projected: SessionEvent = {
        type: 'session.event',
        session_id: sessionId,
        log_generation: generation,
        seq: event.seq,
        time: event.time,
        event_type: event.type.length <= 128 ? event.type : 'unsupported',
        schema_state: schemaState,
        payload,
    };
    if (Number.isFinite(maxBytes) && jsonBytes(projected) > maxBytes) {
        projected.schema_state = 'redacted';
        projected.payload = { reason: 'oversized_event' };
    }
    return projected;
}

/**
 * Process-local frames stay ephemeral. Text and reasoning deltas may be projected
 * (the settled message already exposes the same reasoning); tool arguments are never copied.
 */
export function projectAssistantFrame(frame: Readonly<Record<string, unknown>>, maxBytes: number): Record<string, unknown> {
    const payload = fields(frame as Record<string, unknown>, ['type', 'attemptId', 'revision', 'index', 'time', 'startedAfterSeq', 'turn', 'step']);
    if (frame.type === 'chunk') {
        const chunk = record(frame.chunk);
        payload.chunk =
            chunk.type === 'text-delta' || chunk.type === 'reasoning-delta'
                ? fields(chunk, ['type', 'index', 'text'])
                : chunk.type === 'block-start' && (chunk.blockType === 'text' || chunk.blockType === 'reasoning')
                  ? fields(chunk, ['type', 'index', 'blockType'])
                  : { type: 'redacted' };
    } else if (frame.type === 'end') {
        payload.outcome = fields(record(frame.outcome), ['kind', 'eventType', 'seq']);
    } else if (frame.type !== 'start') return { type: 'redacted' };
    return jsonBytes(payload) > maxBytes ? { type: 'redacted', reason: 'oversized_frame' } : payload;
}

/** 运行中思考预览的字符上限：只给组头一行展示，不需要整段 reasoning。 */
const LIVE_REASONING_CHARS = 400;

export function projectAssistantBaseline(value: unknown, maxBytes: number): Record<string, unknown> {
    const baseline = record(value);
    const payload: Record<string, unknown> = { type: 'baseline', ...fields(baseline, ['revision']) };
    const active = record(baseline.activeAttempt);
    if (typeof active.attemptId === 'string') {
        const stream = Array.isArray(active.stream) ? active.stream : [];
        const texts: string[] = [];
        const reasoning: string[] = [];
        for (const value of stream) {
            const item = record(value);
            if (item.type === 'text-chunks' && Array.isArray(item.texts)) {
                for (const text of item.texts) if (typeof text === 'string') texts.push(text);
            } else if (item.type === 'reasoning-chunks' && Array.isArray(item.texts)) {
                for (const text of item.texts) if (typeof text === 'string') reasoning.push(text);
            } else {
                const chunk = record(item.chunk);
                if (item.type === 'chunk' && typeof chunk.text === 'string') {
                    if (chunk.type === 'text-delta') texts.push(chunk.text);
                    else if (chunk.type === 'reasoning-delta') reasoning.push(chunk.text);
                }
            }
        }
        payload.active_attempt = {
            ...fields(active, ['attemptId', 'startedAfterSeq', 'nextIndex', 'turn', 'step']),
            content: [{ type: 'text', text: texts.join('') }],
            ...(reasoning.length > 0 ? { reasoning_text: truncateText(reasoning.join(''), LIVE_REASONING_CHARS, true) } : {}),
        };
    }
    return jsonBytes(payload) > maxBytes ? { type: 'baseline', reason: 'oversized_frame' } : payload;
}
