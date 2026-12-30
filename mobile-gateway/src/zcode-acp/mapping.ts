/**
 * ZCode Protocol ↔ ACP 的纯映射函数。
 *
 * 只做数据形状转换，不发起 I/O，便于用表驱动单测覆盖：模型/模式目录、prompt
 * 文本提取、权限与提问请求/应答、工具事件更新。所有 ACP 字段名以 Alma 使用的
 * `@agentclientprotocol/sdk` / `acp-ai-provider` 为准。
 *
 * @module dsh-remote/zcode-acp/mapping
 */
import { num, obj, str, type ZcodeEvent, type ZcodeModelEntry, type ZcodeModelSettings } from '../integrations/zcode/protocol.ts';

/** ACP 协议版本（与 Alma Go 客户端一致）。 */
export const ACP_PROTOCOL_VERSION = 1;

/** ZCode 的权限模式 → ACP mode 目录。 */
const MODES: readonly { id: string; name: string; description: string }[] = [
    { id: 'build', name: 'Ask before changes', description: 'Ask before each file changes.' },
    { id: 'guarded', name: 'Autonomous mode', description: 'Ask when there is risk.' },
    { id: 'plan', name: 'Plan mode', description: 'Inspect the code and present a plan before editing.' },
    { id: 'yolo', name: 'Full access', description: 'Edit and run commands with fewer confirmations.' },
];

export function isZcodeMode(value: unknown): value is string {
    return typeof value === 'string' && MODES.some(mode => mode.id === value);
}

/**
 * 从 ACP prompt 内容块中提取文本。
 *
 * @param prompt - ACP `session/prompt` 的 `prompt` 数组。
 * @returns 拼接后的文本；没有文本块返回空串。
 */
export function extractPromptText(prompt: unknown): string {
    if (!Array.isArray(prompt)) return '';
    const parts: string[] = [];
    for (const raw of prompt) {
        const block = obj(raw);
        if (str(block.type) === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text);
    }
    return parts.join('');
}

/** ZCode `session/send` 接受的一张图片附件。 */
export interface ZcodePromptImageAttachment {
    type: 'image';
    filename: string;
    mimeType: string;
    sizeBytes: number;
    content: string;
}

const IMAGE_EXTENSIONS: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
};

function imageExtension(mimeType: string): string {
    const known = IMAGE_EXTENSIONS[mimeType.toLowerCase()];
    if (known !== undefined) return known;
    const subtype = mimeType
        .toLowerCase()
        .split('/')[1]
        ?.replace(/[^a-z0-9.+-]/gu, '');
    return subtype !== undefined && subtype !== '' ? subtype : 'img';
}

/**
 * 从 ACP prompt 内容块中提取图片附件，转成 ZCode `session/send` 的 attachments。
 *
 * ACP image block 形如 `{type:'image', mimeType, data(base64)}`（由 acp-ai-provider
 * 从 Alma 的 file part 生成）；ZCode 需要 `content` 为 data URL 的图片项。
 *
 * @param prompt - ACP `session/prompt` 的 `prompt` 数组。
 * @returns 可发送给 ZCode 的图片附件；畸形块被忽略。
 */
export function extractPromptAttachments(prompt: unknown): ZcodePromptImageAttachment[] {
    if (!Array.isArray(prompt)) return [];
    const attachments: ZcodePromptImageAttachment[] = [];
    for (const raw of prompt) {
        const block = obj(raw);
        if (str(block.type) !== 'image') continue;
        const mimeType = str(block.mimeType);
        if (!/^image\/[a-z0-9.+-]+$/iu.test(mimeType)) continue;
        const data = typeof block.data === 'string' ? block.data : '';
        if (data === '' || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) continue;
        const bytes = Buffer.from(data, 'base64');
        if (bytes.length === 0) continue;
        attachments.push({
            type: 'image',
            filename: `image-${attachments.length + 1}.${imageExtension(mimeType)}`,
            mimeType,
            sizeBytes: bytes.length,
            content: `data:${mimeType};base64,${data}`,
        });
    }
    return attachments;
}

/**
 * 把 ZCode 的 provider/model 编码为 ACP 的单一 modelId。
 *
 * @param providerId - 供应商标识。
 * @param modelId - 模型标识。
 * @returns `providerId:modelId`。
 */
export function encodeModelId(providerId: string, modelId: string): string {
    return `${providerId}:${modelId}`;
}

/**
 * 解析 ACP modelId 为 ZCode 的 provider/model。
 *
 * @param value - ACP 传来的 modelId。
 * @returns 拆分结果；格式不合法返回 null。
 */
export function parseModelId(value: string): { providerId: string; modelId: string } | null {
    const index = value.indexOf(':');
    if (index <= 0 || index === value.length - 1) return null;
    return { providerId: value.slice(0, index), modelId: value.slice(index + 1) };
}

/**
 * 模型的上下文/输出上限写成 ACP `_meta`（ACP 的模型条目只有 id/name/description）。
 *
 * ZCode 的模型目录带 `contextWindow`（例如 1M）；不转发的话 Alma 只能按默认
 * 128K 计算上下文占用，会把正常会话显示成超限。
 *
 * @param entry - ZCode 模型条目。
 * @returns `_meta` 对象；没有可转发的上限时返回 undefined。
 */
export function toAcpModelMeta(entry: ZcodeModelEntry): Record<string, unknown> | undefined {
    const meta: Record<string, unknown> = {
        ...(entry.contextWindow !== undefined && entry.contextWindow > 0 ? { contextWindow: entry.contextWindow } : {}),
        ...(entry.maxOutputTokens !== undefined && entry.maxOutputTokens > 0 ? { maxOutputTokens: entry.maxOutputTokens } : {}),
    };
    return Object.keys(meta).length === 0 ? undefined : meta;
}

/**
 * 把 ZCode 模型目录映射为 ACP `session/new` 的 models 块。
 *
 * @param settings - ZCode 的 `settings.model` 解析结果。
 * @returns ACP models 块；目录为空返回 undefined。
 */
export function toAcpModels(
    settings: ZcodeModelSettings
): { currentModelId?: string; availableModels: { modelId: string; name: string; description?: string; _meta?: Record<string, unknown> }[] } | undefined {
    if (settings.available.length === 0) return undefined;
    const availableModels = settings.available.map(entry => {
        const meta = toAcpModelMeta(entry);
        return {
            modelId: encodeModelId(entry.providerId, entry.modelId),
            name: entry.label,
            ...(entry.providerLabel === undefined ? {} : { description: entry.providerLabel }),
            ...(meta === undefined ? {} : { _meta: meta }),
        };
    });
    const current = settings.current;
    return {
        ...(current === undefined ? {} : { currentModelId: encodeModelId(current.providerId, current.modelId) }),
        availableModels,
    };
}

/**
 * 把 ZCode 当前模式映射为 ACP `session/new` 的 modes 块。
 *
 * @param current - ZCode 当前模式；缺省按 `build`。
 * @returns ACP modes 块。
 */
export function toAcpModes(current?: string): { currentModeId: string; availableModes: { id: string; name: string; description: string }[] } {
    return {
        currentModeId: isZcodeMode(current) ? current : 'build',
        availableModes: MODES.map(mode => ({ ...mode })),
    };
}

/**
 * 把 ZCode 工具名映射为 ACP 的 tool kind（用于界面图标分类）。
 *
 * 大小写与下划线不敏感：ZCode 用 `WebFetch` / `ApplyPatch`，其它 agent 用
 * `web_fetch` / `apply_patch`。
 *
 * @param toolName - ZCode 工具名。
 * @returns ACP kind：read/edit/execute/search/other 等。
 */
export function toolKind(toolName: string): string {
    const name = toolName.toLowerCase().replace(/_/gu, '');
    if (name === 'bash' || name === 'powershell' || name === 'execommand' || name === 'writestdin') return 'execute';
    if (name === 'read' || name === 'readimage') return 'read';
    if (name === 'write' || name === 'edit' || name === 'applypatch' || name === 'notebookedit') return 'edit';
    if (name === 'glob' || name === 'grep' || name === 'websearch' || name === 'webfetch') return 'search';
    return 'other';
}

/**
 * 把 ZCode 权限交互请求映射为 ACP `session/request_permission` 参数。
 *
 * @param params - ZCode `interaction/requestPermission` 的参数。
 * @returns ACP 请求参数。
 */
export function toAcpPermissionRequest(params: Record<string, unknown>): Record<string, unknown> {
    const toolCallId = str(params.toolCallId) || str(params.requestId) || 'tool-call';
    const toolName = str(params.toolName) || 'Tool';
    return {
        sessionId: str(params.sessionId),
        toolCall: {
            toolCallId,
            title: toolName,
            kind: toolKind(toolName),
            rawInput: params.input ?? {},
        },
        options: [
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'allow_always', name: 'Allow in this session', kind: 'allow_always' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
        ],
    };
}

/**
 * 把 ZCode 提问/计划交互请求映射为 ACP `session/request_permission` 参数。
 *
 * 使用 Alma 的 `_meta.claudeCode.askUserQuestion` 形状：Alma 会把它渲染成提问卡，
 * 回答放在 permission outcome 的 `_meta` 里返回；计划审阅同样走权限请求，
 * 由调用方按 `schema.interaction` 区分应答。
 *
 * @param params - ZCode `interaction/requestUserInput` 的参数。
 * @returns ACP 请求参数。
 */
export function toAcpQuestionRequest(params: Record<string, unknown>): Record<string, unknown> {
    const toolCallId = str(params.toolCallId) || str(params.requestId) || 'question';
    const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
    const questions = rawQuestions
        .map(raw => {
            const question = obj(raw);
            const optionsRaw = Array.isArray(question.options) ? question.options : [];
            const options = optionsRaw
                .map(optionRaw => {
                    const option = obj(optionRaw);
                    return {
                        label: str(option.label),
                        ...(str(option.description) === '' ? {} : { description: str(option.description) }),
                    };
                })
                .filter(option => option.label !== '');
            return {
                question: str(question.question),
                header: str(question.header) || 'Question',
                multiSelect: question.multiSelect === true,
                ...(options.length === 0 ? {} : { options }),
            };
        })
        .filter(question => question.question !== '');
    const toolName = str(params.toolName) || 'AskUserQuestion';
    return {
        sessionId: str(params.sessionId),
        toolCall: {
            toolCallId,
            title: toolName,
            kind: 'other',
            rawInput: params.schema ?? {},
        },
        options: [
            { optionId: 'allow_once', name: 'Continue', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Cancel', kind: 'reject_once' },
        ],
        _meta: {
            claudeCode: {
                askUserQuestion: {
                    questions,
                    allowCustomAnswer: true,
                },
            },
        },
    };
}

/**
 * 把 ACP 权限结果转换为 ZCode 的权限交互应答。
 *
 * @param response - ACP `session/request_permission` 的 result。
 * @returns ZCode `interaction.respond` 的结果。
 */
export function permissionOutcomeToZcode(response: unknown): Record<string, unknown> {
    const outcome = obj(obj(response).outcome);
    const selected = str(outcome.outcome) === 'selected' ? str(outcome.optionId) : '';
    if (selected === 'allow_once' || selected === 'allow_always') return { optionId: 'allowOnce' };
    return { action: 'decline' };
}

/**
 * 把 ACP 提问结果转换为 ZCode 的提问/计划交互应答。
 *
 * @param response - ACP `session/request_permission` 的 result。
 * @param isPlan - 是否计划审阅（`schema.interaction === 'plan_approval'`）。
 * @returns ZCode `interaction.respond` 的结果。
 */
export function questionOutcomeToZcode(response: unknown, isPlan: boolean): Record<string, unknown> {
    const result = obj(response);
    const outcome = obj(result.outcome);
    const outcomeKind = str(outcome.outcome);
    if (outcomeKind === 'cancelled') return { action: 'cancel' };
    const selected = outcomeKind === 'selected' ? str(outcome.optionId) : '';
    const allowed = selected === 'allow_once' || selected === 'allow_always';
    if (!allowed) return { action: 'decline' };
    const meta = obj(outcome._meta);
    const answersRaw = obj(obj(obj(meta.claudeCode).askUserQuestion).answers);
    const answers: Record<string, string> = {};
    for (const [key, value] of Object.entries(answersRaw)) {
        if (typeof value === 'string' && value !== '') answers[key] = value;
        else if (Array.isArray(value)) {
            const joined = value.filter((item): item is string => typeof item === 'string' && item !== '').join(', ');
            if (joined !== '') answers[key] = joined;
        }
    }
    // Alma 的 decline / timeout / no-window 会返回 selected allow 但不带答案。ZCode 的
    // AskUserQuestion 要求非空 answers，accept 空对象会变成工具错误并诱发重问；改回 decline。
    if (Object.keys(answers).length === 0) return { action: 'decline' };
    if (isPlan) {
        const answer = Object.values(answers)[0]?.trim() ?? '';
        if (answer === '') return { action: 'decline' };
        return { action: 'accept', content: { answer: answer.toLowerCase() === 'approve' ? 'approve' : answer } };
    }
    return { action: 'accept', content: { answers } };
}

/**
 * 把 ZCode `tool.updated` / `permission.resolved` 事件映射为 ACP `session/update` 的工具更新。
 *
 * 真实 ZCode 的 `tool.updated` 按 `kind` 区分：`scheduled` 登记调用（参数可能被省略，
 * 见 `toolInputFromEvent`）、`result` 带 `{success, content}`、`error` 带错误对象、
 * `batch` 只是汇总。登记与收尾都可能先到；旧的 `status`/`output` 形状仍然支持。
 *
 * @param event - ZCode 事件。
 * @param seen - 已发送过 `tool_call` 的 callId 集合（原地更新）。
 * @param inputs - `toolInputFromEvent` 累积的工具参数；缺省只能用事件自带的 input。
 * @param names - 已见过工具名的 callId 映射（原地更新）；progress/result 不带 toolName 时从这里取，避免退化成 `'Tool'`。
 * @returns ACP update；不是工具事件或缺少 callId 返回 null。
 */
export function toolUpdateFromEvent(
    event: ZcodeEvent,
    seen: Set<string>,
    inputs?: ReadonlyMap<string, StreamedToolInput>,
    names?: Map<string, string>
): Record<string, unknown> | null {
    const payload = obj(event.payload);
    const toolCallId = str(payload.toolCallId);
    if (toolCallId === '') return null;
    if (event.type === 'permission.resolved') {
        // 被拒绝的调用不一定再有工具结果；把已登记的调用收尾为失败。
        if (str(payload.decision) !== 'deny' || !seen.has(toolCallId)) return null;
        return { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', ...toolContent(str(payload.reason) || 'Permission denied') };
    }
    if (event.type !== 'tool.updated') return null;
    const kind = str(payload.kind);
    const streamed = inputs?.get(toolCallId);
    const explicitName = str(payload.toolName) || str(streamed?.toolName);
    const rememberedName = names?.get(toolCallId);
    const toolName = explicitName || rememberedName || 'Tool';
    if (explicitName !== '' && names !== undefined && names.size < 5000) names.set(toolCallId, explicitName);
    let text = '';
    let failed = false;
    let terminal = false;
    let progress = false;
    if (kind === 'result') {
        terminal = true;
        const result = obj(payload.result);
        failed = result.success === false;
        text = toolResultText(result);
    } else if (kind === 'error') {
        terminal = true;
        failed = true;
        text = toolErrorText(obj(payload.error));
    } else if (kind === 'progress') {
        // 长命令跑在中途的进度：带出可见输出，并让桌面看到活动（Alma 的流空闲计时
        // 靠事件重置，否则长时间的 Bash 会被当成“工具没有输出”掐断）。
        progress = true;
        text = toolProgressText(payload);
    } else if (kind === '') {
        // 旧形状：没有 kind，用 status / output 表示状态。
        const output = payload.output ?? payload.result;
        const status = str(payload.status);
        failed = payload.isError === true || status === 'error' || status === 'failed';
        terminal = (output !== undefined && output !== null) || failed || status === 'completed' || status === 'done';
        if (output !== undefined && output !== null) text = typeof output === 'string' ? output : stringify(output);
    }
    // Alma's ACP extension conventions: a child tool call names its parent Task via
    // `_meta.claudeCode.parentToolUseId`, and an Agent/Task tool result that detached
    // a background subagent reports `toolResponse.isAsync` so the Task card stays
    // running until the background work returns.
    const claudeCode: Record<string, unknown> = {};
    const parentToolCallId = str(payload.parentToolCallId);
    if (parentToolCallId !== '') claudeCode.parentToolUseId = parentToolCallId;
    const lowerName = toolName.toLowerCase();
    const rawResult = obj(payload.result);
    const structuredAsync = rawResult.status === 'async_launched' || rawResult.isAsync === true;
    if (
        kind === 'result' &&
        (lowerName === 'agent' || lowerName === 'task') &&
        (/async agent launched/iu.test(text) || /resumed it in the background/iu.test(text) || structuredAsync)
    ) {
        claudeCode.toolResponse = { isAsync: true, status: 'async_launched' };
    }
    const meta: Record<string, unknown> = Object.keys(claudeCode).length === 0 ? {} : { _meta: { claudeCode } };
    // ZCode 镜像子会话工具事件时附带的子代理身份（供后端精确归属，不靠工具名猜测）。
    if (str(payload.agentId) !== '' || str(payload.childSessionId) !== '' || str(payload.source) === 'subagent') {
        const info: Record<string, unknown> = {};
        for (const key of ['agentId', 'agentType', 'childSessionId', 'childToolCallId', 'description', 'source']) {
            if (str(payload[key]) !== '') info[key] = payload[key];
        }
        if (payload.background === true) info.background = true;
        meta._meta = { ...obj(meta._meta), zcodeSubagent: info };
    }
    if (!seen.has(toolCallId)) {
        seen.add(toolCallId);
        const input = streamed?.input ?? payload.input ?? payload.arguments ?? streamed?.raw ?? {};
        return {
            sessionUpdate: 'tool_call',
            toolCallId,
            title: toolName,
            kind: toolKind(toolName),
            status: !terminal ? 'in_progress' : failed ? 'failed' : 'completed',
            rawInput: input,
            ...(terminal && text !== '' ? { rawOutput: text } : {}),
            ...meta,
        };
    }
    if (progress) {
        return { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress', ...toolContent(text), ...meta };
    }
    if (!terminal) return null;
    return {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: failed ? 'failed' : 'completed',
        ...toolContent(text),
        ...meta,
    };
}

/** 工具参数在 `model.streaming` 里按 callId 累积的中间状态。 */
export interface StreamedToolInput {
    toolName: string;
    /** `tool_input_delta` 拼出的原始 JSON 文本。 */
    raw: string;
    /** 完整参数：`tool_call` 事件给的 `input`，或 deltas 的解析结果。 */
    input?: unknown;
}

/**
 * 从 `model.streaming` 累积工具参数。
 *
 * ZCode 先流式发出 `tool_input_start/delta/end` 和带完整 `input` 的 `tool_call`，之后的
 * `tool.updated` scheduled 事件会省略参数（`inputOmitted: true, inputRef: "model_stream"`），
 * 所以 `rawInput` 只能从这里取。
 *
 * @param event - ZCode 事件。
 * @param inputs - 按 callId 累积的状态（原地更新）。
 */
export function toolInputFromEvent(event: ZcodeEvent, inputs: Map<string, StreamedToolInput>): void {
    if (event.type !== 'model.streaming') return;
    const payload = obj(event.payload);
    const toolCallId = str(payload.toolCallId);
    if (toolCallId === '') return;
    const kind = str(payload.kind);
    if (kind === 'tool_input_delta') {
        const current = inputs.get(toolCallId) ?? { toolName: str(payload.toolName), raw: '' };
        current.raw += str(payload.delta);
        inputs.set(toolCallId, current);
        return;
    }
    if (kind !== 'tool_input_start' && kind !== 'tool_input_end' && kind !== 'tool_call') return;
    const current = inputs.get(toolCallId) ?? { toolName: str(payload.toolName), raw: '' };
    if (current.toolName === '') current.toolName = str(payload.toolName);
    if (payload.input !== undefined) current.input = payload.input;
    else if (current.input === undefined && current.raw !== '') {
        try {
            current.input = JSON.parse(current.raw);
        } catch {
            current.input = current.raw;
        }
    }
    inputs.set(toolCallId, current);
}

/** 工具结果文本的 ACP content 块；空文本不带 content。 */
function toolContent(text: string): Record<string, unknown> {
    return text === '' ? {} : { content: [{ type: 'content', content: { type: 'text', text: text.length <= 8_000 ? text : `${text.slice(0, 8_000)}…` } }] };
}

/** 进度事件的可读文本：输出预览优先，没有时退回 stdout/stderr 尾部。 */
function toolProgressText(payload: Record<string, unknown>): string {
    const preview = obj(payload.outputPreview);
    const text = str(preview.text) || str(preview.fullText);
    if (text !== '') return text;
    return [str(payload.stdoutTail), str(payload.stderrTail)].filter(part => part !== '').join('\n');
}

/**
 * 从 ZCode 工具结果里取可读文本。
 *
 * `result.content` 可能是字符串、内容块数组或对象；没有 content 时退回 error / message，
 * 都没有再整体 JSON（老形状）。
 */
export function toolResultText(result: Record<string, unknown>): string {
    for (const key of ['content', 'error', 'message', 'stderr', 'output']) {
        const value = result[key];
        if (value !== undefined && value !== null) return contentText(value);
    }
    return Object.keys(result).length === 0 ? '' : stringify(result);
}

/** ZCode `tool.updated` error 的错误对象：message 为主，带 detail 或底层原因。 */
function toolErrorText(error: Record<string, unknown>): string {
    const detail = str(error.detail) || str(error.underlyingErrorDetail);
    const cause = str(error.underlyingErrorMessage);
    return [str(error.message) || 'Tool failed', detail, cause === detail ? '' : cause].filter(Boolean).join('\n');
}

/**
 * 把内容归一为纯文本：字符串原样，数组逐项换行拼接，`{text}` / `{content: {text}}`
 * 这类内容块取文本，其它对象退回 JSON。
 */
export function contentText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join('\n');
    if (value !== null && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if (typeof record.text === 'string') return record.text;
        if (record.content !== undefined) return contentText(record.content);
        return stringify(record);
    }
    return value === undefined || value === null ? '' : String(value);
}

function stringify(value: unknown): string {
    try {
        return JSON.stringify(value) ?? '';
    } catch {
        return String(value);
    }
}

/**
 * 取 `turn.completed` 事件的助手正文。
 *
 * @param event - ZCode 事件。
 * @returns 正文；非完成事件或空正文返回空串。
 */
export function assistantTextFromCompleted(event: ZcodeEvent): string {
    if (event.type !== 'turn.completed') return '';
    return str(obj(event.payload).response);
}

/** `model.streaming` 里的增量片段：推理思考或最终回答正文。 */
export interface StreamChunk {
    /** reasoning 进入思考区，text 进入回答正文。 */
    kind: 'reasoning' | 'text';
    delta: string;
}

/**
 * 把 ZCode 的 `model.streaming` 事件映射为增量文本。
 *
 * ZCode 流式事件 `kind` 包含 `text_delta` 与 `reasoning_delta`（以及成对的
 * start/end、工具输入等）；这里只取有内容的文本增量，其余由工具事件与
 * `turn.completed` 处理。
 *
 * @param event - ZCode 事件。
 * @returns 增量；不是流式文本事件或内容为空返回 null。
 */
export function streamChunkFromEvent(event: ZcodeEvent): StreamChunk | null {
    if (event.type !== 'model.streaming') return null;
    const payload = obj(event.payload);
    const delta = str(payload.delta);
    if (delta === '') return null;
    const kind = str(payload.kind);
    if (kind === 'reasoning_delta') return { kind: 'reasoning', delta };
    if (kind === 'text_delta') return { kind: 'text', delta };
    return null;
}

/**
 * 取事件时间（毫秒）。
 *
 * @param event - ZCode 事件。
 * @returns 毫秒时间；缺失用当前时间。
 */
export function eventTime(event: ZcodeEvent): number {
    const time = num(event.timestamp);
    return time > 0 ? time : Date.now();
}
