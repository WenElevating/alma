// 工作区管理服务：授权、创建/登记与「桌面选择器」的异步会话。
//
// 设计约束：
// - 手机端只能看见能力位允许的入口；宿主端口缺席时对应能力都不下发。
// - 浏览与新建走 `WorkspaceBrowsePort`（文件系统），只要求设备有控制权限；
//   注册走 `WorkspaceAdminPort`（宿主注册表），成功后把工作区并入设备授权。
// - 旧接口（`workspaceCreate` / pick 系列）保留给 wire ≤ 19 的客户端：新客户端
//   不再调用它们，但服务与能力位不删，避免旧版本升级前失效。
// - 新工作区并入设备授权后只增不减，不轮换 revision：在途连接不会被踢下线。
import { randomUUID } from 'node:crypto';
import { fail, object, id } from '../../protocol/src/index.ts';
import type { AuthenticatedDeviceContext, Device, DirectoryWorkspace, WorkspaceLevel, WorkspaceMkdirResult, WorkspaceRoots } from '../../protocol/src/index.ts';
import type { AccessService } from '../access/access-service.ts';
import { allowsWorkspace } from '../access/workspace-grant.ts';
import type { DeviceService } from '../devices/device-service.ts';
import type { WorkspaceAdminPort, WorkspaceBrowsePort } from './ports.ts';
import { validateWorkspaceName } from './naming.ts';

/** 桌面选择器的默认有效期：用户走到电脑前点选的时间预算。 */
const DEFAULT_PICK_TTL_MS = 120_000;
/** 结果保留窗口：过期后再留一会儿，避免手机最后一次轮询拿不到终态。 */
const PICK_RESULT_GRACE_MS = 30_000;

type PickStatus = 'pending' | 'picked' | 'cancelled' | 'expired' | 'failed';

interface PickState {
    readonly pick_id: string;
    readonly device_id: string;
    readonly expires_at: number;
    readonly controller: AbortController;
    status: PickStatus;
    path?: string;
    reason?: string;
}

export interface WorkspaceServiceDeps {
    readonly access: AccessService;
    readonly devices: DeviceService;
    /** 宿主全部工作区（含 path）；用于解析父目录，授权过滤在服务内完成。 */
    readonly listWorkspaces: () => Promise<readonly DirectoryWorkspace[]>;
    readonly admin?: WorkspaceAdminPort;
    /** 文件系统浏览端口；缺席时整组浏览 RPC 与 `workspace-browse` 能力位一起下线。 */
    readonly browse?: WorkspaceBrowsePort;
    readonly log?: (event: string, data: Record<string, unknown>) => void;
    readonly now?: () => number;
    readonly pickTtlMs?: number;
}

/** 手机可执行的工作区管理动作。 */
export class WorkspaceService {
    readonly #deps: WorkspaceServiceDeps;
    readonly #picks = new Map<string, PickState>();
    readonly #timers = new Set<NodeJS.Timeout>();

    constructor(deps: WorkspaceServiceDeps) {
        this.#deps = deps;
    }

    /** 宿主当前能提供的能力位；由 hello 按协商 minor 过滤后再下发。 */
    capabilities(): string[] {
        const admin = this.#deps.admin;
        const browse = this.#deps.browse;
        const capabilities: string[] = [];
        if (browse !== undefined) capabilities.push('workspace-browse');
        if (admin !== undefined) {
            capabilities.push('workspace-create');
            if (admin.pickKind() === 'native') capabilities.push('workspace-pick');
        }
        return capabilities;
    }

    /**
     * 进入浏览页的第一屏：主目录、平台与可用盘符。
     * @param context - 已鉴权设备。
     * @returns 根列表。
     */
    async browseRoots(context: AuthenticatedDeviceContext): Promise<WorkspaceRoots> {
        this.#requireControl(context);
        const browse = this.#requireBrowse();
        return browse.roots();
    }

    /**
     * 列一层目录。
     * @param context - 已鉴权设备。
     * @param request - `{path?, show_hidden?}`。
     * @returns 当前层与祖先链。
     */
    async browse(context: AuthenticatedDeviceContext, request: unknown): Promise<WorkspaceLevel> {
        const device = this.#requireControl(context);
        const browse = this.#requireBrowse();
        const body = object(request);
        const path = optionalPath(body.path);
        const showHidden = body.show_hidden === true;
        const level = await browse.list(path, showHidden);
        // 审计只记层级深度与条目数：路径本身就是用户隐私。
        this.#log('workspace.browse', device, {
            depth: level.crumbs.length,
            entries: level.entries.length,
            truncated: level.truncated,
            hidden: showHidden,
        });
        return level;
    }

    /**
     * 在当前层新建子目录（不登记）。
     *
     * 只建目录、不注册：登记由客户端在用户点「创建并选择」后连同选中一起完成，
     * 这样"建了但不想要"不会在工作区列表里留下空条目。
     * @param context - 已鉴权设备。
     * @param request - `{parent_path, name}`。
     * @returns 新目录绝对路径。
     */
    async mkdir(context: AuthenticatedDeviceContext, request: unknown): Promise<WorkspaceMkdirResult> {
        const device = this.#requireControl(context);
        const browse = this.#requireBrowse();
        const body = object(request);
        const parentPath = requiredPath(body.parent_path);
        const name = validateWorkspaceName(body.name);
        const result = await browse.mkdir(parentPath, name);
        this.#log('workspace.mkdir', device, { created: true });
        return result;
    }

    /**
     * 把一个已浏览到的目录登记为工作区。
     *
     * 与旧 `workspaceAdopt` 的区别：不再消费桌面 pick，路径由设备在浏览页给出。
     * 权限模型随之放宽为"设备只要控制权限即可登记本机可访问的目录"，这是产品
     * 明确选择的取舍（整盘可浏览）；注册表侧仍只做只增授权。
     * @param context - 已鉴权设备。
     * @param request - `{path}`。
     * @returns 登记或复用的工作区。
     */
    async register(
        context: AuthenticatedDeviceContext,
        request: unknown
    ): Promise<{
        workspace: { workspace_id: string; title: string; path: string };
        created: boolean;
    }> {
        const device = this.#requireControl(context);
        const admin = this.#requireAdmin();
        const path = requiredPath(object(request).path);
        const created = await admin.adoptPath(path).catch(() => fail('WORKSPACE_REGISTER_FAILED'));
        this.#grant(device, created.workspace_id);
        this.#log('workspace.register', device, {
            workspace_id: created.workspace_id,
            created: created.created,
        });
        return {
            workspace: { workspace_id: created.workspace_id, title: created.title, path: created.path },
            created: created.created,
        };
    }

    /**
     * 在已授权父工作区里新建子文件夹并注册。
     * @param context - 已鉴权设备。
     * @param request - `{parent_workspace_id, name}`。
     * @returns 新建或复用的工作区。
     */
    async createInPlace(
        context: AuthenticatedDeviceContext,
        request: unknown
    ): Promise<{
        workspace: { workspace_id: string; title: string; path: string };
        created: boolean;
    }> {
        const device = this.#requireControl(context);
        const admin = this.#requireAdmin();
        const body = object(request);
        const parentId = id(body.parent_workspace_id);
        const name = validateWorkspaceName(body.name);
        if (!allowsWorkspace(device, parentId)) return fail('WORKSPACE_PARENT_FORBIDDEN');
        const workspaces = await this.#deps.listWorkspaces();
        const parent = workspaces.find(item => item.workspace_id === parentId);
        if (parent === undefined || parent.path === undefined || parent.path === '') {
            return fail('WORKSPACE_PARENT_FORBIDDEN');
        }
        const created = await admin.createFolder(parent.path, name).catch(() => fail('WORKSPACE_CREATE_FAILED'));
        this.#grant(device, created.workspace_id);
        this.#log('workspace.create', device, {
            mode: 'folder',
            workspace_id: created.workspace_id,
            created: created.created,
        });
        return {
            workspace: { workspace_id: created.workspace_id, title: created.title, path: created.path },
            created: created.created,
        };
    }

    /**
     * 打开桌面目录选择器；立即返回 pick_id，手机轮询结果。
     * @param context - 已鉴权设备。
     * @returns 带截止时刻的 pick 标识。
     */
    pickBegin(context: AuthenticatedDeviceContext): { pick_id: string; expires_at: number } {
        const device = this.#requireControl(context);
        const admin = this.#requireAdmin();
        if (admin.pickKind() !== 'native') return fail('WORKSPACE_PICK_UNAVAILABLE');
        // 同一设备只保留一个在途 pick：新的请求取消旧的，避免电脑上堆一串对话框。
        for (const state of this.#picks.values()) {
            if (state.device_id === device.device_id && state.status === 'pending') {
                state.controller.abort();
                state.status = 'cancelled';
            }
        }
        const now = this.#now();
        const state: PickState = {
            pick_id: randomUUID(),
            device_id: device.device_id,
            expires_at: now + (this.#deps.pickTtlMs ?? DEFAULT_PICK_TTL_MS),
            controller: new AbortController(),
            status: 'pending',
        };
        this.#picks.set(state.pick_id, state);
        void admin.pick(state.controller.signal).then(
            path => {
                if (state.status !== 'pending') return;
                if (path === null) {
                    state.status = 'cancelled';
                    return;
                }
                state.status = 'picked';
                state.path = path;
            },
            error => {
                if (state.status !== 'pending') return;
                state.status = state.controller.signal.aborted ? 'cancelled' : 'failed';
                if (state.status === 'failed') state.reason = 'WORKSPACE_PICK_FAILED';
                if (state.status === 'failed') this.#deps.log?.('workspace.pick.failed', { pick_id: state.pick_id, error: String(error) });
            }
        );
        this.#schedule(() => {
            if (state.status === 'pending') {
                state.status = 'expired';
                state.controller.abort();
            }
        }, this.#deps.pickTtlMs ?? DEFAULT_PICK_TTL_MS);
        this.#schedule(() => this.#picks.delete(state.pick_id), (this.#deps.pickTtlMs ?? DEFAULT_PICK_TTL_MS) + PICK_RESULT_GRACE_MS);
        return { pick_id: state.pick_id, expires_at: state.expires_at };
    }

    /**
     * 轮询一次桌面选择结果。
     * @param context - 已鉴权设备。
     * @param request - `{pick_id}`。
     * @returns 当前状态；`picked` 时附绝对路径。
     */
    pickResult(
        context: AuthenticatedDeviceContext,
        request: unknown
    ): {
        status: PickStatus;
        path?: string;
        reason?: string;
    } {
        const device = this.#requireControl(context);
        const state = this.#pickOf(device, object(request).pick_id);
        return {
            status: state.status,
            ...(state.path === undefined ? {} : { path: state.path }),
            ...(state.reason === undefined ? {} : { reason: state.reason }),
        };
    }

    /**
     * 取消一次在途选择（手机端关闭等待卡）。
     * @param context - 已鉴权设备。
     * @param request - `{pick_id}`。
     */
    pickCancel(context: AuthenticatedDeviceContext, request: unknown): { status: 'cancelled' } {
        const device = this.#requireControl(context);
        const state = this.#pickOf(device, object(request).pick_id);
        if (state.status === 'pending') {
            state.status = 'cancelled';
            state.controller.abort();
        }
        return { status: 'cancelled' };
    }

    /**
     * 把一次已选中的路径注册为工作区（消费 pick）。
     * @param context - 已鉴权设备。
     * @param request - `{pick_id}`。
     * @returns 新建或复用的工作区。
     */
    async adopt(
        context: AuthenticatedDeviceContext,
        request: unknown
    ): Promise<{
        workspace: { workspace_id: string; title: string; path: string };
        created: boolean;
    }> {
        const device = this.#requireControl(context);
        const admin = this.#requireAdmin();
        const state = this.#pickOf(device, object(request).pick_id);
        if (state.status === 'expired') return fail('WORKSPACE_PICK_EXPIRED');
        if (state.status !== 'picked' || state.path === undefined) return fail('WORKSPACE_PICK_UNKNOWN');
        const path = state.path;
        // 先消费再创建：同一 pick 不允许重复登记。
        this.#picks.delete(state.pick_id);
        const created = await admin.adoptPath(path).catch(() => fail('WORKSPACE_CREATE_FAILED'));
        this.#grant(device, created.workspace_id);
        this.#log('workspace.create', device, {
            mode: 'pick',
            workspace_id: created.workspace_id,
            created: created.created,
        });
        return {
            workspace: { workspace_id: created.workspace_id, title: created.title, path: created.path },
            created: created.created,
        };
    }

    /** 释放定时器（应用关闭链会调用）。 */
    close(): void {
        for (const state of this.#picks.values()) state.controller.abort();
        this.#picks.clear();
        for (const timer of this.#timers) clearTimeout(timer);
        this.#timers.clear();
    }

    /** 工作区操作都要求控制权限：只读设备只能看列表。 */
    #requireControl(context: AuthenticatedDeviceContext): Device {
        const device = this.#deps.access.current(context);
        if (!device.scopes.includes('control.session')) return fail('FORBIDDEN');
        return device;
    }

    /** 宿主没有工作区管理端口时，RPC 与能力位一起缺席；走到这里说明是旧前端。 */
    #requireAdmin(): WorkspaceAdminPort {
        const admin = this.#deps.admin;
        if (admin === undefined) return fail('UNSUPPORTED');
        return admin;
    }

    /** 取本设备的 pick；别人的 pick 与不存在一律按未知处理，避免探测。 */
    #pickOf(device: Device, raw: unknown): PickState {
        const pickId = id(raw);
        const state = this.#picks.get(pickId);
        if (state === undefined || state.device_id !== device.device_id) return fail('WORKSPACE_PICK_UNKNOWN');
        return state;
    }

    /** 新工作区并入设备授权；只增不减，不轮换 revision。 */
    #grant(device: Device, workspaceId: string): void {
        if (device.workspace_ids.includes(workspaceId)) return;
        this.#deps.devices.addWorkspaceGrant(device.device_id, workspaceId);
    }

    /** 审计日志只带设备与工作区 id，不写完整路径。 */
    #log(event: string, device: Device, data: Record<string, unknown>): void {
        this.#deps.log?.(event, { device_id: device.device_id, ...data });
    }

    /** 宿主没有浏览端口时，整组浏览 RPC 与能力位一起缺席；走到这里说明是旧前端。 */
    #requireBrowse(): WorkspaceBrowsePort {
        const browse = this.#deps.browse;
        if (browse === undefined) return fail('WORKSPACE_BROWSE_UNAVAILABLE');
        return browse;
    }

    /** 当前时间（测试可注入）。 */
    #now(): number {
        return this.#deps.now?.() ?? Date.now();
    }

    /** 注册一个可清理的定时器；unref 避免它单独撑住宿主退出。 */
    #schedule(run: () => void, delay: number): void {
        const timer = setTimeout(() => {
            this.#timers.delete(timer);
            run();
        }, delay);
        timer.unref?.();
        this.#timers.add(timer);
    }
}

/** 绝对路径入参的上限：与协议 schema 的 maxLength 对齐，避免超长串进 realpath。 */
const MAX_PATH_LENGTH = 4096;

/**
 * 解析可选的浏览路径。
 *
 * 只做"是不是一段合理长度的字符串"这一层校验：绝对性、存在性与是否目录由浏览端口
 * 结合平台规则判断（那里能 realpath，也能区分 Windows 的限定形式）。
 * @param raw - 未信任入参。
 * @returns 路径或 undefined（表示主目录）。
 */
function optionalPath(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string' || raw === '' || raw.length > MAX_PATH_LENGTH) {
        return fail('WORKSPACE_PATH_INVALID');
    }
    return raw;
}

/**
 * 解析必填的绝对路径。
 * @param raw - 未信任入参。
 * @returns 路径。
 */
function requiredPath(raw: unknown): string {
    const path = optionalPath(raw);
    if (path === undefined) return fail('WORKSPACE_PATH_INVALID');
    return path;
}
