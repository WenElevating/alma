export const scopes = ['read.session', 'control.session', 'respond.approval'] as const;
export type Scope = (typeof scopes)[number];
/**
 * 设备可见工作区的授权范围。
 *
 * - `all`：主人登记的全部工作区，**含授权之后新建的**。读取时按宿主当前注册表现算，
 *   不物化成 id 列表，因此桌面新建工作区不需要重新授权。
 * - `selected`：`workspace_ids` 里固化的一份快照；之后新建的工作区对它不可见。
 *
 * 旧记录没有该字段时按 `selected` 解释（与历史行为一致），迁移会把来自面板/配对的
 * 设备显式写成 `all`。
 */
export type WorkspaceScope = 'all' | 'selected';
export interface Device {
    device_id: string;
    name: string;
    scopes: Scope[];
    workspace_ids: string[];
    /// 工作区授权语义；缺省按 `selected` 解释。`workspace_ids` 在 `all` 下只是最近一次
    /// 快照（展示/审计/降级回退用），不是授权边界。
    workspace_scope?: WorkspaceScope;
    created_at: number;
    revoked_at: number | null;
    revision: number;
    /// 安装级稳定标识：客户端首次启动生成并持久化，重配对时原样带回。
    /// 旧客户端（wire < 6）不带，此处为 null，设备按「每次配对一条」的 legacy 语义处理。
    device_key?: string | null;
    /// 最近一次成功鉴权的时刻；从未使用过为 null。用于展示与清理判断。
    last_seen_at?: number | null;
    /// 客户端上报的平台摘要（如 `android 34`），仅用于展示。
    platform?: string | null;
}
export interface AuthenticatedDeviceContext {
    device_id: string;
    revision: number;
    signal: AbortSignal;
}

/**
 * hello 下发的宿主身份（wire minor 32）。
 *
 * 只用于「这是哪台电脑」的展示与区分：`id` 做相等比较，`name` 是清洗后的展示文本；
 * 两者都不参与授权、路由或凭据判定。宿主拿不到名字时 `name` 为空串——客户端据此
 * 回落到入口地址，而不是把空串当名字显示。
 */
export interface HostIdentity {
    /// 安装级稳定标识：桌面库 `metadata.desktop_id`，跨重启不变。
    id: string;
    /// 人类可读的电脑名（OS 主机名 / 配置覆盖 / 面板改名），已清洗、≤64 码位。
    name: string;
    /// 宿主平台（Node 的 `process.platform`），仅用于展示。
    platform: string;
}

/// 配对二维码载荷（嵌入 dsh-pair://v1 URI），不含任何 bearer 凭据。
export interface PairingQr {
    version: 1;
    endpoint?: string;
    relay?: string;
    pairing_id: string;
    challenge: string;
    expires_at: number;
    tls_fp?: string;
}

/// owner openPairing 返回的配对描述：桌面卡片据此渲染二维码与人工码。
export interface PairingDescriptor {
    pairing_id: string;
    expires_at: number;
    /// 窗口总时长，供面板把倒计时画成比例（`pairingTtlMs` 可配，不能拿 2 分钟当常量）。
    ttl_ms?: number;
    manual_code: string;
    confirm_code: string;
    qr: PairingQr;
    /// 兼容字段：旧客户端直接使用的 challenge。
    challenge: string;
}

/// pair/request 的三种凭据载体：pairing_id、challenge、manual_code 至少其一；
/// 多个同时提供时必须属于同一窗口。
export interface PairRequestInput {
    pairing_id?: string;
    challenge?: string;
    manual_code?: string;
    name: string;
    fingerprint: string;
    /// 安装级稳定标识（wire 6+）。缺失即 legacy：宿主按每次配对新建设备。
    device_key?: string;
    /// 平台摘要，仅用于设备列表展示。
    platform?: string;
}

/// pair/request 成功返回：确认码供两端人工核对，不能单独发起配对。
export interface PairRequestResult {
    request_id: string;
    claim_secret: string;
    confirm_code: string;
}
