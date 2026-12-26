/**
 * 宿主侧「工作区管理」端口。
 *
 * 插件核心只依赖这个端口，DSH 由 `workspaceRegistry` + `directoryPicker` 实现，
 * ZCode 等没有相应能力的宿主不提供该端口——能力位随之下线，手机端隐藏入口。
 */
import type { WorkspaceLevel, WorkspaceMkdirResult, WorkspaceRoots } from '../../protocol/src/index.ts';

export interface CreatedWorkspace {
    workspace_id: string;
    title: string;
    /** 规范化后的绝对路径（由宿主 realpath 后返回）。 */
    path: string;
    /** false 表示目录/注册已存在，复用了现有工作区。 */
    created: boolean;
}

export interface WorkspaceAdminPort {
    /**
     * 在已存在的父目录下新建一个子目录并注册为工作区。
     * @param parentPath - 父工作区根目录的绝对路径。
     * @param name - 已通过单段校验的目录名。
     */
    createFolder(parentPath: string, name: string): Promise<CreatedWorkspace>;

    /**
     * 把一个已存在的绝对路径注册为工作区。
     * @param path - 来自桌面选择器的绝对路径。
     */
    adoptPath(path: string): Promise<CreatedWorkspace>;

    /**
     * 桌面选择器的交互形态。
     * @returns `native` 才能在电脑上弹窗；其余形态（browse/未安装）返回 undefined。
     */
    pickKind(): 'native' | undefined;

    /**
     * 在桌面打开目录选择器。
     * @param signal - 取消信号（手机取消、超时或断开）。
     * @returns 选中的绝对路径；用户关闭对话框返回 null。
     */
    pick(signal: AbortSignal): Promise<string | null>;
}

/**
 * 宿主侧「目录浏览」端口：只碰文件系统，不碰工作区注册表。
 *
 * 与 {@link WorkspaceAdminPort} 分开的理由：浏览是纯文件系统能力（DSH 与将来的
 * 其它宿主都能实现），注册才需要宿主的 workspaceRegistry。两者组合出「在手机上
 * 翻电脑目录并选定工作区」，但任何一方缺席时只有对应 RPC 下线。
 */
export interface WorkspaceBrowsePort {
    /** 进入浏览页的第一屏：主目录、平台与可用盘符。 */
    roots(): Promise<WorkspaceRoots>;

    /**
     * 列一层目录（只含子目录）。
     * @param path - 绝对路径；`undefined` 表示主目录。
     * @param showHidden - 是否包含以 `.` 开头的目录。
     */
    list(path: string | undefined, showHidden: boolean): Promise<WorkspaceLevel>;

    /**
     * 在父目录下新建子目录；已存在视为成功。
     * @param parentPath - 父目录绝对路径。
     * @param name - 已通过单段校验的目录名。
     */
    mkdir(parentPath: string, name: string): Promise<WorkspaceMkdirResult>;
}
