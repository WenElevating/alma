import type { PlanReviewDecision, UserQuestionAnswerItem } from './session.ts';

export type CommandState = 'received' | 'accepted' | 'applied' | 'rejected' | 'outcome_unknown';
export interface CommandReceipt {
    command_id: string;
    state: CommandState;
    result: Record<string, unknown> | null;
    error: string | null;
}
export interface CreateCommand {
    command_id: string;
    workspace_id: string;
    /** wire minor 10：要复用的空白会话（reuse-or-create）。 */ session_id?: string;
    /** 可选：使用目录里指定的原生 Agent；不传沿用宿主默认。 */
    agent_provider_id?: string;
    agent_model?: string;
    /** 可选：使用普通对话（非 ACP 模型）；与 Agent 字段互斥。 */
    ordinary?: boolean;
}
/**
 * 一条消息里引用的已上传附件（wire minor 9）。
 *
 * `receipt_id` 来自上传路由的响应，只在该会话内可解析、只可被一次 prompt 消费；
 * 手机端不构造引用本体，避免"引一个自己没上传过的附件"。
 */
export interface PromptAttachmentRef {
    receipt_id: string;
    name?: string;
}
export interface PromptCommand {
    command_id: string;
    session_id: string;
    /** 纯文本；带附件时可以为空（宿主只要求"文本非空或附件非空"）。 */
    text: string;
    mode: 'queue' | 'steer';
    /** 已上传附件；旧客户端不送该字段，行为不变。 */
    attachments?: PromptAttachmentRef[];
}
export interface InterruptCommand {
    command_id: string;
    session_id: string;
    run_token: string;
}
export interface SelectModelCommand {
    command_id: string;
    session_id: string;
    provider: string;
    model: string;
    reasoning_effort?: string;
}
export interface SetApprovalPolicyCommand {
    command_id: string;
    session_id: string;
    policy: 'ask' | 'never';
}
export interface SetPermissionPresetCommand {
    command_id: string;
    session_id: string;
    preset: string;
}

/** wire minor 5：计划审阅的一条决策（批准 / 要求修改）。 */
export interface AnswerPlanCommand {
    command_id: string;
    session_id: string;
    question_id: string;
    version: string;
    decision: PlanReviewDecision;
}

/**
 * wire minor 13：回答一次 `ask_user_question`。
 *
 * `cancel` 与 `answers` 互斥：`cancel: true` 表示用户关掉了面板，宿主以
 * `ASK_CANCELLED` 结束这次等待（这不是一种回答，模型不会收到 answers）。
 */
export interface AnswerQuestionCommand {
    command_id: string;
    session_id: string;
    question_id: string;
    version: string;
    answers: UserQuestionAnswerItem[];
    cancel?: boolean;
}

/**
 * wire minor 5：切换计划模式。
 *
 * `active` 是 minor 7 追加的开关：`true` 走桌面裸 `/plan`（进入），`false` 走
 * `/plan off`。旧客户端不送该字段，宿主按 `false` 处理，因此"只能退"的老行为
 * 完全保留。
 */
export interface SetPlanModeCommand {
    command_id: string;
    session_id: string;
    active: boolean;
}

/**
 * wire minor 8：改动队列里一条**仍然待发**的消息。
 *
 * 与 `prompt` 的区别：`prompt` 往队列里放新消息，这里动的是已经在队列里的那条。
 * `steer` 让它在当前轮立刻生效，`remove` 取消它，`edit` 换掉正文（只接受纯文本）。
 */
export type QueueUpdateAction = { kind: 'steer' } | { kind: 'remove' } | { kind: 'edit'; text: string };

export interface QueueUpdateCommand {
    command_id: string;
    session_id: string;
    item_id: string;
    action: QueueUpdateAction;
}

/**
 * wire minor 14：压缩当前会话较早的历史。
 *
 * 不带参数：手动压缩唯一的开关就是"压或不压"，参数化只会让两端语义分叉。
 * 宿主的压缩 seam 自己判定"有没有可压缩的区间"，所以空历史也是一次正常回执
 * （`result.compacted === false`），不是错误。
 */
export interface CompactCommand {
    command_id: string;
    session_id: string;
}
