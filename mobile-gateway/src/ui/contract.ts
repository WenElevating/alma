/**
 * Browser-safe contract shared by the dsh-remote Host face and its client UI.
 *
 * This module carries the three things both sides must agree on and nothing
 * else: the owner RPC surface, the wire-shaped DTOs, and the permission preset
 * table. It must stay importable from a browser bundle, so it may not reach for
 * Node built-ins, Host services, storage, or the transport layer. Policy
 * (resolving presets to scopes, workspace scope, approval rules) lives on the
 * Host; the UI only transports ids.
 *
 * @module dsh-remote/ui-contract
 */

import type { HostIdentity, Scope, WorkspaceScope } from '../../protocol/src/device.ts';
export type { HostIdentity, WorkspaceScope };
import { isLogEntry, type LogEntry, type LogLevel } from '../../protocol/src/log.ts';

/** 日志记录形状由 `mobile-protocol/log` 独占定义，面板只转述。 */
export type { LogEntry, LogLevel };
export { isLogEntry };

/** Remote namespace of the Host service; also the wire namespace of every method below. */
export const OWNER_NAMESPACE = 'mobile.v1' as const;

/**
 * Owner-only methods the pairing UI consumes. The names are the wire truth: the
 * client contribution and the Host `@Remote` decorators must stay in sync (the
 * contract test in `test/ui-contract.test.ts` enforces it).
 */
export const OWNER_METHODS = [
    'openPairing',
    'pendingPairings',
    'approvePairing',
    'rejectPairing',
    'devices',
    'updateDeviceGrants',
    'revokeDevice',
    'ownerWorkspaces',
    'diagnostics',
    'ownerLogs',
    'updateSource',
    'stageUpdate',
    'ownerTunnel',
    'ownerSetTunnel',
    'ownerProbeTunnel',
] as const;

/** One owner method name. */
export type OwnerMethod = (typeof OWNER_METHODS)[number];

/**
 * Permission presets the UI offers. Order is presentation order. `scopes` is
 * resolved on the Host — a client never sends raw scopes, so adding a preset is
 * a one-file change here plus the Host resolver's acceptance of the new id.
 */
export const PERMISSION_PRESETS = [
    {
        id: 'full',
        scopes: ['read.session', 'control.session', 'respond.approval'] as readonly Scope[],
    },
    {
        id: 'chat',
        scopes: ['read.session', 'control.session'] as readonly Scope[],
    },
    {
        id: 'read',
        scopes: ['read.session'] as readonly Scope[],
    },
] as const satisfies readonly { id: string; scopes: readonly Scope[] }[];

/** One preset id the UI may send. */
export type PermissionPresetId = (typeof PERMISSION_PRESETS)[number]['id'];

/** All preset ids in presentation order. */
export const PERMISSION_PRESET_IDS: readonly PermissionPresetId[] = PERMISSION_PRESETS.map(preset => preset.id);

/**
 * Resolve a preset id to its scopes.
 * @param id - value that may come from a stored choice or an untrusted caller.
 * @returns the preset's scopes, or `null` when the id is unknown.
 */
export function scopesForPreset(id: unknown): Scope[] | null {
    if (typeof id !== 'string') return null;
    const preset = PERMISSION_PRESETS.find(item => item.id === id);
    return preset === undefined ? null : [...preset.scopes];
}

/** Narrowing helper for untrusted preset ids at the wire boundary. */
export function isPermissionPresetId(value: unknown): value is PermissionPresetId {
    return typeof value === 'string' && PERMISSION_PRESETS.some(preset => preset.id === value);
}

/**
 * Reverse lookup: the preset whose scope set equals one device grant.
 * @param scopes - scopes as the Host reports them for that device.
 * @returns the matching preset id, or null when no preset describes the grant.
 */
export function presetForScopes(scopes: readonly string[]): PermissionPresetId | null {
    const wanted = [...scopes].sort().join('|');
    for (const preset of PERMISSION_PRESETS) {
        if ([...preset.scopes].sort().join('|') === wanted) return preset.id;
    }
    return null;
}

/** QR payload carried inside the `dsh-pair://v1` URI; never contains bearer credentials. */
export interface PairingQr {
    version: 1;
    endpoint?: string;
    /**
     * 公网（中继）候选地址，只能 https。
     *
     * 与 {@link endpoint} 并列而非替代：手机拿到两条后自己探测，局域网优先。
     * 老客户端不认识这个键，会忽略它——所以新宿主仍能配老手机（只是只用局域网）。
     */
    relay?: string;
    pairing_id: string;
    challenge: string;
    expires_at: number;
    tls_fp?: string;
}

/** One open pairing window as the Host describes it to the desktop UI. */
export interface PairingDescriptor {
    pairing_id: string;
    expires_at: number;
    /**
     * 这个窗口的总时长，用于面板把倒计时画成比例。
     *
     * 宿主 `pairingTtlMs` 可配（1s–600s），面板不能拿 2 分钟当常量——自定义 TTL 下
     * 进度条会一路画错。老宿主没有该字段，读取方回退到 120000。
     */
    ttl_ms?: number;
    manual_code: string;
    confirm_code: string;
    qr: PairingQr;
    challenge: string;
}

/** One pairing request waiting for the owner's decision. */
export interface PendingPairing {
    request_id: string;
    name: string;
    fingerprint: string;
    expires_at: number;
}

/** One paired device as the Host reports it. */
export interface PairedDevice {
    device_id: string;
    name: string;
    scopes: Scope[];
    workspace_ids: string[];
    /**
     * 工作区授权范围：`all` 表示主人登记的全部工作区（含以后新建的，读取时现算），
     * `selected` 表示 `workspace_ids` 这份快照。旧宿主没有该字段，按 `selected` 显示。
     */
    workspace_scope?: WorkspaceScope;
    created_at: number;
    revoked_at: number | null;
    revision: number;
    /** 没有安装级 device_key 的旧客户端：每次配对都会新建一行。 */
    legacy?: boolean;
    /** 最近一次成功鉴权的时刻（Host 侧 60s 节流）；从未使用过为 null。 */
    last_seen_at?: number | null;
    /** 客户端上报的平台摘要。 */
    platform?: string | null;
}

/** One workspace the owner may grant; only `workspace_id` is used by the UI. */
export interface OwnerWorkspace {
    workspace_id: string;
}

/**
 * `ownerLogs` 的过滤条件，与宿主 `logTail` 的入参同形。
 * `level` 是最低级别（含），`max` 省略时宿主给最近 200 条。
 */
export interface OwnerLogsInput {
    level?: LogLevel;
    trace_id?: string;
    session_id?: string;
    max?: number;
}

/** Host self-description used for the panel footer. */
/**
 * 手机可达入口的状态。`listening` 时 `addresses` 是可用地址（`http://<lan>:<port>`）；
 * `starting` 表示插件正在等宿主监听出端口；`disabled` 是用户关掉了入口；
 * `failed` 带原因（端口占用等），此时只能走回环 + 手动地址。
 */
export interface LanReport {
    state: 'starting' | 'listening' | 'disabled' | 'failed';
    port?: number;
    addresses?: string[];
    /** 宿主自己的监听端口，用于「仅本机」时的 adb reverse 提示。 */
    loopback_port?: number;
    reason?: string;
    /** 可信入口（TLS）现状；默认关闭时 `state: 'disabled'`。 */
    tls?: LanTlsReport;
}

/**
 * 手机入口的 TLS 状态。`fingerprint` 是 CA 证书 DER 的 SHA-256（base64url），
 * 与二维码里的 `tls_fp` 同值：手机先比对它，再把 CA 加进信任根。
 */
export interface LanTlsReport {
    state: 'starting' | 'listening' | 'disabled' | 'failed';
    port?: number;
    addresses?: string[];
    fingerprint?: string;
    reason?: string;
}

export interface Diagnostics {
    plugin: string;
    version: string;
    protocol: { major: number; minor: number };
    devices: number;
    /**
     * 宿主身份（`host.id` / `host.name`）；老宿主没有该字段。
     *
     * 手机从 hello 拿同一份事实；面板用它显示「这台电脑叫什么」，两者不各自计算。
     */
    host?: HostIdentity;
    /**
     * Entry addresses a phone on the same network can use (`http://192.168.1.12:51345`).
     * Empty when the desktop only listens on loopback — the phone then has to be
     * told an address by hand, and the pairing window carries no `endpoint`.
     */
    addresses?: string[];
    /** 插件自建的局域网入口（只转发 `/dsh-remote/`）。 */
    lan?: LanReport;
    /**
     * 诊断日志的落盘状态（wire minor 2 起提供）。
     * 老客户端没有这个字段，因此它是可选的；读取方必须容忍缺席。
     */
    logs?: { dir: string | null; enabled: boolean; entries: number; dropped: number };
}

/** Structural guard for the diagnostics envelope. */
export function isDiagnostics(value: unknown): value is Diagnostics {
    if (!isRecord(value)) return false;
    const protocol = value.protocol as { major?: unknown; minor?: unknown } | null;
    const addresses = value.addresses;
    const addressesOk = addresses === undefined || (Array.isArray(addresses) && addresses.every(entry => isString(entry)));
    const lan = value.lan as { state?: unknown; addresses?: unknown } | undefined;
    const lanOk =
        lan === undefined ||
        (isRecord(lan) &&
            isString(lan.state) &&
            (lan.addresses === undefined || (Array.isArray(lan.addresses) && lan.addresses.every(entry => isString(entry)))));
    // 新增字段保持向后兼容：缺席即通过，出现则必须形状正确。
    const logs = value.logs as { dir?: unknown; enabled?: unknown; entries?: unknown; dropped?: unknown } | undefined;
    const logsOk =
        logs === undefined ||
        (isRecord(logs) && (logs.dir === null || isString(logs.dir)) && typeof logs.enabled === 'boolean' && isNumber(logs.entries) && isNumber(logs.dropped));
    // host 是后加的可选块：缺席即通过，出现则三个字段都必须是字符串。
    const host = value.host as { id?: unknown; name?: unknown; platform?: unknown } | undefined;
    const hostOk = host === undefined || (isRecord(host) && isString(host.id) && isString(host.name) && isString(host.platform));
    return (
        isString(value.plugin) &&
        isString(value.version) &&
        isNumber(value.devices) &&
        protocol !== null &&
        isNumber(protocol?.major) &&
        isNumber(protocol?.minor) &&
        addressesOk &&
        lanOk &&
        logsOk &&
        hostOk
    );
}
/** Response envelope used by list-shaped owner methods. */
export interface Items<T> {
    items: T[];
}

/** 已暂存的更新版本；面板展示版本号、大小与摘要。 */
export interface StagedReleaseRow {
    version_code: number;
    version_name: string;
    size: number;
    sha256: string;
    staged_at: string | null;
    notes: string;
    abi: string;
    min_supported_version_code: number;
}

/**
 * 更新分发现状。`enabled=false` 时手机取不到包（路由关闭），面板仍可暂存，
 * 但要在卡片上说明「分发已关闭」。
 */
export interface UpdateSourceState {
    enabled: boolean;
    /** 分发根目录；URL 的 channel 段对应它的子目录。 */
    dir: string;
    channel: string;
    /** 当前频道已暂存的版本；没有清单时为 null。 */
    latest: StagedReleaseRow | null;
}

/** `stageUpdate` 的入参：版本事实由 owner 提供（宿主不解析 APK 元信息）。 */
export interface StageUpdateInput {
    /** 本机 APK 路径（绝对路径或相对当前工作目录）。 */
    apk_path: string;
    version_code: number;
    version_name: string;
    notes?: string;
    channel?: string;
    /** 允许同版本重发；不允许降级。 */
    force?: boolean;
    min_supported_version_code?: number;
}

/** `stageUpdate` 的结果。 */
export interface StageUpdateResult {
    staged: true;
    path: string;
    size: number;
    sha256: string;
    version_code: number;
}

/** 结构守卫：面板在传输边界校验一次，Host 漂移会显式失败而不是渲染 undefined。 */
export function isUpdateSourceState(value: unknown): value is UpdateSourceState {
    if (!isRecord(value)) return false;
    if (typeof value.enabled !== 'boolean' || typeof value.dir !== 'string' || typeof value.channel !== 'string') return false;
    const latest = value.latest;
    if (latest === null) return true;
    if (!isRecord(latest)) return false;
    return (
        isNumber(latest.version_code) &&
        isString(latest.version_name) &&
        isNumber(latest.size) &&
        isString(latest.sha256) &&
        (latest.staged_at === null || isString(latest.staged_at)) &&
        isString(latest.notes)
    );
}

/** 结构守卫：暂存结果。 */
export function isStageUpdateResult(value: unknown): value is StageUpdateResult {
    if (!isRecord(value)) return false;
    return value.staged === true && isString(value.path) && isNumber(value.size) && isString(value.sha256) && isNumber(value.version_code);
}

/** 结构守卫：一次中继探测结果。 */
export function isTunnelProbe(value: unknown): value is TunnelProbe {
    if (!isRecord(value)) return false;
    if (value.state !== 'ok' && value.state !== 'unavailable' && value.state !== 'incomplete') return false;
    if (!isString(value.detail) || !isNumber(value.checked_at)) return false;
    return value.latency_ms === undefined || isNumber(value.latency_ms);
}

/** 结构守卫：中继配置与派生值。 */
export function isTunnelState(value: unknown): value is TunnelState {
    if (!isRecord(value)) return false;
    if (typeof value.enabled !== 'boolean') return false;
    if (!isString(value.host) || !isNumber(value.frpsPort) || !isNumber(value.remotePort)) return false;
    if (!isString(value.relay) || !isString(value.configPath) || !isString(value.toml)) return false;
    if (!isNumber(value.localPort) || typeof value.hasToken !== 'boolean') return false;
    if (!isString(value.proxyURL) || typeof value.hasProxyAuth !== 'boolean') return false;
    if (value.probe !== null && !isTunnelProbe(value.probe)) return false;
    return value.error === undefined || isString(value.error);
}

/** 结构守卫：保存中继配置的结果。 */
export function isTunnelSaveResult(value: unknown): value is { ok: boolean; error?: string; tunnel: TunnelState } {
    if (!isRecord(value) || typeof value.ok !== 'boolean') return false;
    if (value.error !== undefined && !isString(value.error)) return false;
    return isTunnelState(value.tunnel);
}

/**
 * Typed face of the owner RPC surface as the UI consumes it. `client/remote.ts`
 * implements this over the Typert Remote contribution; the store and its tests
 * depend on this interface only.
 */
export interface OwnerRemote {
    /** Open a fresh pairing window (new pairing id, manual code and confirm code). */
    openPairing(input?: { endpoint?: string }): Promise<PairingDescriptor>;
    /** Pairing requests currently waiting for the owner. */
    pendingPairings(): Promise<Items<PendingPairing>>;
    /** Approve one pending request with a preset; scopes and workspaces resolve on the Host. */
    approvePairing(input: { request_id: string; preset: PermissionPresetId; workspace_scope?: WorkspaceScope }): Promise<{ approved: boolean }>;
    /** Refuse one pending request; the window stops accepting that device. */
    rejectPairing(input: { request_id: string }): Promise<{ rejected: boolean }>;
    /** Paired devices, including revoked rows the Host retains for history. */
    devices(): Promise<Items<PairedDevice>>;
    /** Change one device's grant with a preset; scope defaults to "all current and future". */
    updateDeviceGrants(input: { device_id: string; preset: PermissionPresetId; workspace_scope?: WorkspaceScope }): Promise<{ updated: boolean }>;
    /** Revoke one device; its live peers close immediately. */
    revokeDevice(input: { device_id: string }): Promise<{ revoked: boolean }>;
    /** Workspaces available for grants; the UI reports counts only. */
    ownerWorkspaces(): Promise<Items<OwnerWorkspace>>;
    /** Host identity and protocol facts for the panel footer. */
    diagnostics(): Promise<Diagnostics>;
    /** 宿主环形缓冲里的最近日志；owner 全量，设备侧只能看到自己发起的那些条。 */
    ownerLogs(input?: OwnerLogsInput): Promise<Items<LogEntry>>;
    /** 更新分发：当前暂存版本与分发目录。 */
    updateSource(): Promise<UpdateSourceState>;
    /** 更新分发：把一个已构建的 APK 暂存进分发目录（不降级）。 */
    stageUpdate(input: StageUpdateInput): Promise<StageUpdateResult>;
    /** 公网中继（高级设置）：读配置与派生值；token 永不回传。 */
    ownerTunnel(): Promise<{ tunnel: TunnelState }>;
    /** 公网中继（高级设置）：保存配置；校验失败时 `ok=false` 并带原因。 */
    ownerSetTunnel(input: TunnelInput): Promise<{ ok: boolean; error?: string; tunnel: TunnelState }>;
    /** 公网中继（高级设置）：真的走一遍公网入口，报告通不通。 `force` 忽略 60s 缓存。 */
    ownerProbeTunnel(input: { force?: boolean }): Promise<{ probe: TunnelProbe }>;
}

/**
 * 一次中继探测的结果。
 *
 * `detail` 是人话（已经脱敏）：面板直接渲染它，不把 `ECONNREFUSED` 这类东西丢给用户。
 */
export interface TunnelProbe {
    /** `ok` 通；`unavailable` 不通（有原因）；`incomplete` 配置还不够探。 */
    state: 'ok' | 'unavailable' | 'incomplete';
    detail: string;
    /** 往返耗时；`incomplete` 时没有。 */
    latency_ms?: number;
    /** 探测时刻（epoch ms）；面板据此显示"多久之前"。 */
    checked_at: number;
}

/**
 * 公网中继的配置与派生值。**宿主 `TunnelStore.report()` 就是按这个形状返回的**
 * （同一个类型，不是"照着写一遍"），所以它必须保持扁平。
 *
 * 为什么强调扁平：这里曾经把它写成扁平的、却让宿主返回 `{config:{…}}`，于是
 * {@link isTunnelState} 永远判定失配，面板一直停在「读取中…」并显示 `UNKNOWN`。
 * 形状只有一份定义，才不会再次漂移。
 *
 * `relay` 是**候选地址**：手机扫到它是为了自己探测走哪条路，面板只负责报告
 * 「这条通不通」，不替手机做决定。
 */
export interface TunnelState {
    /** 是否启用中继。 */
    enabled: boolean;
    /** 服务器域名（frpc serverAddr = 手机访问的 host）。 */
    host: string;
    /** frps 的 bindPort。 */
    frpsPort: number;
    /** frps 分配给本桌面的公网端口。 */
    remotePort: number;
    /** 派生出的公网地址；未启用时为空串。 */
    relay: string;
    /** 本地 TLS 端口（frpc 的 localPort）：启用中继时入口就监听这里，可配置。 */
    localPort: number;
    /** frpc 出站代理（`transport.proxyURL`）；空串 = 直连。**不含账号密码**。 */
    proxyURL: string;
    /** 是否已经给代理配了账号密码（密码本身只在 frpc.toml 里，永不回传）。 */
    hasProxyAuth: boolean;
    /** 生成的 frpc 配置文件路径。 */
    configPath: string;
    /** 是否已设置 token（只回报布尔）。 */
    hasToken: boolean;
    /** 展示用 frpc.toml（token 已屏蔽）。 */
    toml: string;
    /** 最近一次探测；从未探测（或配置刚改过）为 null。 */
    probe: TunnelProbe | null;
    /** 配置损坏时的原因。 */
    error?: string;
}

/** 保存中继配置的输入。`token` 省略表示保持不变，空串表示清除。 */
export interface TunnelInput {
    enabled: boolean;
    host: string;
    frpsPort: number;
    remotePort: number;
    /**
     * frpc 转发到的本机端口（= TLS 入口监听端口）。
     *
     * 面板必须回传它：省略会被规范化成默认 51345，等于把用户改过的端口悄悄抹掉。
     */
    localPort: number;
    /**
     * frpc 出站代理（`transport.proxyURL`）。省略 = 保持不变，`''` = 清除。
     *
     * 可以带 `user:password@`；带凭据的那份只写进 frpc.toml，数据库与报告里只有
     * 去掉凭据的地址 + `hasProxyAuth`。
     */
    proxyURL?: string;
    token?: string;
}

/** Error codes the Host may surface to the UI, mapped to copy by the view layer. */
export type PairingFailureCode =
    | 'FORBIDDEN'
    | 'PAIRING_INVALID'
    | 'PAIRING_PENDING'
    | 'UNAUTHORIZED'
    | 'UNAVAILABLE'
    | 'INVALID_REQUEST'
    | 'INTERNAL_ERROR'
    | 'UNKNOWN'
    /**
     * 本地判定：桌面当前没有任何工作区，批准一定会在宿主被 `INVALID_REQUEST` 拒掉。
     * 单独成一个码，页面才能给出「先建一个工作区」这种可操作的提示。
     */
    | 'NO_WORKSPACE'
    /** 已撤销设备之外的新设备达到上限；需要先撤销一台旧设备再配对。 */
    | 'DEVICE_LIMIT';

/**
 * Normalize any transport error into a code the UI can render.
 * @param error - unknown rejection value from the Remote call.
 */
export function failureCodeOf(error: unknown): PairingFailureCode {
    const code = (error as { code?: unknown } | null)?.code;
    switch (code) {
        case 'FORBIDDEN':
        case 'PAIRING_INVALID':
        case 'PAIRING_PENDING':
        case 'UNAUTHORIZED':
        case 'UNAVAILABLE':
        case 'INVALID_REQUEST':
        case 'INTERNAL_ERROR':
        case 'NO_WORKSPACE':
        case 'DEVICE_LIMIT':
            return code;
        default:
            return 'UNKNOWN';
    }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const isString = (value: unknown): value is string => typeof value === 'string';
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * Structural guard for the descriptor envelope. The UI validates once at the
 * transport boundary so a Host/schema drift fails loudly instead of rendering
 * `undefined` codes.
 */
export function isPairingDescriptor(value: unknown): value is PairingDescriptor {
    if (!isRecord(value)) return false;
    const { pairing_id, expires_at, manual_code, confirm_code, challenge, qr, ttl_ms } = value;
    // ttl_ms 是后加的可选字段：缺席即通过，出现则必须是正数。
    const ttlOk = ttl_ms === undefined || (isNumber(ttl_ms) && ttl_ms > 0);
    return isString(pairing_id) && isNumber(expires_at) && isString(manual_code) && isString(confirm_code) && isString(challenge) && isRecord(qr) && ttlOk;
}

/** Structural guard for one pending request row. */
export function isPendingPairing(value: unknown): value is PendingPairing {
    if (!isRecord(value)) return false;
    return isString(value.request_id) && isString(value.name) && isString(value.fingerprint) && isNumber(value.expires_at);
}

/** Structural guard for one paired device row. */
export function isPairedDevice(value: unknown): value is PairedDevice {
    if (!isRecord(value)) return false;
    // `workspace_scope` 是可选的：旧宿主不返回该字段，面板按 `selected` 显示。
    const scope = value.workspace_scope;
    const scopeOk = scope === undefined || scope === 'all' || scope === 'selected';
    return (
        isString(value.device_id) &&
        isString(value.name) &&
        scopeOk &&
        Array.isArray(value.scopes) &&
        Array.isArray(value.workspace_ids) &&
        isNumber(value.created_at)
    );
}
