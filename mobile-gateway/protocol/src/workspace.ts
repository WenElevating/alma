/** 工作区投影：列表、创建与目录选择共用的最小形状。 */
export interface Workspace {
    workspace_id: string;
    title: string;
    /**
     * 工作区根目录的绝对路径（wire 19）。
     *
     * 老宿主不返回；手机端只把它当副标题/确认信息展示，不据此做本地路径拼接。
     */
    path?: string;
}

/** `workspaceCreate`：在已授权工作区内新建一个子文件夹并注册。 */
export interface WorkspaceCreateRequest {
    parent_workspace_id: string;
    /** 单段目录名：不含分隔符、`.`/`..` 或控制字符。 */
    name: string;
}

/** `workspaceAdopt`：把一次桌面选择的结果注册为工作区。 */
export interface WorkspaceAdoptRequest {
    pick_id: string;
}

/** 创建/登记成功的统一回执。 */
export interface WorkspaceCreateResult {
    workspace: Workspace;
    /** false = 目录或注册已存在，复用了现有工作区。 */
    created: boolean;
}

/** `workspacePickBegin`：桌面已打开选择器。 */
export interface WorkspacePickBeginResult {
    pick_id: string;
    /** 选择器的截止时刻（宿主时钟，毫秒）。 */
    expires_at: number;
}

/** 一次桌面选择的状态；`picked` 时带绝对路径。 */
export type WorkspacePickStatus = 'pending' | 'picked' | 'cancelled' | 'expired' | 'failed';

export interface WorkspacePickResult {
    status: WorkspacePickStatus;
    /** 仅在 `picked` 时存在；手机原样交给 `workspaceAdopt` 之前先展示给用户确认。 */
    path?: string;
    /** 仅在 `failed` 时存在；封闭错误码，手机据此给文案。 */
    reason?: string;
}

/** 一个可跳转的根：Windows 盘符（`D:\`）或主目录。 */
export interface WorkspaceRoot {
    /** 展示名：`C:` / `主目录`。 */
    name: string;
    /** 绝对路径；客户端不自行拼接。 */
    path: string;
}

/** `workspaceRoots`：进入浏览页时的第一屏。 */
export interface WorkspaceRoots {
    /** 宿主账户的主目录，用于面包屑根锚点与「主目录」入口。 */
    home: string;
    /** 宿主平台；手机据此选择路径分隔符的展示方式，不做本地拼接。 */
    platform: 'win32' | 'posix';
    /** 存在的盘符或 `/`；不含主目录（主目录由 `home` 单独表达）。 */
    roots: WorkspaceRoot[];
}

/** 面包屑的一段；每段都是跳转目标。 */
export interface WorkspaceCrumb {
    /** 末段为目录名；根段为完整路径（Windows `C:\`、POSIX `/`）。 */
    name: string;
    path: string;
}

/** 一层里的一个子目录。只给目录，不给文件。 */
export interface WorkspaceEntry {
    /** 目录名（单段）。 */
    name: string;
    /** 绝对路径。 */
    path: string;
}

/** `workspaceBrowse` 的响应：一层目录 + 它的祖先链。 */
export interface WorkspaceLevel {
    /** 当前层的绝对路径。 */
    path: string;
    /** 宿主主目录。 */
    home: string;
    /** 从根到当前层，含两端。 */
    crumbs: WorkspaceCrumb[];
    /** 直接子目录，按名字升序；隐藏项已按请求过滤。 */
    entries: WorkspaceEntry[];
    /** true = 这一层还有更多目录没返回（超过条数或字节预算）。 */
    truncated: boolean;
}

/** `workspaceBrowse`：列某一层；`path` 省略时用主目录。 */
export interface WorkspaceBrowseRequest {
    path?: string;
    /** 默认 false：不返回以 `.` 开头的目录。 */
    show_hidden?: boolean;
}

/** `workspaceMkdir`：在当前层新建一个子目录。 */
export interface WorkspaceMkdirRequest {
    /** 父目录绝对路径（来自 `workspaceBrowse` 的 `path`）。 */
    parent_path: string;
    /** 单段目录名：不含分隔符、`.`/`..` 或控制字符。 */
    name: string;
}

/** `workspaceMkdir` 的回执；已存在时返回同一路径。 */
export interface WorkspaceMkdirResult {
    path: string;
}

/** `workspaceRegister`：把一个已浏览到的目录登记为工作区。 */
export interface WorkspaceRegisterRequest {
    path: string;
}
