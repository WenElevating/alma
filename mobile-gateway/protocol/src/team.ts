/**
 * 智能体团队协作（Agent Teams）的线上形状（wire minor 28）。
 *
 * 手机上只做三件事：读状态、读任务、开关协作。状态挂在 `detail.team` 上随每次
 * 会话详情下发（三个标量）；任务行体量更大，走独立的只读 `teamTasks`，只在用户
 * 打开团队页时取一次，不进 5 秒热路径。
 */
import { id, object } from './validation.ts';

/** 宿主宣告"支持团队协作"的能力位；读与写两个 RPC 共用这一位。 */
export const TEAM_CAPABILITY = 'session-team-mode';

/** 一次 `teamTasks` 最多返回多少行；宿主按此截断，客户端用 `total` 提示。 */
export const MAX_TEAM_TASKS = 50;

/** 任务状态，与宿主任务板一致；已删除的任务不会出现在结果里。 */
export type TeamTaskStatus = 'pending' | 'in_progress' | 'completed';

/**
 * 根会话的协作状态（随 `detail.team` 下发）。
 *
 * 只放三个标量：`detail` 是 5 秒一次的热路径，任务明细走 `teamTasks`，
 * 这样状态变化不会把整份任务板搬上轮询。
 */
export interface TeamState {
    /** 根会话保存的选择；子会话跟随根，整棵树看到同一份。 */
    enabled: boolean;

    /** 未删除任务总数。 */
    task_count: number;

    /** 其中进行中的任务数；页头副题与关闭确认都读它。 */
    active_task_count: number;
}

/** 任务板的一行。 */
export interface TeamTaskRow {
    /** 任务身份。 */
    id: string;

    /** 版本号；本期只读，为将来的认领/完成留出 CAS 位点。 */
    revision: number;

    /** 标题；宿主已截断，客户端不再二次截断。 */
    subject: string;

    status: TeamTaskStatus;

    /** 负责人展示名；缺省表示未认领，界面留空而不是写"未分配"。 */
    owner?: string;
}

/** `teamTasks` 的返回值。 */
export interface TeamTasksResult {
    /** 已按 进行中 → 待处理 → 已完成 排序，最多 `MAX_TEAM_TASKS` 行。 */
    tasks: TeamTaskRow[];

    /** 未截断时的任务总数；大于 `tasks.length` 时界面提示"仅显示前 N 个"。 */
    total: number;

    /** 宿主完成这次读取的时间（毫秒）。 */
    read_at: number;
}

/** 切换团队协作；语义与宿主 `agentTeams.setEnabled` 一致。 */
export interface SetTeamModeCommand {
    command_id: string;
    session_id: string;

    /** 目标状态；缺省按 false 解析，老客户端行为不变。 */
    enabled: boolean;
}

/**
 * 切换回执里的结果。
 *
 * `persisted: false` 不是失败：宿主的模式选择**先生效再落盘**，落盘失败时选择
 * 已经生效，客户端必须按"已切换、但可能没写进日志"处理，不能提示成"没开"。
 */
export interface TeamModeResult {
    team: TeamState;
    persisted: boolean;
}

/**
 * 校验 `teamTasks` 读取请求。
 *
 * @param value 未受信任的请求体。
 * @returns 规范化后的会话 id。
 */
export function parseTeamTasksRequest(value: unknown): { session_id: string } {
    const request = object(value);
    return { session_id: id(request.session_id) };
}
