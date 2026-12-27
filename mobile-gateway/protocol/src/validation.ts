import { fail } from './error.ts';
import type {
    CreateCommand,
    PromptCommand,
    PromptAttachmentRef,
    InterruptCommand,
    SelectModelCommand,
    SetApprovalPolicyCommand,
    SetPermissionPresetCommand,
    AnswerPlanCommand,
    AnswerQuestionCommand,
    SetPlanModeCommand,
    QueueUpdateCommand,
    CompactCommand,
} from './command.ts';
import { GOAL_ACTIONS, MAX_GOAL_OBJECTIVE_CHARS, type SetGoalCommand } from './goal.ts';
import type { ApprovalDecision } from './approval.ts';
import type { SetTeamModeCommand } from './team.ts';
import type { PairRequestInput } from './device.ts';

export const MAX_CONTROL_BYTES = 256 * 1024;
/** 一条 prompt 最多引用几个已上传附件；宿主的上限更小，这里只挡畸形请求。 */
export const MAX_PROMPT_ATTACHMENTS = 8;
/** 一次回答最多带几题 / 每题最多几个选项标签；宿主上限更小，这里只挡畸形请求。 */
export const MAX_QUESTION_ANSWERS = 20;
/** 单个选项标签或自填答案的字符上限。 */
export const MAX_ANSWER_TEXT = 4096;
export const byteLength = (value: string): number => new TextEncoder().encode(value).byteLength;

/// Crockford Base32 字符集（排除易混淆的 I/L/O/U）。
export const MANUAL_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/// 人工码长度：15 字符 ≈ 75 位熵。
export const MANUAL_CODE_LENGTH = 15;

/// 人工码输入规范化：去空格与连字符、转大写、易混淆字符映射（O→0、I/L→1）。
export function normalizeManualCode(value: string): string {
    return value.toUpperCase().replace(/[\s-]/g, '').replaceAll('O', '0').replaceAll('I', '1').replaceAll('L', '1');
}

/// 规范化后是否为合法人工码（长度与字符集）。
export function isManualCode(value: string): boolean {
    return value.length === MANUAL_CODE_LENGTH && [...value].every(c => MANUAL_CODE_ALPHABET.includes(c));
}

/// 人工码展示格式：每 5 位一组，连字符分隔。
export function displayManualCode(normalized: string): string {
    if (normalized.length !== MANUAL_CODE_LENGTH) return normalized;
    return `${normalized.slice(0, 5)}-${normalized.slice(5, 10)}-${normalized.slice(10, 15)}`;
}
export function object(value: unknown): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail('INVALID_REQUEST');
    return value as Record<string, unknown>;
}
export function text(value: unknown, max = 200): string {
    if (typeof value !== 'string' || value.trim().length === 0 || byteLength(value) > max) return fail('INVALID_REQUEST');
    return value;
}
export function id(value: unknown): string {
    const result = text(value);
    if (!/^[a-zA-Z0-9_.:-]+$/.test(result)) return fail('INVALID_REQUEST');
    return result;
}
interface Requests {
    create: CreateCommand;
    prompt: PromptCommand;
    interrupt: InterruptCommand;
    decide: ApprovalDecision;
    selectModel: SelectModelCommand;
    setApprovalPolicy: SetApprovalPolicyCommand;
    setPermissionPreset: SetPermissionPresetCommand;
    answerPlan: AnswerPlanCommand;
    answerQuestion: AnswerQuestionCommand;
    setPlanMode: SetPlanModeCommand;
    setTeamMode: SetTeamModeCommand;
    queueUpdate: QueueUpdateCommand;
    compact: CompactCommand;
    setGoal: SetGoalCommand;
}
export function parseRequest<K extends keyof Requests>(kind: K, value: unknown): Requests[K];
export function parseRequest(kind: keyof Requests, value: unknown): Requests[keyof Requests] {
    let json: string;
    try {
        json = JSON.stringify(value);
    } catch {
        return fail('INVALID_REQUEST');
    }
    if (json === undefined) return fail('INVALID_REQUEST');
    if (byteLength(json) > MAX_CONTROL_BYTES) return fail('PAYLOAD_TOO_LARGE');
    const r = object(value);
    const command_id = id(r.command_id);
    if (kind === 'create') {
        if (r.ordinary !== undefined && typeof r.ordinary !== 'boolean') return fail('INVALID_REQUEST');
        const ordinary = r.ordinary === true;
        const hasProvider = r.agent_provider_id !== undefined;
        const hasModel = r.agent_model !== undefined;
        if (hasProvider !== hasModel) return fail('INVALID_REQUEST');
        if (ordinary && hasProvider) return fail('INVALID_REQUEST');
        return {
            command_id,
            workspace_id: id(r.workspace_id),
            ...(typeof r.session_id === 'string' && r.session_id !== '' ? { session_id: id(r.session_id) } : {}),
            ...(hasProvider ? { agent_provider_id: text(r.agent_provider_id, 200), agent_model: text(r.agent_model, 500) } : {}),
            ...(ordinary ? { ordinary: true } : {}),
        };
    }
    const session_id = id(r.session_id);
    if (kind === 'setPermissionPreset') {
        const preset = text(r.preset);
        if (preset === 'custom' || preset.trim() !== preset || /[\r\n]/.test(preset)) return fail('INVALID_REQUEST');
        return { command_id, session_id, preset };
    }
    if (kind === 'selectModel')
        return {
            command_id,
            session_id,
            provider: text(r.provider),
            model: text(r.model, 500),
            ...(r.reasoning_effort === undefined ? {} : { reasoning_effort: text(r.reasoning_effort) }),
        };
    if (kind === 'setApprovalPolicy') {
        if (r.policy !== 'ask' && r.policy !== 'never') return fail('INVALID_REQUEST');
        return { command_id, session_id, policy: r.policy };
    }
    if (kind === 'interrupt') return { command_id, session_id, run_token: text(r.run_token, 500) };
    // 计划审阅：只接受两个决策值；question_id/version 原样回传用于拒绝过期卡。
    if (kind === 'answerPlan') {
        if (r.decision !== 'approve' && r.decision !== 'revise') return fail('INVALID_REQUEST');
        return { command_id, session_id, question_id: text(r.question_id, 64), version: text(r.version, 64), decision: r.decision };
    }
    // 计划模式开关：缺省/false 即"退出"，只有字面 true 才进入（旧客户端行为不变）。
    if (kind === 'setPlanMode') return { command_id, session_id, active: r.active === true };
    // 团队协作开关（wire minor 28）：缺省视为关闭；类型不对直接拒绝，不做静默降级。
    if (kind === 'setTeamMode') {
        if (r.enabled !== undefined && typeof r.enabled !== 'boolean') return fail('INVALID_REQUEST');
        return { command_id, session_id, enabled: r.enabled === true };
    }
    // 压缩（wire minor 14）：无参数——压或不压本身就是全部输入。
    if (kind === 'compact') return { command_id, session_id };
    // 目标动作（wire minor 35）：控制词与目标内容严格分离，不做静默降级。
    if (kind === 'setGoal') {
        const action = r.action;
        if (typeof action !== 'string' || !(GOAL_ACTIONS as readonly string[]).includes(action)) return fail('INVALID_REQUEST');
        const needsObjective = action === 'create' || action === 'edit';
        if (needsObjective) {
            if (typeof r.objective !== 'string') return fail('INVALID_REQUEST');
            const objective = r.objective.trim();
            if (objective.length === 0 || [...objective].length > MAX_GOAL_OBJECTIVE_CHARS) return fail('INVALID_REQUEST');
            return { command_id, session_id, action: action as SetGoalCommand['action'], objective };
        }
        if (r.objective !== undefined) return fail('INVALID_REQUEST');
        return { command_id, session_id, action: action as SetGoalCommand['action'] };
    }
    // 回答提问（wire minor 13）：cancel 与 answers 互斥；每题一项，跳过用空 selected。
    if (kind === 'answerQuestion') {
        const question_id = text(r.question_id, 64);
        const version = text(r.version, 64);
        if (r.cancel === true) return { command_id, session_id, question_id, version, answers: [], cancel: true };
        if (!Array.isArray(r.answers) || r.answers.length === 0 || r.answers.length > MAX_QUESTION_ANSWERS) return fail('INVALID_REQUEST');
        const answers = r.answers.map(item => {
            const part = object(item);
            const answer_id = text(part.id, 200);
            if (answer_id.trim() === '') return fail('INVALID_REQUEST');
            if (!Array.isArray(part.selected) || part.selected.length > MAX_QUESTION_ANSWERS) return fail('INVALID_REQUEST');
            const selected = part.selected.map(label => text(label, MAX_ANSWER_TEXT));
            // 空的自填等于没填：宁可拒绝，也不把 `custom: ''` 当成"答了"。
            const custom = part.custom === undefined ? undefined : text(part.custom, MAX_ANSWER_TEXT);
            if (custom !== undefined && custom.trim() === '') return fail('INVALID_REQUEST');
            return { id: answer_id, selected, ...(custom === undefined ? {} : { custom }) };
        });
        return { command_id, session_id, question_id, version, answers };
    }
    // 队列变更：只认三种动作；edit 必须带非空纯文本，空正文按非法请求拒掉。
    if (kind === 'queueUpdate') {
        const item_id = id(r.item_id);
        const action = object(r.action);
        if (action.kind === 'steer' || action.kind === 'remove') {
            return { command_id, session_id, item_id, action: { kind: action.kind } };
        }
        if (action.kind === 'edit') {
            const body = text(action.text, MAX_CONTROL_BYTES - 1024);
            if (body.trim() === '') return fail('INVALID_REQUEST');
            return { command_id, session_id, item_id, action: { kind: 'edit', text: body } };
        }
        return fail('INVALID_REQUEST');
    }
    if (kind === 'prompt') {
        const mode = r.mode ?? 'queue';
        if (mode !== 'queue' && mode !== 'steer') return fail('INVALID_REQUEST');
        // 文本可空（纯图消息），但仍受控制帧预算约束；类型错或超限一律拒。
        let body = '';
        if (r.text !== undefined) {
            if (typeof r.text !== 'string' || byteLength(r.text) > MAX_CONTROL_BYTES - 1024) return fail('INVALID_REQUEST');
            body = r.text;
        }
        // 附件回执（wire minor 9）：只做形状校验；回执是否属于该会话由宿主解析时判定。
        let attachments: PromptAttachmentRef[] | undefined;
        if (r.attachments !== undefined) {
            if (!Array.isArray(r.attachments) || r.attachments.length > MAX_PROMPT_ATTACHMENTS) return fail('INVALID_REQUEST');
            attachments = r.attachments.map(item => {
                const part = object(item);
                const receipt_id = text(part.receipt_id, 200);
                if (receipt_id.trim() === '') return fail('INVALID_REQUEST');
                return {
                    receipt_id,
                    ...(part.name === undefined ? {} : { name: text(part.name, 200) }),
                };
            });
        }
        // "文本非空或附件非空"：纯图消息合法，纯空白且无附件仍然拒。
        if (body.trim() === '' && (attachments === undefined || attachments.length === 0)) {
            return fail('INVALID_REQUEST');
        }
        return { command_id, session_id, text: body, mode, ...(attachments === undefined ? {} : { attachments }) };
    }
    if (r.decision !== 'allow_once' && r.decision !== 'deny') return fail('INVALID_REQUEST');
    // 不可绑定的卡片本来就没有 action_hash：0.6.29 的客户端直接省略这个键。
    // 缺省与字面 null 等价，否则「拒绝」会被误判成畸形请求（INVALID_REQUEST）。
    const action_hash = r.action_hash === null || r.action_hash === undefined ? null : text(r.action_hash);
    return { command_id, session_id, approval_id: id(r.approval_id), version: text(r.version), action_hash, decision: r.decision };
}

/// 安装级设备标识：客户端生成、跨配对稳定；格式受限以便落库与日志安全。
const DEVICE_KEY = /^[A-Za-z0-9._-]{8,128}$/;
function deviceKey(value: unknown): string {
    if (typeof value !== 'string' || !DEVICE_KEY.test(value)) return fail('INVALID_REQUEST');
    return value;
}

/// 解析 pair/request 公开路由的请求体：三种凭据载体至少其一；
/// 结构缺失属请求畸形（INVALID_REQUEST），窗口解析失败由服务层统一 PAIRING_INVALID。
/// `device_key` 缺失即 legacy 客户端：宿主仍按每次配对新建设备。
export function parsePairRequest(value: unknown): PairRequestInput {
    const r = object(value);
    const pairing_id = r.pairing_id === undefined ? undefined : id(r.pairing_id);
    const challenge = r.challenge === undefined ? undefined : text(r.challenge, 200);
    const manual_code = r.manual_code === undefined ? undefined : text(r.manual_code, 40);
    const key = r.device_key === undefined ? undefined : deviceKey(r.device_key);
    const platform = r.platform === undefined ? undefined : text(r.platform, 64);
    if (pairing_id === undefined && challenge === undefined && manual_code === undefined) {
        return fail('INVALID_REQUEST');
    }
    if (manual_code !== undefined && !isManualCode(normalizeManualCode(manual_code))) {
        return fail('PAIRING_INVALID');
    }
    return {
        ...(pairing_id === undefined ? {} : { pairing_id }),
        ...(challenge === undefined ? {} : { challenge }),
        ...(manual_code === undefined ? {} : { manual_code }),
        name: text(r.name, 100),
        fingerprint: text(r.fingerprint, 200),
        ...(key === undefined ? {} : { device_key: key }),
        ...(platform === undefined ? {} : { platform }),
    };
}
