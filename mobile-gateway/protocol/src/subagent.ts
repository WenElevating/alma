/**
 * 子智能体（subagent）的线上形状（wire minor 26）。
 *
 * 这里的字段全部由宿主从父会话的 `subagent/catalog` 投影汇总而来：客户端只读，
 * 不推理宿主内部结构。所有新增字段都是可选的，老宿主不会发这些方法，老客户端
 * 在有新字段时按未知键忽略。
 */
import { fail } from './error.ts';
import { id, object, text } from './validation.ts';

/** 子代理过程中的一个步骤。 */
export interface SubagentStep {
    id: string;
    kind: 'reasoning' | 'text' | 'tool';
    text?: string;
    tool_call_id?: string;
    name?: string;
    category?: string;
    detail?: string;
    state?: 'running' | 'done' | 'failed';
    output_text?: string;
    truncated?: boolean;
}

/** 一个子代理的详情与过程记录（两端同构）。 */
export interface SubagentRunDetail {
    node: Record<string, unknown>;
    prompt: string;
    result: string;
    error?: string;
    steps: SubagentStep[];
    truncated: boolean;
    revision: number;
    read_at: number;
}

export function parseSubagentDetailRequest(value: unknown): { session_id: string; subagent_id: string } {
    const request = object(value);
    const subagentId = text(request.subagent_id, 200);
    if (subagentId.includes('/') || subagentId.includes('\\') || subagentId.includes('..')) return fail('INVALID_REQUEST');
    return { session_id: id(request.session_id), subagent_id: subagentId };
}

/** 子级生命周期模式；`external` 没有本地会话，客户端必须当作叶子。 */
export type SubagentMode = 'one-shot' | 'continuable' | 'external' | 'unknown';

/**
 * 读取某一层 catalog 失败的原因。
 *
 * 有值的行仍要展示已经拿到的字段（名字、创建时间、模式），只是不能展开下一层；
 * 客户端据此区分"空"与"读不出来"。
 */
export type SubagentUnavailable = 'corrupt' | 'unsupported' | 'unavailable' | 'moved';

/** 清单里的一个节点；直接子级的 `depth` 为 1。 */
export interface SubagentNode {
    /** 子会话 id；外部任务没有本地会话，这里是宿主给的稳定标识。 */
    session_id: string;
    parent_session_id: string;
    /** 兄弟间唯一的名字（斜杠路径的最后一段）；历史条目可能没有。 */
    name?: string;
    /** 创建时的描述，优先展示；没有时客户端退回会话标题。 */
    label?: string;
    mode: SubagentMode;
    /** 宿主给出的展示类型（如 reviewer／explore／executor）；缺省时客户端按名字兜底。 */
    agent_type?: string;
    /** 是否仍在跑；外部任务恒为 false（没有本地执行）。 */
    running: boolean;
    /** 最近一轮是否正常收尾；未知或仍在跑时省略，不用 false 冒充"失败"。 */
    settled?: boolean;
    created_at: number;
    /** 已结束轮次的累计时长（毫秒）；宿主算不出就省略。 */
    settled_ms?: number;
    /** 当前这一轮的开始时间（毫秒）；没在跑时省略。 */
    active_since?: number;
    /** 子会话累计 token；宿主读不到就省略。 */
    tokens?: number;
    has_children: boolean;
    depth: number;
    /** 从根到这里的斜杠路径；任何一段没名字时省略。 */
    path?: string;
    unavailable?: SubagentUnavailable;
    /** 父会话中发起该子代理的工具调用 id（关联主时间线的子代理卡片）。 */
    tool_call_id?: string;
    /** 该子代理是否允许用户直接发消息续聊（决定详情页是否显示输入框）。 */
    can_prompt?: boolean;
    /** 该子代理当前是否可被停止。 */
    can_interrupt?: boolean;
    /** 细粒度运行结局；老宿主未给时客户端按 running/settled 回退。 */
    outcome?: 'running' | 'success' | 'failed' | 'cancelled' | 'lost';
    /** 任务 prompt 摘要。 */
    prompt_summary?: string;
    /** 子代理结论摘要。 */
    result_summary?: string;
    /** 原始 agent 类型名（如 Explore）。 */
    subagent_type?: string;
    /** 子代理 agentId（ZCode 的 agent_<uuid>）。 */
    agent_id?: string;
}

/** 一棵子智能体树：根会话 + 展平的节点（按父级 catalog 顺序的稳定前序）。 */
export interface SubagentTree {
    root_session_id: string;
    nodes: SubagentNode[];
    /**
     * 根目录是否读得出来。
     *
     * false 表示"不知道"，客户端必须隐藏角标而不是显示 0；空数组 + true 才是"确实没有"。
     */
    counted: boolean;
    /** 节点数或深度触顶时为 true；客户端提示"仅显示前 N 个"，不静默截断。 */
    truncated?: boolean;
    /** 宿主完成这次读取的时间（毫秒），客户端显示"读取于 hh:mm"。 */
    read_at: number;
}

/** 单次清单的节点上限：超过就截断并置 `truncated`。 */
export const MAX_SUBAGENT_NODES = 200;
/** 深度上限；宿主自身的 `maxDepth` 更小的时候以宿主为准。 */
export const MAX_SUBAGENT_DEPTH = 8;

/** 给子会话补一句话；`queue` 排队到下一步，`steer` 在当前轮插入。 */
export interface SubagentPromptCommand {
    command_id: string;
    /** 父会话：授权与归属都以它为准。 */
    parent_session_id: string;
    /** 目标子会话。 */
    session_id: string;
    text: string;
    mode: 'queue' | 'steer';
}

/** 停掉子会话当前这一轮；队列里的消息保留。 */
export interface SubagentInterruptCommand {
    command_id: string;
    parent_session_id: string;
    session_id: string;
}

/** 只接受 `queue`／`steer`，其余一律拒绝，不做静默降级。 */
function modeOf(value: unknown): 'queue' | 'steer' {
    if (value !== 'queue' && value !== 'steer') return fail('INVALID_REQUEST');
    return value;
}

/**
 * 校验 `subagents` 读取请求。
 *
 * @param value 未受信任的请求体。
 * @returns 规范化后的根会话 id。
 */
export function parseSubagentsRequest(value: unknown): { session_id: string } {
    const request = object(value);
    return { session_id: id(request.session_id) };
}

/**
 * 校验 `subagentPrompt` 请求。
 *
 * 正文长度沿用控制通道的通用上限；内容原样透传，不做 markdown 或命令解析。
 *
 * @param value 未受信任的请求体。
 * @returns 规范化后的命令。
 */
export function parseSubagentPromptRequest(value: unknown): SubagentPromptCommand {
    const request = object(value);
    return {
        command_id: id(request.command_id),
        parent_session_id: id(request.parent_session_id),
        session_id: id(request.session_id),
        text: text(request.text, 64 * 1024),
        mode: modeOf(request.mode),
    };
}

/**
 * 校验 `subagentInterrupt` 请求。
 *
 * @param value 未受信任的请求体。
 * @returns 规范化后的命令。
 */
export function parseSubagentInterruptRequest(value: unknown): SubagentInterruptCommand {
    const request = object(value);
    return {
        command_id: id(request.command_id),
        parent_session_id: id(request.parent_session_id),
        session_id: id(request.session_id),
    };
}
