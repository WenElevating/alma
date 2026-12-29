/**
 * Alma 本机 API 与 `/ws/threads` 事件的宿主 DTO。
 *
 * 这些类型只允许出现在 `integrations/alma/` 内：上层业务与 `mobile-protocol` 不
 * 认识 Alma 字段；所有外部输入都在解析函数里做防御性归一，缺字段按缺省处理，
 * 不把未校验的 JSON 直接传入投影与网关。
 *
 * @module dsh-remote/integrations/alma/types
 */

/** 宽松取对象：非对象、数组、null 一律给空对象。 */
export function obj(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** 宽松取字符串：只认 string，其余给空串。 */
export function str(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

/** 宽松取有限数字：其余给 0。 */
export function num(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** 宽松取布尔：只认 true。 */
export function bool(value: unknown): boolean {
    return value === true;
}

/** 宽松取字符串数组：只保留字符串项。 */
export function strArray(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** Alma 工作区行（`GET /api/workspaces`）。 */
export interface AlmaWorkspace {
    /** 工作区 id（Alma 生成，wire 层原样作为 workspace_id）。 */
    id: string;
    /** 展示名。 */
    name: string;
    /** 本地绝对路径。 */
    path: string;
    /** 是否临时工作区。 */
    isTemporary: boolean;
    /** 是否在列表中显示。 */
    showInList: boolean;
    /** 是否已归档（归档工作区不暴露给手机）。 */
    archived: boolean;
    /** 线程数（列表附加字段，可能缺省）。 */
    threadCount: number;
}

/** Alma 线程行（`GET /api/threads` / `POST /api/threads`）。 */
export interface AlmaThread {
    /** 线程 id。 */
    id: string;
    /** 标题。 */
    title: string;
    /** `providerId:modelId` 或 null。 */
    model: string | null;
    /** 工作区 id 或 null（无项目的线程）。 */
    workspaceId: string | null;
    /** 是否正在生成。 */
    isGenerating: boolean;
    /** 列表行 `blank`：还没有任何消息且未在生成（空白会话占位）；列表与 `?ids=` 响应才带。 */
    blank?: boolean;
    /** 思考强度档位。 */
    reasoningEffort: string | null;
    /** 线程 metadata（开放 JSON）。 */
    metadata: Record<string, unknown>;
    /** 创建时间（毫秒）。 */
    createdAt: number;
    /** 更新时间（毫秒）。 */
    updatedAt: number;
}

/** Alma 线程详情（`GET /api/threads/:id`），含 active path 消息。 */
export interface AlmaThreadDetail extends AlmaThread {
    /** active path 上的消息，按顺序排列。 */
    messages: AlmaMessageRow[];
    messagesOffset?: number;
    messagesTotal?: number;
}

/** Alma UIMessage 的一个 part。 */
export interface AlmaPart {
    /** part 类型：`text`、`reasoning`、`file`、`step-start`、`tool-*`、`dynamic-tool` 等。 */
    type: string;
    /** 文本 / 思考正文。 */
    text: string;
    /** 工具调用 id。 */
    toolCallId: string;
    /** 工具名（`dynamic-tool` 显式携带）。 */
    toolName: string;
    /** 工具入参（开放 JSON）。 */
    input: unknown;
    /** 工具状态（`output-available`、`output-error`、`approval-requested` 等）。 */
    state: string;
    /** 工具输出（开放 JSON）。 */
    output: unknown;
    /** 工具错误文本。 */
    errorText: string;
    /** 媒体类型（file part）。 */
    mediaType: string;
    /** 文件 URL（file part）。 */
    url: string;
    /** 文件名（file part）。 */
    filename: string;
    /** 网关上传时写入的规范附件 id（`sha256:<hex>`）；桌面自带图片可能没有。 */
    attachmentId: string;
    /** 图片字节数；未知为 0。 */
    bytes: number;
    /** 图片宽高；未知为 0。 */
    width: number;
    height: number;
    /** 子智能体归属工具调用 id。 */
    parentToolCallId: string;
    /** ACP 异步后台子代理启动标记（可选，由 parsePart 归一）。 */
    asyncAgentLaunched?: boolean;
}

/** Alma 一条消息行（`chat_messages` 行）。 */
export interface AlmaMessageRow {
    /** 数据库行 id。 */
    id: string;
    /** 所属线程 id。 */
    threadId: string;
    /** UIMessage id（客户端乐观消息身份，手机队列项与它对齐）。 */
    messageId: string;
    /** 角色：`user` / `assistant` / `system`。 */
    role: string;
    /** 消息 parts。 */
    parts: AlmaPart[];
    /** 消息 metadata（开放 JSON）。 */
    metadata: Record<string, unknown>;
    /** 时间（毫秒）。 */
    timestamp: number;
}

/** Alma 模型目录条目（`GET /api/models` 的 `data[]`）。 */
export interface AlmaModel {
    /** 供应商标识。 */
    providerId: string;
    /** 供应商展示名。 */
    providerName: string;
    /** 供应商类型（如 `acp`、`custom`）。 */
    providerType: string;
    /** 模型标识。 */
    id: string;
    /** 模型展示名。 */
    name: string;
    /** 可选描述。 */
    description: string;
    /** 模型能力（思考档位、上下文窗口等）。 */
    capabilities: AlmaModelCapabilities;
}

/** Alma 模型能力子集（只取适配器会用到的字段）。 */
export interface AlmaModelCapabilities {
    /** 是否支持思考。 */
    reasoning: boolean;
    /** 标准思考档位（缺省时由适配器补默认档）。 */
    reasoningLevels: string[];
    /** ACP Agent 自报的思考档位。 */
    acpEffortLevels: string[];
}

/** Alma 图片上传结果（`POST /api/attachments/image`）。 */
export interface AlmaUploadedImage {
    /** 可直接写进消息 file part 的本机 URL。 */
    url: string;
    /** 落盘文件名（gallery cache 下的内容寻址名）。 */
    filename: string;
    /** 归一后的媒体类型。 */
    mediaType: string;
    /** 图片宽高（像素）；解码失败时为 0。 */
    width: number;
    height: number;
    /** 磁盘路径（仅本机；不外传）。 */
    filePath?: string;
}

/** Alma 最近一轮 assistant usage（`context-usage` 的可选派生字段）。 */
export interface AlmaLastUsage {
    /** 本轮输入 token。 */
    inputTokens?: number;
    /** 本轮输出 token。 */
    outputTokens?: number;
    /** 命中缓存的输入 token。 */
    cachedInputTokens?: number;
    /** 思考 token。 */
    reasoningTokens?: number;
    /** 解码速度（token/s）。 */
    tokensPerSecond?: number;
    /** 首 token 延迟。 */
    timeToFirstTokenMs?: number;
    /** 解码阶段耗时。 */
    streamingDurationMs?: number;
}

/** Alma 上下文用量（`GET /api/threads/:id/context-usage`）。 */
export interface AlmaContextUsage {
    /** 使用百分比。 */
    usagePercent: number;
    /** 已用 token。 */
    totalTokens: number;
    /** 上下文窗口。 */
    contextWindow: number;
    /** 最近一轮 assistant usage；老宿主没有。 */
    lastUsage?: AlmaLastUsage;
}

/** Alma 手动压缩结果（`POST /api/threads/:id/compact`）。 */
export interface AlmaCompactResult {
    /** 是否压成。 */
    success: boolean;
    /** 折叠的消息数。 */
    compactedCount: number;
    /** 估算节省的 token。 */
    savedTokens: number;
    /** 失败/无操作代码（`nothing_to_compact` / `already_compacting` 等）。 */
    code: string;
    /** 错误文本。 */
    error: string;
}

/** Alma 待决工具审批（`GET /api/handoff/tool-approvals`）。 */
export interface AlmaApprovalRequest {
    /** 请求 id。 */
    requestId: string;
    /** 来源：`bash` / `acp` / `ptc`。 */
    source: string;
    /** 标题。 */
    title: string;
    /** 完整消息（含命令/风险说明）。 */
    message: string;
    /** 关联线程 id。 */
    threadId: string;
    /** 元数据（toolCallId、toolName、command、riskLevel 等）。 */
    metadata: Record<string, unknown>;
}

/** Alma 提问的单个选项。 */
export interface AlmaQuestionOption {
    /** 选项标签（也是回传值）。 */
    label: string;
    /** 选项说明。 */
    description: string;
}

/** Alma 提问的单个问题。 */
export interface AlmaQuestionItem {
    /** 问题组标题。 */
    header: string;
    /** 题干。 */
    question: string;
    /** 是否多选。 */
    multiSelect: boolean;
    /** 是否允许自填。 */
    allowCustomAnswer: boolean;
    /** 选项。 */
    options: AlmaQuestionOption[];
}

/** Alma 待回答提问（`GET /api/handoff/user-questions`）。 */
export interface AlmaQuestionRequest {
    /** 请求 id。 */
    requestId: string;
    /** 来源：`claude` / `codex`。 */
    source: string;
    /** 问题数组。 */
    questions: AlmaQuestionItem[];
    /** 关联线程 id。 */
    threadId: string;
    /** 元数据（toolCallId 等）。 */
    metadata: Record<string, unknown>;
}

/** Alma 任务清单条目（`GET /api/todos?threadId=`）。 */
export interface AlmaTodoItem {
    /** 任务描述。 */
    content: string;
    /** 状态：`pending` / `in_progress` / `completed`。 */
    status: string;
}

/** Alma 健康检查结果（`GET /api/health`）。 */
export interface AlmaHealth {
    /** `ok` 表示健康。 */
    status: string;
    /** 展示名。 */
    name: string;
    instanceId?: string;
    /** 安装级设备 id。 */
    deviceId: string;
    /** 服务器版本。 */
    version: string;
}

/** `/ws/threads` 与 handoff WS 的一帧。 */
export interface AlmaWsFrame {
    /** 帧类型。 */
    type: string;
    /** 帧数据（按 type 各自解释）。 */
    data: unknown;
    /** 服务器时间（ISO 字符串）。 */
    timestamp: string;
}

/** 把毫秒时间戳或 ISO 字符串归一为毫秒；非法值回退到 fallback。 */
export function timeMs(value: unknown, fallback = Date.now()): number {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value > 0 ? value : fallback;
    }
    if (typeof value === 'string' && value !== '') {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return fallback;
}

/**
 * 解析工作区行。
 *
 * @param value - 未受信任的 API 行。
 * @returns 合法工作区；缺 id 或路径时返回 null。
 */
export function parseWorkspace(value: unknown): AlmaWorkspace | null {
    const row = obj(value);
    const id = str(row.id);
    const path = str(row.path);
    if (id === '' || path === '') return null;
    return {
        id,
        name: str(row.name) || path,
        path,
        isTemporary: bool(row.isTemporary),
        showInList: row.showInList !== false,
        archived: row.archivedAt !== null && row.archivedAt !== undefined && row.archivedAt !== '',
        threadCount: num(row.threadCount),
    };
}

/**
 * 解析线程行。
 *
 * @param value - 未受信任的 API 行。
 * @returns 合法线程；缺 id 时返回 null。
 */
export function parseThread(value: unknown): AlmaThread | null {
    const row = obj(value);
    const id = str(row.id);
    if (id === '') return null;
    return {
        id,
        title: str(row.title),
        model: typeof row.model === 'string' && row.model !== '' ? row.model : null,
        workspaceId: typeof row.workspaceId === 'string' && row.workspaceId !== '' ? row.workspaceId : null,
        isGenerating: bool(row.isGenerating),
        ...(row.blank === true ? { blank: true } : {}),
        reasoningEffort: typeof row.reasoningEffort === 'string' && row.reasoningEffort !== '' ? row.reasoningEffort : null,
        metadata: obj(row.metadata),
        createdAt: timeMs(row.createdAt, 0),
        updatedAt: timeMs(row.updatedAt, 0),
    };
}

/**
 * 解析消息行。
 *
 * @param value - 未受信任的 API 行。
 * @returns 合法消息行；缺 id 或消息体时返回 null。
 */
export function parseMessageRow(value: unknown): AlmaMessageRow | null {
    const row = obj(value);
    const id = str(row.id);
    const message = obj(row.message);
    const messageId = str(message.id);
    if (id === '' || messageId === '') return null;
    const partsRaw = Array.isArray(message.parts) ? message.parts : [];
    return {
        id,
        threadId: str(row.threadId),
        messageId,
        role: str(message.role) || 'assistant',
        parts: partsRaw.map(parsePart),
        metadata: obj(row.metadata),
        timestamp: timeMs(row.timestamp ?? row.createdAt),
    };
}

/**
 * 解析 UIMessage part。
 *
 * @param value - 未受信任的 part。
 * @returns 归一后的 part；缺失字段取安全缺省。
 */
export function parsePart(value: unknown): AlmaPart {
    const part = obj(value);
    const type = str(part.type);
    let toolName = str(part.toolName);
    if (toolName === '' && type.startsWith('tool-')) {
        toolName = type.slice('tool-'.length);
    }
    return {
        type,
        text: str(part.text),
        toolCallId: str(part.toolCallId),
        toolName,
        input: part.input ?? part.rawInput ?? null,
        state: str(part.state),
        output: part.output ?? null,
        errorText: str(part.errorText),
        mediaType: str(part.mediaType),
        url: str(part.url),
        filename: str(part.filename),
        attachmentId: str(part.attachmentId),
        bytes: num(part.bytes),
        width: num(part.width),
        height: num(part.height),
        parentToolCallId: str(part.parentToolCallId),
        asyncAgentLaunched: part.asyncAgentLaunched === true,
    };
}

/**
 * 解析线程详情（含 active path 消息）。
 *
 * @param value - 未受信任的 API 响应。
 * @returns 线程详情；缺线程 id 时返回 null。
 */
export function parseThreadDetail(value: unknown): AlmaThreadDetail | null {
    const thread = parseThread(value);
    if (thread === null) return null;
    const rows = Array.isArray(obj(value).messages) ? (obj(value).messages as unknown[]) : [];
    const messages: AlmaMessageRow[] = [];
    for (const row of rows) {
        const parsed = parseMessageRow(row);
        if (parsed !== null) messages.push(parsed);
    }
    const offset = obj(value).messagesOffset;
    const total = obj(value).messagesTotal;
    if (rows.length !== messages.length) return null;
    return {
        ...thread,
        messages,
        ...(typeof offset === 'number' ? { messagesOffset: offset } : {}),
        ...(typeof total === 'number' ? { messagesTotal: total } : {}),
    };
}

/**
 * 解析模型条目。
 *
 * @param value - 未受信任的 API 行。
 * @returns 合法模型；缺 providerId 或 id 时返回 null。
 */
export function parseModel(value: unknown): AlmaModel | null {
    const row = obj(value);
    const providerId = str(row.providerId);
    const id = str(row.id);
    if (providerId === '' || id === '') return null;
    const capabilities = obj(row.capabilities);
    return {
        providerId,
        providerName: str(row.providerName) || providerId,
        providerType: str(row.providerType),
        id,
        name: str(row.name) || id,
        description: str(row.description),
        capabilities: {
            reasoning: bool(capabilities.reasoning),
            reasoningLevels: strArray(capabilities.reasoningLevels),
            acpEffortLevels: strArray(capabilities.acpEffortLevels),
        },
    };
}

/**
 * 解析待决审批请求。
 *
 * @param value - 未受信任的 API 行。
 * @returns 合法审批请求；缺 requestId 时返回 null。
 */
export function parseApprovalRequest(value: unknown): AlmaApprovalRequest | null {
    const row = obj(value);
    const requestId = str(row.requestId);
    if (requestId === '') return null;
    return {
        requestId,
        source: str(row.source),
        title: str(row.title),
        message: str(row.message),
        threadId: str(row.threadId),
        metadata: obj(row.metadata),
    };
}

/**
 * 解析提问请求。
 *
 * @param value - 未受信任的 API 行。
 * @returns 合法提问请求；缺 requestId 时返回 null。
 */
export function parseQuestionRequest(value: unknown): AlmaQuestionRequest | null {
    const row = obj(value);
    const requestId = str(row.requestId);
    if (requestId === '') return null;
    const questionsRaw = Array.isArray(row.questions) ? row.questions : [];
    const questions: AlmaQuestionItem[] = [];
    for (const raw of questionsRaw) {
        const item = obj(raw);
        const question = str(item.question);
        if (question === '') continue;
        const optionsRaw = Array.isArray(item.options) ? item.options : [];
        const options: AlmaQuestionOption[] = [];
        for (const optionRaw of optionsRaw) {
            const option = obj(optionRaw);
            const label = str(option.label);
            if (label === '') continue;
            options.push({ label, description: str(option.description) });
        }
        questions.push({
            header: str(item.header),
            question,
            multiSelect: bool(item.multiSelect),
            allowCustomAnswer: item.allowCustomAnswer !== false,
            options,
        });
    }
    return {
        requestId,
        source: str(row.source),
        questions,
        threadId: str(row.threadId),
        metadata: obj(row.metadata),
    };
}

/**
 * 解析任务清单条目数组。
 *
 * @param value - 未受信任的 API 响应。
 * @returns 归一后的任务项（未知状态按 pending 处理，空内容丢弃）。
 */
export function parseTodoList(value: unknown): AlmaTodoItem[] {
    const rows = Array.isArray(obj(value).todos) ? (obj(value).todos as unknown[]) : [];
    const todos: AlmaTodoItem[] = [];
    for (const raw of rows) {
        const item = obj(raw);
        const content = str(item.content).replace(/\s+/gu, ' ').trim();
        if (content === '') continue;
        const status = str(item.status);
        todos.push({
            content,
            status: status === 'in_progress' || status === 'completed' ? status : 'pending',
        });
    }
    return todos;
}
