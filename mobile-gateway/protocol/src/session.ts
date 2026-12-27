import type { TurnOutcome } from './directory.ts';

export type SessionAddress =
    | { kind: 'session'; session_id: string }
    | { kind: 'subagent'; parent_session_id: string; session_id: string; mode: 'one-shot' | 'continuable' | 'unknown' };
export interface SessionSummary {
    session_id: string;
    workspace_id: string;
    title: string;
    updated_at: number;
    address: SessionAddress;
    run_state: 'idle' | 'running' | 'waiting_approval' | 'unknown';

    /** wire minor 3：该会话当前待决审批数；minor<3 的宿主不返回，客户端按 0 处理。 */
    pending_approvals?: number;

    /**
     * wire minor 10：**空白会话**——宿主里"新建会话"这个状态本身。
     *
     * 它还没有任何对话内容：桌面端只把当前工作区的那一条当作「新建会话」占位显示，
     * 其余一律隐藏、不参与搜索，也不落盘（真正空的会话没有持久产物）。
     * 手机端照此隐藏，并在新建会话时按工作区复用它（`create.session_id`）。
     */
    blank?: boolean;

    /**
     * wire minor 18（能力位 `session-turn-outcome`）：最近一轮怎么结束的。
     *
     * 目录推送的行里也有同一份（见 `directory.ts`）；这里再放一份是为了**轮询通道**：
     * 中继/代理会把长连接掐断，流式不可用时，手机靠 `sessions` 列表也能推导出
     * "这一轮结束了"，提醒才不会随之失效。
     */
    last_turn?: TurnOutcome;
}
export interface ModelSelection {
    provider: string;
    model: string;
    reasoning_effort?: string;
}
export type ApprovalPolicy = 'ask' | 'never';
export interface PermissionOption {
    value: string;
    name: string;
    description?: string;
}
export interface PermissionCatalog {
    options: PermissionOption[];
}
export interface ApprovalPolicyState {
    effective: ApprovalPolicy;
    source: 'default' | 'explicit' | 'no_grant' | 'owner_disabled';
    can_change: boolean;
}
export interface SessionSettings {
    approval_policy_state?: ApprovalPolicyState;
    model: ModelSelection | null;
    approval_policy: ApprovalPolicy;
    permission_preset?: string | null;
    sandbox_mode?: string | null;
}
export interface ModelCatalog {
    default: ModelSelection;
    groups: {
        id: string;
        name: string;
        models: {
            id: string;
            name: string;
            description?: string;
            reasoning?: { efforts: { id: string; name: string }[]; default_effort?: string };
        }[];
    }[];
    unavailable_providers: { id: string; name: string }[];
}

/**
 * 图片附件引用：只带元数据，字节由桌面按需提供。
 *
 * 持久会话事件里永远不含附件字节或本地路径（DSH 的附件契约如此），
 * minor 21 的 `session-attachment-images` 允许通过
 * `/dsh-remote/attachments/v2/<hex>?session_id=<id>&event_seq=<seq>&mime=<type>&bytes=<n>&w=<n>&h=<n>` 取图。
 * `session_id` 与 `event_seq` 来自持久事件信封，不属于本引用的 wire 字段。
 */
export interface ImageAttachmentRef {
    /** 内容寻址标识：`sha256:<64 位小写十六进制>`。 */
    attachment_id: string;
    /** 规范化后的媒体类型，如 `image/png`。 */
    media_type: string;
    /** 规范化后的字节数。 */
    bytes: number;
    width: number;
    height: number;
    /** 可选的显示名；宿主可能不给。 */
    name?: string;
}

/**
 * 事件 payload 里的图片块。
 *
 * `attachment` 缺失表示宿主只给了尺寸（旧宿主 minor<4）：客户端只能显示占位。
 */
export interface ImageContentBlock {
    type: 'image';
    width?: number;
    height?: number;
    attachment?: ImageAttachmentRef;
}

/**
 * 计划模式状态（wire minor 5）。
 *
 * 会话级的日志化协作状态：`active` 是已提交状态；`pending` 为 true 表示用户
 * 刚选的目标状态要等下一个 pre-step 才生效，此时 `active` 仍是旧值。
 */
export interface PlanModeState {
    active: boolean;
    pending?: boolean;
}

/**
 * 计划审阅卡（wire minor 5）。
 *
 * 只带定位信息与摘要：计划正文在同 `call_id` 的工具调用投影里（`plan_text`），
 * 这样 2 秒轮询不必每次搬运几十 KB 的 Markdown。
 */
export interface PlanReviewCard {
    /** 本次审阅的身份；决策时必须原样带回。 */
    question_id: string;
    /** 卡片版本：同一问题的重复轮询不会变，决策时用于拒绝过期卡。 */
    version: string;
    session_id: string;
    /** 对应的 `exit_plan_mode` 工具调用 id，用来匹配计划正文。 */
    call_id: string;
    kind: 'plan-review';
    /** 计划首个标题；仅用于卡片摘要。 */
    plan_title?: string;
    /** 计划正文字符数（截断前）。 */
    plan_chars: number;
    /** 计划正文是否可读（false 时只能要求修改，不能批准）。 */
    plan_available: boolean;
    asked_at: number;
}

/** 审阅决策：`approve` 退出计划模式；`revise` 取消这次审阅，模式不变。 */
export type PlanReviewDecision = 'approve' | 'revise';

/** 一道问题里的一个可选答案（wire minor 13）。 */
export interface UserQuestionOption {
    /** 展示用的标签，也是回传的答案值。 */
    label: string;
    /** 附加说明；宿主可能给，界面按可用宽度排在标签后或下一行。 */
    description?: string;
}

/** 一道待回答的问题（wire minor 13）。 */
export interface UserQuestionItem {
    /** 提问方给的稳定 id，回答时原样带回。 */
    id: string;
    question: string;
    /** 可选的问题组标题（宿主 `header`）。 */
    header?: string;
    /** 可选的补充说明，与选项标签分开。 */
    detail?: string;
    /** 是否允许多选；缺省为单选。 */
    multiSelect?: boolean;
    /** 可选答案；没有则只能自填。 */
    options?: UserQuestionOption[];
}

/**
 * 宿主 `ask_user_question` 的一次提问批次（wire minor 13）。
 *
 * 为什么不并进 `PlanReviewCard`：那一组字段（`plan_chars` / `plan_available`）
 * 只对计划审阅有意义，而且老客户端对它是**严格解析**——混进另一种 `kind` 会让
 * 旧包的整张审阅卡解析失败。两者并列，各走各的 RPC。
 */
export interface UserQuestionCard {
    kind: 'user-question';
    /** 本次提问的身份；回答时必须原样带回。 */
    question_id: string;
    /** 卡片版本：重复轮询不变，回答时用于拒绝过期卡。 */
    version: string;
    session_id: string;
    /**
     * 对应的 `ask_user_question` 工具调用 id。
     *
     * 默认的阻塞式 schema 下宿主拿不到（`userQuestions` 投影只记录 timed 调用），
     * 所以它可缺省；界面不得据此推断"还有多久超时"。
     */
    call_id?: string;
    /** 问题组标题；界面放在卡片顶部。 */
    header?: string;
    questions: UserQuestionItem[];
    /** 任一字段因长度上限被截断：界面据此提示可能看不全。 */
    truncated?: boolean;
    asked_at: number;
}

/**
 * 一条回答（wire minor 13）。
 *
 * 编码规则来自宿主 `dsh-user-questions`，逐条都不能变：
 * - `selected` 为空且没有 `custom` ⇒ **跳过这一题**；
 * - 单选的 `custom` 覆盖选项，`selected` 为空；
 * - 多选的 `custom` 补充 `selected` 里的标签。
 */
export interface UserQuestionAnswerItem {
    id: string;
    selected: string[];
    custom?: string;
}

/**
 * 队列里的一条待发消息（wire minor 8）。
 * 消息已经进了宿主收件箱、但还没被当前轮取走。`placement` 说明它将以哪种方式
 * 生效：`queued` 等下一轮、`steering` 在本轮插入、`context` 只作上下文。手机端
 * 的胶囊（立即发送 / 删除）就以 `item_id` 为锚点。
 */
export interface QueuedPrompt {
    /** 队列项身份；`queueUpdate` 必须原样带回。 */
    item_id: string;
    placement: 'queued' | 'steering' | 'context';
    /** 纯文本预览；超长由宿主截断，手机端只负责显示。 */
    text: string;
}

/**
 * 宿主当前部署的图片上限（wire minor 9，随 hello 下发）。
 *
 * 手机端用它做**上传前**的本地校验：不合规的图当场拒掉，不浪费一次上传，
 * 也不会先传 6MB 再被宿主 413。
 */
export interface AttachmentLimits {
    /** 单张图片的编码字节上限。 */
    max_image_bytes: number;
    /** 一条消息最多几张图。 */
    max_images: number;
    /** 一条消息所有图片的字节总和上限。 */
    max_message_image_bytes: number;
    /** 单张图片的像素总量上限（宽 × 高）。 */
    max_pixels: number;
    /** 单边长度上限。 */
    max_dimension: number;
    /** 接受的媒体类型白名单。 */
    media_types: string[];
}

/**
 * 上传成功后宿主返回的回执（wire minor 9）。
 *
 * `receipt_id` 是会话作用域的一次性凭据，只能用于该会话的下一条 prompt；
 * `image` 是宿主归一化后的持久引用，尺寸/字节以宿主为准（可能比上传时小）。
 */
export interface AttachmentUploadReceipt {
    receipt_id: string;
    image: {
        attachment_id: string;
        media_type: string;
        bytes: number;
        width: number;
        height: number;
        name?: string;
    };
}
