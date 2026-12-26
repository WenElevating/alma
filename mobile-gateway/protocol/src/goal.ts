/**
 * 目标模式（wire minor 35，能力位 `session-goal`）。
 *
 * 宿主是目标的唯一权威：手机只读取 `detail.goal` 的当前快照，并通过 `setGoal`
 * 提交类型化动作。轮次计数与进程本地激活态一起下发，但胶囊不展示轮次；
 * `activation` 只用于区分“进行中”和“待继续”。
 */

/** 持久目标阶段，与 DSH `GoalPhase` 逐值对应。 */
export type GoalPhase = 'active' | 'paused' | 'blocked' | 'complete';

/** 进程本地自动续跑激活态；不持久化，宿主重启后必为 `disarmed`。 */
export type GoalActivation = 'armed' | 'disarmed';

/** 受阻原因：`code` 供诊断，`message` 是唯一面向人的说明。 */
export interface GoalBlockReason {
    readonly code: string;
    readonly message: string;
}

/** `detail.goal` 的完整快照；显式 `null` 表示当前没有目标。 */
export interface SessionGoal {
    readonly goal_id: string;
    readonly revision: number;
    readonly objective: string;
    readonly phase: GoalPhase;
    /** 只在 `phase === 'blocked'` 时出现。 */
    readonly blocked_reason?: GoalBlockReason;
    readonly rounds_started: number;
    readonly max_rounds: number;
    readonly activation: GoalActivation;
}

/** 手机可提交的目标动作。 */
export type GoalAction = 'create' | 'edit' | 'pause' | 'resume' | 'clear';

/**
 * `setGoal` 命令。
 *
 * `objective` 仅对 `create/edit` 必需；其他动作携带目标内容属于非法请求，
 * 宿主不会静默忽略。目标按“当前目标”执行，手机不回传 id/revision。
 */
export interface SetGoalCommand {
    readonly command_id: string;
    readonly session_id: string;
    readonly action: GoalAction;
    readonly objective?: string;
}

/** 单个目标内容的最大字符数（trim 后）；两端同一上限。 */
export const MAX_GOAL_OBJECTIVE_CHARS = 2000;

/** 目标动作全集，供验证与测试共用。 */
export const GOAL_ACTIONS: readonly GoalAction[] = ['create', 'edit', 'pause', 'resume', 'clear'] as const;
