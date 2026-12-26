import { fail } from './error.ts';
import { LOG_CAPABILITY, LOG_REPORT_CAPABILITY } from './log.ts';
import { WORKSPACE_CHANGES_CAPABILITY } from './changes.ts';
import { TEAM_CAPABILITY } from './team.ts';
import { PROVIDER_CATALOG_CAPABILITY, USAGE_OVERVIEW_CAPABILITY } from './providers.ts';
const LEGACY_CAPABILITIES = ['device-auth', 'session-control', 'session-settings', 'permission-presets', 'approval-conditional', 'follow-baseline'] as const;
/** minor 1 追加的能力：会话同步与游标确认。 */
const SYNC_CAPABILITIES = ['session-sync', 'cursor-ack'] as const;
/** minor 3 追加的能力：会话列表带待决审批计数。 */
const APPROVAL_COUNT_CAPABILITIES = ['approval-count'] as const;
/** 已停用的 minor 4 能力名：只保留 wire 识别，任何协商档位都不再宣告。 */
export const ATTACHMENT_IMAGE_CAPABILITY = 'attachment-images';
/** minor 5 追加的能力：计划模式状态、计划正文投影与审阅问答。 */
const PLAN_CAPABILITIES = ['plan-mode'] as const;
/** minor 6 追加的能力：配对请求可携带安装级 `device_key`，宿主据此复用设备记录。 */
const DEVICE_IDENTITY_CAPABILITIES = ['device-identity'] as const;
/** minor 7 追加的能力：hello 下发手机可用入口候选（局域网 + 公网中继）。 */
const ENDPOINT_CAPABILITIES = ['endpoint-candidates'] as const;
/**
 * minor 7 追加的能力：计划模式可写（`setPlanMode.active`，进入而不只是退出）。
 *
 * 与 `endpoint-candidates` 同档：两者都是宿主在 minor 7 这一版同时具备的能力，
 * 分开成 minor 8 只会让手机为了同一个发布多宣告一档，没有客户端能只拿到其中一半。
 */
const PLAN_WRITE_CAPABILITIES = ['plan-mode-write'] as const;
/**
 * minor 8 追加的能力：读会话队列并按项变更（立即发送 / 删除 / 编辑）。
 *
 * 手机端据此决定要不要在输入框上方画排队胶囊；老宿主没有这一位时只看不动的
 * 发送行为，不会因为多发了 `detail.queue` 期待而报错。
 */
const QUEUE_CAPABILITIES = ['prompt-queue'] as const;
/** 这个能力的名字：宿主与手机都要按它判断"能不能读/改待发队列"。 */
export const QUEUE_CAPABILITY = 'prompt-queue';
/**
 * minor 9 追加的能力：手机上传图片并以回执形式把它带进 prompt。
 *
 * 与会话图片读取分开协商；上传回执并不授予任意附件读取权限。
 */
const ATTACHMENT_UPLOAD_CAPABILITIES = ['prompt-attachments'] as const;
/** 手机按它判断"宿主能不能收附件"（上传路由与 prompt 回执同时存在才算）。 */
export const ATTACHMENT_UPLOAD_CAPABILITY = 'prompt-attachments';
/**
 * minor 10 追加的能力：会话列表带 `blank`（空白会话），且 `create` 可带 `session_id` 复用。
 *
 * 两者是同一件事的两半：桌面端把空白会话当「新建会话」占位（其余隐藏、不落盘），
 * 新建时按工作区 reuse-or-create。手机端拿到 `blank` 才能照此隐藏，拿到 reuse 才能
 * 与桌面行为一致；缺任一半都只会退回"新建即多条空会话"的旧观感。
 */
const BLANK_SESSION_CAPABILITIES = ['session-blank', 'blank-session-reuse'] as const;
/** 手机按它判断"会话列表行里有没有 blank 标记"。 */
export const BLANK_SESSION_CAPABILITY = 'session-blank';
/** 手机按它判断"create 能不能带 session_id 复用空白会话"。 */
export const BLANK_SESSION_REUSE_CAPABILITY = 'blank-session-reuse';
/**
 * minor 11 追加的能力：`detail` 带 `stats`（速度 / 上下文 / 用量 / 轮步 / 耗时）。
 *
 * 统计只挂在 `detail` 上、不新增 RPC：手机在打开会话、每轮结束、点开统计弹层时
 * 各取一次即可，没有"另开一条轮询"的必要。
 */
const SESSION_STATS_CAPABILITIES = ['session-stats'] as const;
/** 手机按它判断"这颗统计芯片有没有数据可显示"。 */
export const SESSION_STATS_CAPABILITY = 'session-stats';
/**
 * minor 12 追加的能力：手机可按路径取宿主工作区里的图片。
 *
 * 为什么需要：模型常在回答里写绝对本地路径（`![x](D:\\proj\\.shots\\a.png)`），
 * 桌面端有 `fileMediaUrl` 把它解析成 `/api/file` 才能显示；手机没有那条 owner 路由，
 * 于是历史里只剩"图片未加载"。这一位代表宿主已提供**设备侧**只读图片路由
 * `/dsh-remote/files/v1?path=`，且该路由只放行该设备被授权工作区内的图片。
 */
const WORKSPACE_IMAGE_CAPABILITIES = ['workspace-images'] as const;
/** 手机按它判断"能不能显示回答里的本地路径图片"。 */
export const WORKSPACE_IMAGE_CAPABILITY = 'workspace-images';
/**
 * minor 16 追加的能力：工作区图片路由能解析**相对路径**。
 *
 * 为什么需要：模型写进回答的图片地址经常是 `![x](test/visual/a.png)`——桌面端按
 * 会话所属工作区解析才能显示，手机以前只认绝对路径，于是历史里剩下一排「图片未加载」。
 * 这一位代表 `GET /dsh-remote/files/v1?path=<相对路径>&workspace_id=<id>` 可用
 * （带 `workspace_id` 时相对路径只在该工作区内解析）。老宿主没有它，手机不做尝试，
 * 直接显示"需要更新的桌面插件"，而不是发一条注定 400 的请求。
 */
const WORKSPACE_RELATIVE_IMAGE_CAPABILITIES = ['workspace-relative-images'] as const;
/** 手机按它判断"相对路径的图片能不能显示"。 */
export const WORKSPACE_RELATIVE_IMAGE_CAPABILITY = 'workspace-relative-images';
/**
 * minor 13 追加的能力：手机可以回答宿主的 `ask_user_question`。
 *
 * 这一位代表两个 RPC 同时存在（`userQuestions` 读、`answerQuestion` 写）。
 * 老宿主没有它时，手机上只能看到时间线里那行「等待你的操作」，不弹面板。
 */
const USER_QUESTION_CAPABILITIES = ['user-question-answer'] as const;
/** 手机按它判断"能不能弹提问面板并回答问题"。 */
export const USER_QUESTION_CAPABILITY = 'user-question-answer';
/**
 * minor 14 追加的能力：手机可以让宿主压缩当前会话较早的历史。
 *
 * 这一位代表 `compact` RPC 存在，且宿主的压缩 seam 可用（`ctx.compaction`）。
 * 压缩会**重写会话历史**（surface replace），所以能力位比"能不能发请求"更重要：
 * 老宿主没有它时，指令面板直接标不可用，而不是发一条没人认的 RPC。
 */
const SESSION_COMPACT_CAPABILITIES = ['session-compact'] as const;
/** 手机按它判断"指令面板里这一条能不能执行"。 */
export const SESSION_COMPACT_CAPABILITY = 'session-compact';
/**
 * minor 15 追加的能力：手机可以把一份分片报告（两端 JSONL + 状态快照）上报到桌面。
 *
 * 这一位代表 `logReport` 的四个阶段（begin/chunk/commit/abort）都存在。它比
 * `diagnostic-logs` 更强：那一位只保证"能取回一小段合并包"，装不下落盘文件。
 * 老宿主没有这一位时，手机退回 `logBundle` 单发，而不是发一条没人认的 RPC。
 */
const LOG_REPORT_CAPABILITIES = [LOG_REPORT_CAPABILITY] as const;
/** 这个能力的名字：宿主与手机都要按它判断"对方能不能给候选地址"。 */
export const ENDPOINT_CAPABILITY = 'endpoint-candidates';
/** 手机按它判断"宿主能不能进入计划模式"（而不是只能退出）。 */
export const PLAN_WRITE_CAPABILITY = 'plan-mode-write';
/** 到 minor 5 为止的全部能力（minor 6 之前客户端可见的上限）。 */
const UP_TO_MINOR_5 = [...LEGACY_CAPABILITIES, ...SYNC_CAPABILITIES, ...APPROVAL_COUNT_CAPABILITIES, LOG_CAPABILITY, ...PLAN_CAPABILITIES] as const;
/** 到 minor 6 为止的全部能力（minor 7 之前客户端可见的上限）。 */
const UP_TO_MINOR_6 = [...UP_TO_MINOR_5, ...DEVICE_IDENTITY_CAPABILITIES] as const;
/** 到 minor 7 为止的全部能力（minor 8 之前客户端可见的上限）。 */
const UP_TO_MINOR_7 = [...UP_TO_MINOR_6, ...ENDPOINT_CAPABILITIES, ...PLAN_WRITE_CAPABILITIES] as const;
/** 到 minor 8 为止的全部能力（minor 9 之前客户端可见的上限）。 */
const UP_TO_MINOR_8 = [...UP_TO_MINOR_7, ...QUEUE_CAPABILITIES] as const;
/** 到 minor 9 为止的全部能力（minor 10 之前客户端可见的上限）。 */
const UP_TO_MINOR_9 = [...UP_TO_MINOR_8, ...ATTACHMENT_UPLOAD_CAPABILITIES] as const;
const UP_TO_MINOR_10 = [...UP_TO_MINOR_9, ...BLANK_SESSION_CAPABILITIES] as const;
const UP_TO_MINOR_11 = [...UP_TO_MINOR_10, ...SESSION_STATS_CAPABILITIES] as const;
const UP_TO_MINOR_12 = [...UP_TO_MINOR_11, ...WORKSPACE_IMAGE_CAPABILITIES] as const;
const UP_TO_MINOR_13 = [...UP_TO_MINOR_12, ...USER_QUESTION_CAPABILITIES] as const;
/** 到 minor 14 为止的全部能力（minor 15 之前客户端可见的上限）。 */
const UP_TO_MINOR_14 = [...UP_TO_MINOR_13, ...SESSION_COMPACT_CAPABILITIES] as const;
/** 到 minor 15 为止的全部能力（minor 16 之前客户端可见的上限）。 */
const UP_TO_MINOR_15 = [...UP_TO_MINOR_14, ...LOG_REPORT_CAPABILITIES] as const;
/**
 * minor 17 追加的能力：`directory` 流存在，列表状态可以靠推送而不是轮询。
 *
 * 老宿主没有这一位时，手机退回轮询（0.6.20 的自适应节拍）；发一条没人认的
 * 流请求只会拿到未知方法错误，所以能力位是硬前提。
 */
const DIRECTORY_STREAM_CAPABILITIES = ['session-directory-stream'] as const;
/** 手机按它判断"能不能收到目录增量推送"。 */
export const DIRECTORY_STREAM_CAPABILITY = 'session-directory-stream';
const UP_TO_MINOR_16 = [...UP_TO_MINOR_15, ...WORKSPACE_RELATIVE_IMAGE_CAPABILITIES] as const;
/** minor 17：目录推送（snapshot/delta/heartbeat/resync）。 */
const UP_TO_MINOR_17 = [...UP_TO_MINOR_16, ...DIRECTORY_STREAM_CAPABILITIES] as const;
const TURN_OUTCOME_CAPABILITIES = ['session-turn-outcome'] as const;
/** 手机按它判断"行里有没有 last_turn（结束原因）"，从而决定会不会有会话结束提醒。 */
export const TURN_OUTCOME_CAPABILITY = 'session-turn-outcome';
/** minor 18：会话行带结束原因。 */
const UP_TO_MINOR_18 = [...UP_TO_MINOR_17, ...TURN_OUTCOME_CAPABILITIES] as const;

/** minor 19：工作区管理。`create` = 可在已授权工作区内新建文件夹；`pick` = 桌面可弹目录选择器。 */
const WORKSPACE_CREATE_CAPABILITIES = ['workspace-create'] as const;
/** 手机按它决定"新建文件夹"入口是否出现。 */
export const WORKSPACE_CREATE_CAPABILITY = 'workspace-create';
const WORKSPACE_PICK_CAPABILITIES = ['workspace-pick'] as const;
/** 手机按它决定"在电脑上选择文件夹"入口是否出现（宿主没有 native picker 时不下发）。 */
export const WORKSPACE_PICK_CAPABILITY = 'workspace-pick';
const UP_TO_MINOR_19 = [...UP_TO_MINOR_18, ...WORKSPACE_CREATE_CAPABILITIES, ...WORKSPACE_PICK_CAPABILITIES] as const;

/**
 * minor 20：在手机上浏览电脑目录。
 *
 * 一位覆盖四个 RPC：列盘符/主目录、列一层目录、在当前层建目录、把某层登记为工作区。
 * 宿主没有文件系统浏览端口时（如 ZCode）不下发，手机端只保留已登记工作区列表。
 */
const WORKSPACE_BROWSE_CAPABILITIES = ['workspace-browse'] as const;
/** 手机按它决定"浏览电脑文件夹"入口是否出现。 */
export const WORKSPACE_BROWSE_CAPABILITY = 'workspace-browse';
const UP_TO_MINOR_20 = [...UP_TO_MINOR_19, ...WORKSPACE_BROWSE_CAPABILITIES] as const;
/**
 * minor 21：按持久会话事件归属读取图片；必须同时提供会话可读事件查询与图片服务。
 *
 * `/dsh-remote/attachments/v2/<hex>` 要求 `session_id`、`event_seq` 和完整图片元数据。
 * 客户端从事件信封取得归属，不给 ImageAttachmentRef 增加 wire 字段。
 */
export const SESSION_ATTACHMENT_IMAGE_CAPABILITY = 'session-attachment-images';
const UP_TO_MINOR_21 = [...UP_TO_MINOR_20, SESSION_ATTACHMENT_IMAGE_CAPABILITY] as const;
/** minor 22 binds directory resume to generation and atomic chunked snapshots. */
export const DIRECTORY_V2_CAPABILITY = 'session-directory-v2';
const UP_TO_MINOR_22 = [...UP_TO_MINOR_21, DIRECTORY_V2_CAPABILITY] as const;
/** minor 25：只读的工作区改动审阅。 */
const UP_TO_MINOR_25 = [...UP_TO_MINOR_22, WORKSPACE_CHANGES_CAPABILITY] as const;
/**
 * minor 26：子智能体清单与控制。
 *
 * 两位分开：`subagent-tree` 只保证能读清单；`subagent-control` 还要求宿主能往
 * 子会话投递消息与中断当前轮。读不了的宿主连入口角标都不该给。
 */
export const SUBAGENT_TREE_CAPABILITY = 'subagent-tree';
export const SUBAGENT_CONTROL_CAPABILITY = 'subagent-control';
const SUBAGENT_CAPABILITIES = [SUBAGENT_TREE_CAPABILITY, SUBAGENT_CONTROL_CAPABILITY] as const;
const UP_TO_MINOR_26 = [...UP_TO_MINOR_25, ...SUBAGENT_CAPABILITIES] as const;
/**
 * minor 27：任务清单快照（只读）。
 *
 * 没有这一位时客户端不渲染任务条，也不解析 `todos` 字段；有这一位说明宿主
 * 能在 `detail` 里带最新快照、并在事件流里追加整表覆盖的 `todo/write`。
 */
export const SESSION_TODOS_CAPABILITY = 'session-todos';
const UP_TO_MINOR_27 = [...UP_TO_MINOR_26, SESSION_TODOS_CAPABILITY] as const;
/**
 * minor 28：团队协作的读与写。
 *
 * 一位覆盖两个 RPC（`teamTasks` 读、`setTeamMode` 写）：同一次发布里两者不可拆，
 * 拆成两位只会让手机为同一个宿主版本多协商一档。宿主没有 Team 服务时
 * （profile 未加载插件、ZCode）这一位不下发，手机端整项入口不出现。
 */
const TEAM_CAPABILITIES = [TEAM_CAPABILITY] as const;
const UP_TO_MINOR_28 = [...UP_TO_MINOR_27, ...TEAM_CAPABILITIES] as const;
/** minor 29 is advertised only when runtime service availability permits it. */
const UP_TO_MINOR_29 = [...UP_TO_MINOR_28, 'session-timeline-v1'] as const;

/**
 * minor 30：`sync` 流心跳。
 *
 * 手机在 `sync` 请求里带 `heartbeat: true`（能力位是硬前提），宿主在会话空闲时
 * 周期下发 `session.heartbeat`。没有这一位时手机维持旧行为：靠 45 秒流空闲看门狗
 * 与「宿主在跑但没帧」的停滞启发式自愈。
 */
const SYNC_HEARTBEAT_CAPABILITIES = ['session-sync-heartbeat'] as const;
/** 手机按它决定 sync 请求带不带心跳、停滞判定要不要看心跳。 */
export const SYNC_HEARTBEAT_CAPABILITY = 'session-sync-heartbeat';
const UP_TO_MINOR_30 = [...UP_TO_MINOR_29, ...SYNC_HEARTBEAT_CAPABILITIES] as const;
/**
 * minor 31：交付物元数据与文本预览。
 *
 * `deliverable-meta`：`deliverables/presented` 的文件项可带 `size` / `mime`；
 * 手机据此显示体积和类型，没有这一位的宿主只给路径。
 *
 * `workspace-text-files`：设备侧文件路由接受 `kind=text`，返回有界 UTF-8 文本
 * （超限按行截断并带 `x-file-truncated`）。图片预览沿用 `workspace-images`，
 * 两者互不替代：能读图片不代表能读文本。
 */
const DELIVERABLE_CAPABILITIES = ['deliverable-meta', 'workspace-text-files'] as const;
/** 手机按它判断交付卡能不能显示体积与类型。 */
export const DELIVERABLE_META_CAPABILITY = 'deliverable-meta';
/** 手机按它判断查看器能不能取文本/HTML 内容。 */
export const WORKSPACE_TEXT_FILES_CAPABILITY = 'workspace-text-files';
const UP_TO_MINOR_31 = [...UP_TO_MINOR_30, ...DELIVERABLE_CAPABILITIES] as const;
/**
 * minor 32：hello 下发宿主身份 `host:{id,name,platform}`。
 *
 * 手机据此识别「这是哪台电脑」：`id` 是安装级稳定标识（桌面库 `metadata.desktop_id`），
 * `name` 是人类可读的电脑名（OS 主机名 / 配置覆盖 / 面板改名）。
 *
 * 单独一位而不是塞进既有能力：老宿主不会发这个块，手机必须能分辨「宿主没这能力」
 * 与「宿主报了空名字」——前者回落到入口地址，后者只是个暂时没有名字的电脑。
 */
const HOST_IDENTITY_CAPABILITIES = ['host-identity'] as const;
/** 手机按它判断 hello 里有没有 `host` 块。 */
export const HOST_IDENTITY_CAPABILITY = 'host-identity';
const UP_TO_MINOR_32 = [...UP_TO_MINOR_31, ...HOST_IDENTITY_CAPABILITIES] as const;
/**
 * minor 33：目录流支持客户端到宿主的 `streamHeartbeat` 心跳。
 *
 * 目录流是 HTTP 单向 NDJSON，宿主不能从响应里读到客户端还活着；手机按这一位
 * 在目录请求里带 `stream_id`，并定期上报心跳。宿主超过超时时间没收到就回收
 * 流和准入名额。老客户端没有这一位时继续沿用 idle/lifetime 兜底。
 */
export const STREAM_HEARTBEAT_CAPABILITY = 'stream-heartbeat';
const UP_TO_MINOR_33 = [...UP_TO_MINOR_32, STREAM_HEARTBEAT_CAPABILITY] as const;
/**
 * minor 34：目录分页的条数上限可协商。
 *
 * 手机在 hello 里读到 `directory_page_size`，就可以用它作为 `sessions` 与
 * `workspaces` 的 `page_size`：真机现场一轮目录要翻四页，每页都是一次往返。
 * 老宿主不宣告这一位，手机继续用 100——超过 100 会被老宿主按 INVALID_REQUEST
 * 拒绝，所以上限必须协商，不能由手机单方面决定。
 *
 * 条数上限之外，宿主切页时另有字节预算：手机单次响应只收 256 KiB 出头，标题
 * 长的时候 500 条会超限。到哪个上限先算哪个，客户端照常跟着 `next_page_token`。
 */
const DIRECTORY_PAGE_SIZE_CAPABILITIES = ['directory-page-size'] as const;
/** 手机按它判断 hello 里有没有 `directory_page_size`。 */
export const DIRECTORY_PAGE_SIZE_CAPABILITY = 'directory-page-size';
/** 协商后的 `page_size` 上限；没有这一位的客户端沿用 100。 */
export const DIRECTORY_PAGE_MAX_SIZE = 500;
const UP_TO_MINOR_34 = [...UP_TO_MINOR_33, ...DIRECTORY_PAGE_SIZE_CAPABILITIES] as const;
/**
 * minor 35：会话目标（读写）。
 *
 * 一位覆盖 `detail.goal` 与 `setGoal`：宿主没挂载 `ctx.goals` 时整项不出现，
 * 手机端不显示胶囊、不解析目标字段，也不发未知 RPC。
 */
const SESSION_GOAL_CAPABILITIES = ['session-goal'] as const;
/** 手机按它判断“当前会话能不能显示/控制目标”。 */
export const SESSION_GOAL_CAPABILITY = 'session-goal';
const UP_TO_MINOR_35 = [...UP_TO_MINOR_34, ...SESSION_GOAL_CAPABILITIES] as const;
/**
 * minor 36：供应商管理。
 *
 * 两位一起宣告但各自独立：provider-catalog 只保证能列出目录；usage-overview 还要求
 * 宿主能按供应商折叠会话用量。没有后者的宿主仍能显示清单，只是不画概览卡。
 * 额度（余额）不在这一版：没有真实来源之前不宣告，手机也不发额度请求。
 */
const PROVIDER_CAPABILITIES = [PROVIDER_CATALOG_CAPABILITY, USAGE_OVERVIEW_CAPABILITY] as const;
const UP_TO_MINOR_36 = [...UP_TO_MINOR_35, ...PROVIDER_CAPABILITIES] as const;
export const RUNTIME_CAPABILITIES = ['prompt-delivery-status', 'approval-policy-state', 'host-runtime-status'] as const;
export const capabilities = [...UP_TO_MINOR_36, ...RUNTIME_CAPABILITIES] as const;
/** 本次构建能说的最高 wire minor；0 到 WIRE_MINOR 之间的每一档都仍然可服务。 */
export const WIRE_MINOR = 37;
/** 协商共同支持的 major 1 范围；无交集时抛出 UNSUPPORTED_PROTOCOL。 */
export function negotiate(supported: readonly { major: number; minor: number }[]): { major: number; minor: number } {
    const candidates = supported
        .filter(
            /** 只接受 major 1 范围内的整数 minor 声明。 */
            v => v.major === 1 && Number.isInteger(v.minor) && v.minor >= 0
        )
        .map(
            /** 以各声明的最高 minor 计算协议范围交集。 */
            v => v.minor
        );
    if (candidates.length === 0) {
        return fail('UNSUPPORTED_PROTOCOL');
    }
    // Intersection of both supported ranges: [0..WIRE_MINOR] ∩ [0..client max].
    return { major: 1, minor: Math.min(WIRE_MINOR, Math.max(...candidates)) };
}
/** 按协商出的 minor 返回可用能力：老客户端不会看到只有更高 minor 才有的那几项。 */
export function capabilitiesFor(minor: number): readonly string[] {
    if (minor >= 37) {
        return capabilities;
    }
    if (minor >= 36) {
        return UP_TO_MINOR_36;
    }
    if (minor >= 35) {
        return UP_TO_MINOR_35;
    }
    if (minor >= 34) {
        return UP_TO_MINOR_34;
    }
    if (minor >= 33) {
        return UP_TO_MINOR_33;
    }
    if (minor >= 32) {
        return UP_TO_MINOR_32;
    }
    if (minor >= 31) {
        return UP_TO_MINOR_31;
    }
    if (minor >= 30) {
        return UP_TO_MINOR_30;
    }
    if (minor >= 29) {
        return UP_TO_MINOR_29;
    }
    if (minor >= 28) {
        return UP_TO_MINOR_28;
    }
    if (minor >= 27) {
        return UP_TO_MINOR_27;
    }
    if (minor >= 26) {
        return UP_TO_MINOR_26;
    }
    if (minor >= 25) {
        return UP_TO_MINOR_25;
    }
    if (minor >= 22) {
        return UP_TO_MINOR_22;
    }
    if (minor >= 21) {
        return UP_TO_MINOR_21;
    }
    if (minor >= 20) {
        return UP_TO_MINOR_20;
    }
    if (minor >= 19) {
        return UP_TO_MINOR_19;
    }
    if (minor >= 18) {
        return UP_TO_MINOR_18;
    }
    if (minor >= 17) {
        return UP_TO_MINOR_17;
    }
    if (minor >= 16) {
        return UP_TO_MINOR_16;
    }
    if (minor >= 15) {
        return UP_TO_MINOR_15;
    }
    if (minor >= 14) {
        return UP_TO_MINOR_14;
    }
    if (minor >= 13) {
        return UP_TO_MINOR_13;
    }
    if (minor >= 12) {
        return UP_TO_MINOR_12;
    }
    if (minor >= 11) {
        return UP_TO_MINOR_11;
    }
    if (minor >= 10) {
        return UP_TO_MINOR_10;
    }
    if (minor >= 9) {
        return UP_TO_MINOR_9;
    }
    if (minor >= 8) {
        return UP_TO_MINOR_8;
    }
    if (minor >= 7) {
        return UP_TO_MINOR_7;
    }
    if (minor >= 6) {
        return UP_TO_MINOR_6;
    }
    if (minor >= 5) {
        return UP_TO_MINOR_5;
    }
    if (minor >= 3) {
        return [...LEGACY_CAPABILITIES, ...SYNC_CAPABILITIES, ...APPROVAL_COUNT_CAPABILITIES, LOG_CAPABILITY];
    }
    if (minor >= 2) {
        return [...LEGACY_CAPABILITIES, ...SYNC_CAPABILITIES, LOG_CAPABILITY];
    }
    if (minor >= 1) {
        return [...LEGACY_CAPABILITIES, ...SYNC_CAPABILITIES];
    }
    return LEGACY_CAPABILITIES;
}
