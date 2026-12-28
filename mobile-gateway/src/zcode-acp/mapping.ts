/**
 * ZCode Protocol ↔ ACP 的纯映射函数。
 *
 * 只做数据形状转换，不发起 I/O，便于用表驱动单测覆盖：模型/模式目录、prompt
 * 文本提取、权限与提问请求/应答、工具事件更新。所有 ACP 字段名以 Alma 使用的
 * `@agentclientprotocol/sdk` / `acp-ai-provider` 为准。
 *
 * @module dsh-remote/zcode-acp/mapping
 */
import { num, obj, str, type ZcodeEvent, type ZcodeModelSettings } from '../integrations/zcode/protocol.ts';

/** ACP 协议版本（与 Alma Go 客户端一致）。 */
export const ACP_PROTOCOL_VERSION = 1;

/** ZCode 的权限模式 → ACP mode 目录。 */
const MODES: readonly { id: string; name: string; description: string }[] = [
    { id: 'build', name: 'Ask before changes', description: 'Ask before each file changes.' },
    { id: 'guarded', name: 'Autonomous mode', description: 'Ask when there is risk.' },
    { id: 'plan', name: 'Plan mode', description: 'Inspect the code and present a plan before editing.' },
    { id: 'yolo', name: 'Full access', description: 'Edit and run commands with fewer confirmations.' },
];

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
 * 把 ZCode 模型目录映射为 ACP `session/new` 的 models 块。
 *
 * @param settings - ZCode 的 `settings.model` 解析结果。
 * @returns ACP models 块；目录为空返回 undefined。
 */
export function toAcpModels(
    settings: ZcodeModelSettings
): { currentModelId?: string; availableModels: { modelId: string; name: string; description?: string }[] } | undefined {
    if (settings.available.length === 0) return undefined;
    const availableModels = settings.available.map(entry => ({
        modelId: encodeModelId(entry.providerId, entry.modelId),
        name: entry.label,
        ...(entry.providerLabel === undefined ? {} : { description: entry.providerLabel }),
    }));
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
    const known = MODES.some(mode => mode.id === current);
    return {
        currentModeId: known && current !== undefined ? current : 'build',
        availableModes: MODES.map(mode => ({ ...mode })),
    };
}

/**
 * 把 ZCode 工具名映射为 ACP 的 tool kind（用于界面图标分类）。
 *
 * @param toolName - ZCode 工具名。
 * @returns ACP kind：read/edit/execute/search/other 等。
 */
export function toolKind(toolName: string): string {
    const name = toolName.toLowerCase();
    if (name === 'bash' || name === 'powershell' || name === 'exec_command' || name === 'write_stdin') return 'execute';
    if (name === 'read' || name === 'read_image') return 'read';
    if (name === 'write' || name === 'edit' || name === 'apply_patch' || name === 'notebookedit') return 'edit';
    if (name === 'glob' || name === 'grep' || name === 'web_search' || name === 'web_fetch') return 'search';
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
    const selected = str(outcome.outcome) === 'selected' ? str(outcome.optionId) : '';
    const allowed = selected === 'allow_once' || selected === 'allow_always';
    if (!allowed) return { action: 'decline' };
    if (isPlan) return { action: 'accept', content: { answer: 'approve' } };
    const meta = obj(result.outcome && typeof result.outcome === 'object' ? (result.outcome as Record<string, unknown>)._meta : undefined);
    const answersRaw = obj(obj(obj(meta.claudeCode).askUserQuestion).answers);
    const answers: Record<string, string> = {};
    for (const [key, value] of Object.entries(answersRaw)) {
        if (typeof value === 'string' && value !== '') answers[key] = value;
        else if (Array.isArray(value)) {
            const joined = value.filter((item): item is string => typeof item === 'string' && item !== '').join(', ');
            if (joined !== '') answers[key] = joined;
        }
    }
    return { action: 'accept', content: { answers } };
}

/**
 * 把 ZCode `tool.updated` 事件映射为 ACP `session/update` 的工具更新。
 *
 * @param event - ZCode 事件。
 * @param seen - 已发送过 `tool_call` 的 callId 集合（原地更新）。
 * @returns ACP update；不是工具事件或缺少 callId 返回 null。
 */
export function toolUpdateFromEvent(event: ZcodeEvent, seen: Set<string>): Record<string, unknown> | null {
    if (event.type !== 'tool.updated') return null;
    const payload = obj(event.payload);
    const toolCallId = str(payload.toolCallId);
    if (toolCallId === '') return null;
    const toolName = str(payload.toolName) || 'Tool';
    const output = payload.output ?? payload.result;
    const status = str(payload.status);
    const isError = payload.isError === true || status === 'error' || status === 'failed';
    const finished = (output !== undefined && output !== null) || isError || status === 'completed' || status === 'done';
    if (!seen.has(toolCallId)) {
        seen.add(toolCallId);
        return {
            sessionUpdate: 'tool_call',
            toolCallId,
            title: toolName,
            kind: toolKind(toolName),
            status: finished ? (isError ? 'failed' : 'completed') : 'in_progress',
            rawInput: payload.input ?? payload.arguments ?? {},
            ...(finished && output !== undefined ? { rawOutput: output } : {}),
        };
    }
    if (!finished) return null;
    let text = '';
    if (typeof output === 'string') text = output;
    else if (output !== undefined && output !== null) {
        try {
            text = JSON.stringify(output);
        } catch {
            text = String(output);
        }
    }
    return {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: isError ? 'failed' : 'completed',
        ...(text === '' ? {} : { content: [{ type: 'content', content: { type: 'text', text: text.length <= 8_000 ? text : `${text.slice(0, 8_000)}…` } }] }),
    };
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
