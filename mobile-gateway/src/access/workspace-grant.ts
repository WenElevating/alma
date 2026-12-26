// 工作区授权判定：把「授权」从一份会过期的 id 清单变成一条可实时求值的规则。
//
// 背景：设备授权曾经只保存「授权那一刻的全部工作区 id」，之后桌面新建的工作区永远
// 进不了这份快照，手机端表现为「明明有会话在跑，列表里却没有」。现在设备记录携带
// `workspace_scope`：`all` 按宿主当前注册表现算，`selected` 才逐条比对快照。
//
// 这里是**唯一**的授权规则实现：access、会话列表、目录推送、工作区根目录都必须调用
// 它，不要再各自写 `workspace_ids.includes(...)`。
import type { Device, WorkspaceScope } from '../../protocol/src/index.ts';

/**
 * 归一化设备的工作区范围。
 *
 * @param device - 读到的设备记录（旧记录可能没有该字段）。
 * @returns `all` 或 `selected`；缺字段按 `selected`（历史快照语义）解释。
 */
export function workspaceScopeOf(device: Pick<Device, 'workspace_scope'>): WorkspaceScope {
    return device.workspace_scope === 'all' ? 'all' : 'selected';
}

/**
 * 该设备是否按「全部工作区（含以后新建）」授权。
 *
 * @param device - 设备记录。
 * @returns 真实时授权返回 true；快照授权返回 false。
 */
export function hasLiveWorkspaceScope(device: Pick<Device, 'workspace_scope'>): boolean {
    return workspaceScopeOf(device) === 'all';
}

/**
 * 该设备能否访问指定工作区。
 *
 * `all` 只要求 id 非空：调用方的 workspace id 要么由宿主自己解析（会话归属、
 * 注册表根目录），要么已经对照注册表校验过（create / register）。任何**客户端直传**
 * 的 id 仍必须在调用点先做存在性或路径包含校验。
 *
 * @param device - 设备记录。
 * @param workspaceId - 目标工作区 id。
 * @returns 允许返回 true；空 id 恒为 false（未归属工作区的会话不得借 `all` 放行）。
 */
export function allowsWorkspace(device: Pick<Device, 'workspace_scope' | 'workspace_ids'>, workspaceId: string): boolean {
    if (workspaceId === '') return false;
    if (hasLiveWorkspaceScope(device)) return true;
    return device.workspace_ids.includes(workspaceId);
}

/**
 * 把一份宿主给出的工作区列表降到该设备可见的部分。
 *
 * @param device - 设备记录。
 * @param all - 宿主当前的工作区（注册表投影）。
 * @returns 可见工作区；`all` 原样返回，`selected` 按固化列表过滤。
 */
export function visibleWorkspaces<T extends { workspace_id: string }>(device: Pick<Device, 'workspace_scope' | 'workspace_ids'>, all: readonly T[]): T[] {
    if (hasLiveWorkspaceScope(device)) return [...all];
    return all.filter(item => allowsWorkspace(device, item.workspace_id));
}
