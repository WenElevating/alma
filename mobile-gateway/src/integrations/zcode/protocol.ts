// ZCode Protocol 的窄类型与手工校验。
//
// app-server 的 stdio ndjson 没有公开 schema；这里只声明适配器实际消费的形状，
// 未声明的字段一律不读。校验失败按协议错误处理（帧丢弃/请求失败），不猜字段含义。
// 方法名只列适配器用到的子集；宿主新增方法不影响这里。

/** 服务端反向请求里需要应答的两类；其余反向请求交注册的处理者（interaction/*）。 */
export const AUTO_ANSWER_METHODS = new Set(['session/requestRuntimePreferences']);

/**
 * runtime preferences 的应答：原生搜索增强保持关闭；提问也不让 ZCode 到点自动解析成空答案
 * （否则它会在真人作答前用空 answers 结束 AskUserQuestion，手机上的卡片却还挂着）。
 */
export const RUNTIME_PREFERENCES = {
    nativeSearchEnhancementsEnabled: false,
    askUserQuestionAutoResolutionEnabled: false,
} as const;

/** 会话条目（session/list 与 session/create 的响应里都有）。 */
export interface ZcodeSessionInfo {
    sessionId: string;
    status: string;
    title: string;
    titleSource?: string;
    createdAt: number;
    updatedAt: number;
    workspace?: { workspaceKey?: string; workspacePath?: string };
    mode?: string;
    sessionKind?: string;
    model?: { providerId?: string; modelId?: string };
}

/** 会话消息（session/messages / session/read 的 result.messages 元素）。 */
export interface ZcodeMessage {
    info?: {
        role?: string;
        messageId?: string;
        finish?: string;
        sessionId?: string;
        agent?: string;
        time?: { created?: number; completed?: number };
        semantics?: { origin?: string; kind?: string; uiVisibility?: string; providerVisibility?: string };
        model?: { providerId?: string; modelId?: string };
        tokens?: { input?: number; output?: number; total?: number; reasoning?: number };
        path?: { cwd?: string; root?: string };
    };
    parts?: readonly Record<string, unknown>[];
}

/** 持久事件（session/events 的元素，也是 live 推送的 payload）。 */
export interface ZcodeEvent {
    seq: number;
    sessionId: string;
    eventId?: string;
    timestamp?: number;
    turnId?: string;
    type?: string;
    deliveryKind?: string;
    payload?: Record<string, unknown>;
}

export interface ZcodeWorkspace {
    workspaceKey?: string;
    workspacePath?: string;
}

/** 宽松取串：只认 string，其余给空串（调用方自行决定空串是否可接受）。 */
export const str = (value: unknown): string => (typeof value === 'string' ? value : '');
/** 宽松取数：只认有限数字。 */
export const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
/** 宽松取对象。 */
export const obj = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {});

export function parseSessionInfo(value: unknown): ZcodeSessionInfo | null {
    const o = obj(value);
    const sessionId = str(o.sessionId);
    if (sessionId === '') return null;
    return {
        sessionId,
        status: str(o.status) || 'unknown',
        title: str(o.title),
        ...(o.titleSource === undefined ? {} : { titleSource: str(o.titleSource) }),
        createdAt: num(o.createdAt),
        updatedAt: num(o.updatedAt),
        ...(o.workspace === undefined ? {} : { workspace: obj(o.workspace) }),
        ...(o.mode === undefined ? {} : { mode: str(o.mode) }),
        ...(o.sessionKind === undefined ? {} : { sessionKind: str(o.sessionKind) }),
        ...(o.model === undefined ? {} : { model: { providerId: str(obj(o.model).providerId), modelId: str(obj(o.model).modelId) } }),
    };
}

/** settings.model.available 条目：目录里的一个可选模型（供应商 + 模型 + 推理档位）。 */
export interface ZcodeModelEntry {
    providerId: string;
    modelId: string;
    label: string;
    providerLabel?: string;
    reasoning: { levels: { value: string; label: string }[]; defaultLevel?: string };
    /** 模型上下文窗口（tokens），来自 ZCode 的模型目录。 */
    contextWindow?: number;
    /** 最大输出（tokens），来自 ZCode 的模型目录。 */
    maxOutputTokens?: number;
}

/** 会话 settings 块里的模型面：目录 + 当前选择（current 带 options.reasoningLevel）。 */
export interface ZcodeModelSettings {
    available: ZcodeModelEntry[];
    current?: { providerId: string; modelId: string; reasoningLevel?: string };
}

/**
 * 从 session/create、session/resume、session/read 的回包提取 settings.model。
 *
 * 模型目录不走独立 RPC——它挂在每个会话回包的 settings 块里（ZCode 的
 * 多供应商配置在此完整暴露：ref/label/供应商名/推理档位/默认档）。空块返回
 * 空目录，调用方据此决定是否兜底。
 */
export function parseModelSettings(result: unknown): ZcodeModelSettings {
    const model = obj(obj(obj(result).settings).model);
    const available = (Array.isArray(model.available) ? (model.available as unknown[]) : [])
        .map((raw): ZcodeModelEntry | null => {
            const entry = obj(raw);
            const ref = obj(entry.ref);
            const providerId = str(ref.providerId);
            const modelId = str(ref.modelId);
            if (providerId === '' || modelId === '') return null;
            const reasoning = obj(entry.reasoning);
            const contextWindow = num(entry.contextWindow);
            const maxOutputTokens = num(entry.maxOutputTokens);
            return {
                providerId,
                modelId,
                label: str(entry.label) || modelId,
                ...(entry.providerLabel === undefined ? {} : { providerLabel: str(entry.providerLabel) }),
                ...(contextWindow > 0 ? { contextWindow: Math.floor(contextWindow) } : {}),
                ...(maxOutputTokens > 0 ? { maxOutputTokens: Math.floor(maxOutputTokens) } : {}),
                reasoning: {
                    levels: (Array.isArray(reasoning.levels) ? (reasoning.levels as unknown[]) : [])
                        .map(level => ({ value: str(obj(level).value), label: str(obj(level).label) }))
                        .filter(level => level.value !== ''),
                    ...(reasoning.defaultLevel === undefined ? {} : { defaultLevel: str(reasoning.defaultLevel) }),
                },
            };
        })
        .filter((entry): entry is ZcodeModelEntry => entry !== null);
    const currentRef = obj(model.current);
    const options = obj(currentRef.options);
    const hasCurrent = str(currentRef.providerId) !== '' || str(currentRef.modelId) !== '';
    return {
        available,
        ...(hasCurrent
            ? {
                  current: {
                      providerId: str(currentRef.providerId),
                      modelId: str(currentRef.modelId),
                      ...(options.reasoningLevel === undefined ? {} : { reasoningLevel: str(options.reasoningLevel) }),
                  },
              }
            : {}),
    };
}

export function parseMessage(value: unknown): ZcodeMessage {
    const o = obj(value);
    const info = obj(o.info);
    return {
        info: {
            role: str(info.role) || undefined,
            messageId: str(info.messageId) || undefined,
            finish: str(info.finish) || undefined,
            sessionId: str(info.sessionId) || undefined,
            agent: str(info.agent) || undefined,
            ...(info.time === undefined ? {} : { time: { created: num(obj(info.time).created), completed: num(obj(info.time).completed) } }),
            ...(info.semantics === undefined
                ? {}
                : {
                      semantics: {
                          origin: str(obj(info.semantics).origin) || undefined,
                          kind: str(obj(info.semantics).kind) || undefined,
                          uiVisibility: str(obj(info.semantics).uiVisibility) || undefined,
                          providerVisibility: str(obj(info.semantics).providerVisibility) || undefined,
                      },
                  }),
            ...(info.model === undefined ? {} : { model: { providerId: str(obj(info.model).providerId), modelId: str(obj(info.model).modelId) } }),
            ...(info.tokens === undefined
                ? {}
                : {
                      tokens: {
                          input: num(obj(info.tokens).input),
                          output: num(obj(info.tokens).output),
                          total: num(obj(info.tokens).total),
                          reasoning: num(obj(info.tokens).reasoning),
                      },
                  }),
            ...(info.path === undefined ? {} : { path: { cwd: str(obj(info.path).cwd), root: str(obj(info.path).root) } }),
        },
        ...(o.parts === undefined ? {} : { parts: Array.isArray(o.parts) ? o.parts.map(obj) : [] }),
    };
}

export function parseEvent(value: unknown): ZcodeEvent | null {
    const o = obj(value);
    const seq = num(o.seq);
    const sessionId = str(o.sessionId);
    if (seq <= 0 || sessionId === '') return null;
    return {
        seq,
        sessionId,
        ...(o.eventId === undefined ? {} : { eventId: str(o.eventId) }),
        ...(o.timestamp === undefined ? {} : { timestamp: num(o.timestamp) }),
        ...(o.turnId === undefined ? {} : { turnId: str(o.turnId) }),
        ...(o.type === undefined ? {} : { type: str(o.type) }),
        ...(o.deliveryKind === undefined ? {} : { deliveryKind: str(o.deliveryKind) }),
        ...(o.payload === undefined ? {} : { payload: obj(o.payload) }),
    };
}

/** 服务端推来的帧（无 id）：推送方法名 + 参数。 */
export interface ZcodePush {
    method: string;
    params: Record<string, unknown>;
}

/** app-server 的错误响应（{"id","error":{code,message,data?}}）。 */
export class ZcodeProtocolError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(message);
        this.name = 'ZcodeProtocolError';
        this.code = code;
    }
}

/** 从 app-server 的 error 响应帧提取稳定错误码。 */
export function errorOfFrame(frame: { error?: { code?: unknown; message?: unknown; data?: unknown } }): ZcodeProtocolError {
    const error = obj(frame.error);
    const message = str(error.message) || 'app-server request failed';
    const data = obj(error.data);
    // Zod 校验失败时把服务端的字段说明带进消息，排障不用翻源码。
    const detail = typeof data.message === 'string' && data.message !== '' ? `: ${data.message.slice(0, 400)}` : '';
    return new ZcodeProtocolError(str(error.code) || 'ZCODE_REQUEST_FAILED', `${message}${detail}`);
}
