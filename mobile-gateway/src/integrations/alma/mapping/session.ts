/**
 * Alma 数据 → `mobile.v1` 线上 DTO 的纯映射。
 *
 * 所有函数只做形状转换与缺省处理，不发起 I/O；缺少的字段按协议可选语义省略，
 * 不编造默认值。时间统一为毫秒，模型统一拆成 `provider` + `model`。
 *
 * @module dsh-remote/integrations/alma/mapping/session
 */
import { createHash } from 'node:crypto';
import type {
    ApprovalCard,
    ModelCatalog,
    ModelSelection,
    PermissionCatalog,
    SessionSettings,
    SessionSummary,
    TaskItem,
    UserQuestionCard,
    UserQuestionItem,
    Workspace,
} from '../../../../protocol/src/index.ts';
import type { AlmaApprovalRequest, AlmaContextUsage, AlmaModel, AlmaQuestionRequest, AlmaThread, AlmaTodoItem, AlmaWorkspace } from '../client/types.ts';

/** 无项目线程使用的合成工作区 id。 */
export const UNASSIGNED_WORKSPACE_ID = '__alma_unassigned__';

/** 无项目线程使用的合成工作区标题。 */
export const UNASSIGNED_WORKSPACE_TITLE = '未分组';

/** 审批/提问卡片的固定版本号（同一请求内稳定）。 */
export const CARD_VERSION = 'v1';

/** 默认思考档位；模型没有声明档位时使用。 */
const DEFAULT_REASONING_LEVELS = ['low', 'medium', 'high'];

/**
 * 把 Alma 工作区映射为 `mobile.v1` 工作区。
 *
 * @param workspace - Alma 工作区。
 * @returns 线上工作区。
 */
export function toWorkspace(workspace: AlmaWorkspace): Workspace {
    return {
        workspace_id: workspace.id,
        title: workspace.name,
        path: workspace.path,
    };
}

/**
 * 无项目线程的合成工作区。
 *
 * @returns 只有 id 与标题的工作区（无本地路径）。
 */
export function unassignedWorkspace(): Workspace {
    return { workspace_id: UNASSIGNED_WORKSPACE_ID, title: UNASSIGNED_WORKSPACE_TITLE };
}

/**
 * 线程所属工作区 id；Alma 允许无项目线程，这里归入合成工作区。
 *
 * @param thread - Alma 线程。
 * @returns 非空工作区 id。
 */
export function workspaceIdOf(thread: Pick<AlmaThread, 'workspaceId'>): string {
    return thread.workspaceId ?? UNASSIGNED_WORKSPACE_ID;
}

/**
 * 把 `providerId:modelId` 拆成模型选择；格式不合法返回 null。
 *
 * @param model - Alma 线程上的模型字符串。
 * @returns 模型选择或 null。
 */
export function parseModelSelection(model: string | null): ModelSelection | null {
    if (model === null || model === '') return null;
    const index = model.indexOf(':');
    if (index <= 0 || index === model.length - 1) return null;
    return { provider: model.slice(0, index), model: model.slice(index + 1) };
}

/**
 * 把模型选择拼回 Alma 的 `providerId:modelId`。
 *
 * @param selection - 模型选择。
 * @returns Alma 模型字符串。
 */
export function formatModelSelection(selection: ModelSelection): string {
    return `${selection.provider}:${selection.model}`;
}

/**
 * 线程摘要映射。
 *
 * @param thread - Alma 线程。
 * @param pendingApprovals - 该线程待决审批数。
 * @param waitingForUser - 是否有待决审批或提问。
 * @returns `mobile.v1` 会话摘要。
 */
export function toSessionSummary(thread: AlmaThread, pendingApprovals: number, waitingForUser: boolean): SessionSummary {
    const runState: SessionSummary['run_state'] = waitingForUser ? 'waiting_approval' : thread.isGenerating ? 'running' : 'idle';
    return {
        session_id: thread.id,
        workspace_id: workspaceIdOf(thread),
        title: thread.title,
        updated_at: thread.updatedAt,
        address: { kind: 'session', session_id: thread.id },
        run_state: runState,
        ...(pendingApprovals > 0 ? { pending_approvals: pendingApprovals } : {}),
        // 空白会话（还没有消息、未在生成）：手机隐藏它并按工作区复用（create.session_id）。
        ...(thread.blank === true ? { blank: true } : {}),
    };
}

/**
 * 组装模型目录。
 *
 * @param models - Alma 启用的模型列表。
 * @param thread - 可选的线程（用于给出当前默认选择与思考档位）。
 * @returns `mobile.v1` 模型目录。
 */
export function toModelCatalog(models: readonly AlmaModel[], thread?: AlmaThread): ModelCatalog {
    const groups = new Map<string, { id: string; name: string; models: ModelCatalog['groups'][number]['models'] }>();
    for (const model of models) {
        let group = groups.get(model.providerId);
        if (group === undefined) {
            group = { id: model.providerId, name: model.providerName, models: [] };
            groups.set(model.providerId, group);
        }
        const levels =
            model.capabilities.acpEffortLevels.length > 0
                ? model.capabilities.acpEffortLevels
                : model.capabilities.reasoningLevels.length > 0
                  ? model.capabilities.reasoningLevels
                  : model.capabilities.reasoning
                    ? DEFAULT_REASONING_LEVELS
                    : [];
        const currentEffort = thread && sessionEffort(thread);
        const defaultEffort = currentEffort && levels.includes(currentEffort) ? currentEffort : levels.includes('medium') ? 'medium' : levels[0];
        group.models.push({
            id: model.id,
            name: readableModelName(model),
            ...(model.description === '' ? {} : { description: model.description }),
            ...(levels.length > 0
                ? {
                      reasoning: {
                          efforts: levels.map(effort => ({ id: effort, name: effort })),
                          ...(defaultEffort === undefined ? {} : { default_effort: defaultEffort }),
                      },
                  }
                : {}),
        });
    }
    const current = parseModelSelection(thread?.model ?? null);
    const first = models[0];
    const fallback: ModelSelection = first === undefined ? { provider: '', model: '' } : { provider: first.providerId, model: first.id };
    return {
        default: current ?? fallback,
        groups: [...groups.values()],
        unavailable_providers: [],
    };
}

/** An unset live Agent option must not inherit a normal chat's reasoning preference. */
export function sessionEffort(thread: AlmaThread): string | undefined {
    const { agentContextMode, agentEffort } = thread.metadata;
    const effort = agentContextMode === 'native' || agentContextMode === 'alma' ? agentEffort : thread.reasoningEffort;
    return typeof effort === 'string' && effort ? effort : undefined;
}

/**
 * 线程会话设置映射。
 *
 * @param thread - Alma 线程。
 * @returns 按会话回读模型和权限，普通对话不包含沙箱权限。
 */
export function toSessionSettings(thread: AlmaThread): SessionSettings {
    const model = parseModelSelection(thread.model);
    const effort = sessionEffort(thread);
    if (model && effort) model.reasoning_effort = effort;
    const preset = thread.metadata.agentPermission;
    return {
        model,
        approval_policy: 'ask',
        ...(typeof preset === 'string' && toPermissionCatalog(thread.metadata.agentOptions).options.some(o => o.value === preset)
            ? { permission_preset: preset }
            : {}),
    };
}

const presetNames: Record<string, string> = {
    'read-only': '仅可查看',
    'workspace-write': '工作区内修改',
    'danger-full-access': '完全权限',
    // Codex ACP session modes.
    agent: '自动审查',
    'agent-full-access': '完全权限',
    'external-sandbox': '宿主沙箱',
    auto: '自动审查 EXP',
    build: '修改前询问',
    guarded: '自主执行',
    plan: '仅规划',
    yolo: '完全权限',
};

/** The Agent owns membership and order. This table only translates familiar names. */
export function toPermissionCatalog(values: unknown = []): PermissionCatalog {
    const supported = new Set<unknown>(Array.isArray(values) ? values : []);
    return {
        options: [...supported]
            .filter((value): value is string => typeof value === 'string' && value !== 'custom' && /^[\w.-]{1,96}$/u.test(value))
            .map(value => ({ value, name: Object.hasOwn(presetNames, value) ? presetNames[value]! : value })),
    };
}

/** Keep the ACP tuple on the wire and show the human-readable name in the picker. */
function readableModelName(model: AlmaModel): string {
    if (model.providerType !== 'acp' || !model.id.startsWith('[') || (model.name && model.name !== model.id)) return model.name || model.id;
    try {
        const pair: unknown = JSON.parse(model.id);
        if (Array.isArray(pair) && typeof pair[1] === 'string' && pair[1]) return pair[1];
    } catch {
        /* An ACP model id can be arbitrary text. */
    }
    return model.name || model.id;
}

/**
 * 把 Alma 任务清单映射为线上任务项。
 *
 * @param todos - Alma 任务项。
 * @returns 线上任务项（未知状态由解析层归一为 pending）。
 */
export function toTaskItems(todos: readonly AlmaTodoItem[]): TaskItem[] {
    return todos.map(todo => ({
        content: todo.content,
        status: todo.status === 'in_progress' || todo.status === 'completed' ? todo.status : 'pending',
    }));
}

/**
 * 审批卡的可读摘要：优先命令字段，其次完整消息，并限制长度。
 *
 * @param request - Alma 审批请求。
 * @returns 摘要文本。
 */
export function approvalSummary(request: AlmaApprovalRequest): string {
    const command =
        typeof request.metadata.command === 'string' && request.metadata.command.trim() !== ''
            ? request.metadata.command
            : request.message !== ''
              ? request.message
              : request.title;
    const text = command.trim();
    if (text === '') return '工具审批';
    return text.length <= 4_000 ? text : `${text.slice(0, 4_000)}…`;
}

/**
 * 审批卡的动作绑定哈希。
 *
 * 手机在 `action_hash == null` 时只允许拒绝；这里绑定线程、请求、工具调用与摘要，
 * 防止审批请求被替换后沿用旧决策。
 *
 * @param request - Alma 审批请求。
 * @returns SHA-256 十六进制字符串。
 */
export function approvalActionHash(request: AlmaApprovalRequest): string {
    const toolCallId = typeof request.metadata.toolCallId === 'string' ? request.metadata.toolCallId : '';
    const toolName = typeof request.metadata.toolName === 'string' ? request.metadata.toolName : '';
    const canonical = JSON.stringify([request.threadId, request.requestId, toolCallId, toolName, approvalSummary(request)]);
    return createHash('sha256').update(canonical).digest('hex');
}

/**
 * 把 Alma 审批请求映射为线上审批卡。
 *
 * @param request - Alma 审批请求。
 * @param expiresAt - 过期时间（毫秒）。
 * @returns 线上审批卡。
 */
export function toApprovalCard(request: AlmaApprovalRequest, expiresAt: number): ApprovalCard {
    const toolName =
        typeof request.metadata.toolName === 'string' && request.metadata.toolName !== ''
            ? request.metadata.toolName
            : request.title !== ''
              ? request.title
              : request.source || 'tool';
    const callId = typeof request.metadata.toolCallId === 'string' && request.metadata.toolCallId !== '' ? request.metadata.toolCallId : undefined;
    return {
        approval_id: request.requestId,
        session_id: request.threadId,
        tool_name: toolName,
        ...(callId === undefined ? {} : { call_id: callId }),
        version: CARD_VERSION,
        action_hash: approvalActionHash(request),
        expires_at: expiresAt,
        summary: approvalSummary(request),
        can_allow: true,
    };
}

/**
 * 把 Alma 提问请求映射为线上提问卡。
 *
 * @param request - Alma 提问请求。
 * @param askedAt - 请求到达/读取时间（毫秒）。
 * @returns 线上提问卡；没有问题项时仍返回空 questions（客户端不展示空面板）。
 */
export function toQuestionCard(request: AlmaQuestionRequest, askedAt: number): UserQuestionCard {
    const questions: UserQuestionItem[] = request.questions.map((question, index) => ({
        id: `${request.requestId}:${index}`,
        question: question.question,
        ...(question.header === '' ? {} : { header: question.header }),
        multiSelect: question.multiSelect,
        ...(question.options.length === 0
            ? {}
            : {
                  options: question.options.map(option => ({ label: option.label, ...(option.description === '' ? {} : { description: option.description }) })),
              }),
    }));
    const header = request.questions[0]?.header ?? '';
    const callId = typeof request.metadata.toolCallId === 'string' && request.metadata.toolCallId !== '' ? request.metadata.toolCallId : undefined;
    return {
        kind: 'user-question',
        question_id: request.requestId,
        version: CARD_VERSION,
        session_id: request.threadId,
        ...(callId === undefined ? {} : { call_id: callId }),
        ...(header === '' ? {} : { header }),
        questions,
        asked_at: askedAt,
    };
}

/**
 * 把 Alma 上下文用量映射为线上统计块。
 *
 * @param usage - Alma 上下文用量。
 * @returns 至少有一块内容时返回统计块；窗口无效且没有最近一轮用量时省略。
 */
export function toWireStats(usage: AlmaContextUsage):
    | {
          speed?: { tok_per_second: number; decode_ms: number; decode_tokens: number };
          tokens?: { uncached_input: number; cache_read: number; cache_write: number; output: number };
          context?: { used: number; window: number; percent: number };
          time?: { llm_ms?: number; ttft_ms?: number; ttft_steps?: number };
      }
    | undefined {
    const window = Number.isFinite(usage.contextWindow) && usage.contextWindow > 0 ? Math.round(usage.contextWindow) : 0;
    const used = Number.isFinite(usage.totalTokens) ? Math.max(0, Math.round(usage.totalTokens)) : 0;
    const rawPercent = usage.usagePercent > 0 ? usage.usagePercent : window > 0 ? (used / window) * 100 : 0;
    const percent = Math.min(100, Math.max(0, Math.round(rawPercent * 10) / 10));
    const last = usage.lastUsage;
    const speed =
        last?.tokensPerSecond !== undefined && last.tokensPerSecond > 0
            ? {
                  tok_per_second: Math.round(last.tokensPerSecond),
                  decode_ms: Math.max(0, Math.round(last.streamingDurationMs ?? 0)),
                  decode_tokens: Math.max(0, Math.round(last.outputTokens ?? 0)),
              }
            : undefined;
    const tokens =
        last !== undefined && (last.inputTokens !== undefined || last.outputTokens !== undefined || last.cachedInputTokens !== undefined)
            ? {
                  uncached_input: Math.max(0, Math.round((last.inputTokens ?? 0) - (last.cachedInputTokens ?? 0))),
                  cache_read: Math.max(0, Math.round(last.cachedInputTokens ?? 0)),
                  cache_write: 0,
                  output: Math.max(0, Math.round(last.outputTokens ?? 0)),
              }
            : undefined;
    const time =
        last !== undefined && (last.streamingDurationMs !== undefined || last.timeToFirstTokenMs !== undefined)
            ? {
                  ...(last.streamingDurationMs !== undefined ? { llm_ms: Math.max(0, Math.round(last.streamingDurationMs)) } : {}),
                  ...(last.timeToFirstTokenMs !== undefined ? { ttft_ms: Math.max(0, Math.round(last.timeToFirstTokenMs)), ttft_steps: 1 } : {}),
              }
            : undefined;
    const context = window > 0 ? { used, window, percent } : undefined;
    if (context === undefined && speed === undefined && tokens === undefined && time === undefined) return undefined;
    return {
        ...(context === undefined ? {} : { context }),
        ...(speed === undefined ? {} : { speed }),
        ...(tokens === undefined ? {} : { tokens }),
        ...(time === undefined ? {} : { time }),
    };
}
