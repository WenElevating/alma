// 宿主无关的应用装配。
//
// bootstrap.ts（DSH）与 zcode-host.ts（ZCode sidecar）共用这里组装出的全部服务：
// 设备/凭据、命令收据、会话、事件、同步、审批、提问、压缩、文件路由、更新分发、
// 日志中枢、局域网入口、TLS 入口与公网中继。宿主差异只允许出现在两处——
// ① options 传入的网关与惰性服务；② 宿主层自己挂载的传输前端（RPC/WS 路由）。
// 新宿主接入时不得把服务装配抄第二份。
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
    RUNTIME_CAPABILITIES,
    DIRECTORY_STREAM_CAPABILITY,
    DIRECTORY_V2_CAPABILITY,
    fail,
    SESSION_ATTACHMENT_IMAGE_CAPABILITY,
    SESSION_GOAL_CAPABILITY,
    SUBAGENT_CONTROL_CAPABILITY,
    SUBAGENT_TREE_CAPABILITY,
    WIRE_MINOR,
} from '../../protocol/src/index.ts';
import { privateIpv4Addresses, startLanProxy, type LanProxy } from '../transport/lan-proxy.ts';
import { ephemeralLanTrust, loadOrCreateLanTrust, type LanTrust } from '../transport/lan-tls.ts';
import { TunnelStore } from '../connectivity/tunnel-store.ts';
import { deriveTunnel, type TunnelConfig } from '../connectivity/tunnel-config.ts';
import { probeTunnelRelay } from '../connectivity/tunnel-probe.ts';
import type { TunnelProbe } from '../ui/contract.ts';
import { presetForScopes } from '../ui/contract.ts';
import { RemoteDatabase } from '../storage/database.ts';
import { SqliteDeviceRepository } from '../storage/device-repository.ts';
import { SqliteCommandRepository } from '../storage/command-repository.ts';
import { SqliteSyncRepository } from '../storage/sync-repository.ts';
import { DeviceService } from '../devices/device-service.ts';
import { createHostIdentity, readOsHostname } from './host-identity.ts';
import { AccessService } from '../access/access-service.ts';
import { CommandDispatcher } from '../commands/command-dispatcher.ts';
import { SessionService } from '../sessions/session-service.ts';
import { WorkspaceChangesService } from '../changes/change-service.ts';
import { GitChangeReader } from '../changes/git-reader.ts';
import { EventService } from '../events/event-service.ts';
import { TimelineService } from '../timeline/timeline-service.ts';
import { SyncService } from '../events/sync-service.ts';
import { DirectoryStateCache } from '../directory/state.ts';
import { DirectoryStreamService } from '../directory/stream.ts';
import { SubagentService } from '../subagents/subagent-service.ts';
import type { SubagentGateway } from '../subagents/ports.ts';
import { ApprovalService } from '../approvals/approval-service.ts';
import { PlanService } from '../plan/plan-service.ts';
import { QuestionService } from '../questions/question-service.ts';
import { CompactionService } from '../compaction/compaction-service.ts';
import { PublicRoutes } from '../transport/public-routes.ts';
import { UPDATE_PREFIX, UpdateFeed } from '../updates/update-feed.ts';
import { ATTACHMENT_PREFIX, AttachmentRoute, type AttachmentImageReader } from '../attachments/attachment-route.ts';
import { attachmentReferences } from '../events/event-projector.ts';
import { FILE_PREFIX, WorkspaceFileRoute } from '../attachments/file-route.ts';
import type { FileRoot } from '../attachments/file-route.ts';
import { DeliveryCatalog } from '../deliverables/delivery-catalog.ts';
import { UPLOAD_PREFIX, UploadRoute, type ImageUploader, type UploadLimits } from '../attachments/upload-route.ts';
import { LogHub } from '../diagnostics/log-hub.ts';
import { TEAM_CAPABILITY } from '../../protocol/src/index.ts';
import type { AuthenticatedDeviceContext, CommandReceipt } from '../../protocol/src/index.ts';
import type { SessionGateway } from '../sessions/ports.ts';
import type { ApprovalGateway } from '../approvals/approval-service.ts';
import type { QuestionGateway } from '../questions/ports.ts';
import type { CompactionGateway } from '../compaction/ports.ts';
import { WorkspaceService } from '../workspaces/workspace-service.ts';
import type { WorkspaceAdminPort, WorkspaceBrowsePort } from '../workspaces/ports.ts';
import { LogReportService } from '../reporting/report-service.ts';
import { createReportStore } from '../integrations/fs/report-store.ts';
import { createHostLogSource } from '../integrations/fs/log-tail.ts';
import { transportAdmission } from '../transport/admission.ts';

export interface RemoteConfig {
    /** Explicit opt-in for isolated timeline validation; production reading stays on the legacy path. */
    timelineEnabled?: boolean;
    /**
     * 工作区授权是否实时生效（默认开）。
     *
     * 开启时 `workspace_scope=all` 的设备读取时按宿主当前注册表现算，桌面新建工作区
     * 不需要重新授权；关闭则一律按固化快照解释，用于紧急回滚。
     */
    liveWorkspaceGrants?: boolean;
    /**
     * 桌面显示名覆盖（hello 下发的 `host.name`）。
     *
     * 空串或缺省表示用 OS 主机名；面板改名（wire minor 32 之后的 P2 能力）落库后
     * 优先于它。名字只用于展示，不参与任何鉴权判定。
     */
    desktopName?: string;
    databasePath: string;
    pairingTtlMs: number;
    accessTtlMs: number;
    refreshTtlMs: number;
    maxQueueBytes: number;
    maxFrameBytes: number;
    /** 是否显式开放明文局域网代理（仅转发 /dsh-remote/）；省略时关闭。 */
    lanEnabled?: boolean;
    /** 局域网入口端口；0 = 由系统分配。 */
    lanPort?: number;
    /**
     * 是否用 TLS 暴露同一个手机入口（证书由桌面本地 CA 签发）。
     * core 仅在显式 true 时启用；DSH 配置 Schema 默认提供 true。
     * 手机端必须支持 `tls_fp` 校验，否则配对会因自签证书失败。
     */
    lanTlsEnabled?: boolean;
    /** TLS 入口端口；0 = 由系统分配。 */
    lanTlsPort?: number;
    /** Disable directory streams during rollout rollback; clients retain paginated reads. */
    directoryV2Enabled?: boolean;
    /** 是否把日志落盘（目录固定为 databasePath 同级的 logs/）；关掉只留内存环。 */
    logFileEnabled?: boolean;
    /** 落盘的最低级别；环里始终保留全部级别。 */
    logLevel?: 'debug' | 'info' | 'warn' | 'error';
    /** 单个日志文件上限。 */
    logMaxBytesPerFile?: number;
    /** 保留的日志文件数。 */
    logMaxFiles?: number;
    /** 内存环条数。 */
    logRingSize?: number;
    /** 超过这个耗时的设备 RPC 记一条 rpc.slow。 */
    logSlowMs?: number;
    /** 是否开放更新分发路由（`/dsh-remote/updates/`）；关掉即整条路由不可达。 */
    updateFeedEnabled?: boolean;
    /** 更新分发目录；省略或空串时用 databasePath 同级的 updates/。 */
    updateFeedDir?: string;
    /** 更新分发的并发 APK 流上限。 */
    updateFeedMaxStreams?: number;
    /**
     * 手机浏览电脑目录的允许范围（wire minor 20）。
     *
     * `filesystem` = 整盘可浏览（默认，与资源管理器一致）；`home` = 只允许主目录及子树，
     * 供共享或受限部署收紧。收窄后超出范围的路径按 `WORKSPACE_PATH_FORBIDDEN` 拒绝。
     */
    workspaceBrowseScope?: 'filesystem' | 'home';
    /** 单层最多返回的子目录条数；省略用 500，钳在 50–2000。 */
    workspaceBrowseMaxEntries?: number;
}

/** 宿主侧手机可达入口的现状；宿主没监听（或只监听回环）时返回 null。 */
export interface HostEntry {
    protocol: 'http:' | 'https:';
    host: string;
    port: number | undefined;
}

/** IPv6 字面量作为 URL authority 时必须带方括号。 */
function hostOrigin(entry: HostEntry): string {
    const host = entry.host.includes(':') && !entry.host.startsWith('[') ? `[${entry.host}]` : entry.host;
    return `${entry.protocol}//${host}:${entry.port}`;
}

/**
 * 读一条可缺失的 metadata；读取失败按缺省处理。
 *
 * 宿主身份是展示信息：数据库被锁或行损坏时宁可没有名字，也不能让插件启动失败。
 * @param database - 远程库。
 * @param key - 键名。
 * @returns 已存的原始文本；不存在或读失败为 undefined。
 */
function safeMetaValue(database: RemoteDatabase, key: string): string | undefined {
    try {
        return database.metaGet(key);
    } catch {
        return undefined;
    }
}

/** 网关工厂可能附带的生命周期钩子；端口本身不要求它。 */
export type WithClose = { close?: () => void | Promise<void> };

/** 四个网关：会话必需；其余宿主可以不提供对应能力（服务层按不可用降级）。 */
export interface ApplicationGateways {
    session: SessionGateway & WithClose;
    /** 子智能体端口；ZCode 等没有该能力的宿主留空，对应能力位随之摘掉。 */
    subagent?: SubagentGateway;
    approval: ApprovalGateway &
        WithClose & {
            bindPolicy?: (
                db: RemoteDatabase,
                devices: DeviceService
            ) => {
                status(enabled?: boolean): { enabled: boolean; active: boolean; eligible_devices: number };
            };
        };
    question: QuestionGateway & WithClose;
    compaction: CompactionGateway & WithClose;
    /**
     * 工作区管理（wire minor 19）：宿主不提供时 `workspace-create` / `workspace-pick`
     * 两位能力都不下发，手机端隐藏入口。
     */
    workspaceAdmin?: WorkspaceAdminPort;
    /**
     * 目录浏览（wire minor 20）：宿主不提供时 workspace-browse 能力不下发，
     * 手机端只保留已登记工作区列表。
     */
    workspaceBrowse?: WorkspaceBrowsePort;
}

/**
 * 宿主可选服务的惰性取值。
 *
 * 全部是**请求时**才调用的工厂：宿主在激活时未必具备这些能力（老宿主、
 * 精简部署），缺省时对应路由按既有语义回 503 / 空列表，而不是启动失败。
 */
export interface ApplicationLazyServices {
    /** 宿主规范图片读取；仅配合公开单事件查证提供 wire minor 21 的下载路由。 */
    attachmentReader?: () => AttachmentImageReader | undefined;
    /** 宿主文件上传服务（wire minor 9 的上传路由）。 */
    imageUploader?: () => ImageUploader | undefined;
    /** 附件上限声明（hello 下发）；取不到时整块省略。 */
    uploadLimits?: () => UploadLimits | undefined;
    /** 设备被授权工作区的本地根目录（wire minor 12/16 的工作区图片路由）。 */
    workspaceRoots?: (deviceId: string) => readonly FileRoot[];
}

const UNAVAILABLE_SUBAGENT_GATEWAY: SubagentGateway = {
    async tree(rootSessionId) {
        return { root_session_id: rootSessionId, nodes: [], counted: false, read_at: Date.now() };
    },
    async prompt() {
        return fail('UNSUPPORTED_OPERATION');
    },
    async interrupt() {
        return fail('UNSUPPORTED_OPERATION');
    },
};

export interface ApplicationOptions {
    config: RemoteConfig;
    gateways: ApplicationGateways;
    lazy?: ApplicationLazyServices;
    /** hello 自报的插件名；同一包服务不同宿主时用于区分诊断来源。 */
    pluginName?: string;
    /** 诊断里的宿主兼容标记（DSH=stock-dsh，其余宿主自报）。 */
    hostFlavor?: string;
    /** 插件版本（诊断展示）；由宿主层从自己的 package.json 读——bundle 后相对深度会变，不能在这里 require。 */
    pluginVersion?: string;
    /** 该宿主尚未实现的可选能力；不影响其它宿主的既有协商结果。 */
    unavailableCapabilities?: readonly string[];
    hostRuntimeStatus?: () => 'connected' | 'recovering' | 'offline';
    promptDelivery?: (requestId: string, sessionId: string) => Promise<'queued' | 'confirmed' | 'outcome_unknown' | 'removed' | undefined>;
    /** 命令对账：重启后判断一条已受理的 prompt 是否真的进了宿主。 */
    reconcilePrompt: (command: { session_id?: string }, requestId: string) => Promise<boolean>;
    /** SyncService 的"会话历史读不到"宿主判定；缺省只认 ProtocolError('SESSION_NOT_FOUND')。 */
    historyUnavailable?: (error: unknown) => boolean;
    /** 宿主侧入口现状；lan 代理的 upstreamOrigin 与二维码 endpoint 由此而来。 */
    hostEntry: () => HostEntry | null;
}

/** 绑到全部网卡的通配地址。 */
function isWildcardHost(host: string): boolean {
    return host === '0.0.0.0' || host === '::' || host === '[::]';
}

/** 私网 IPv4 字面量（10/8、172.16/12、192.168/16）；手机侧 endpoint 白名单也是这些范围。
 *  只有 `net.isIP` 判定为 IPv4 的字符串才做区间比较：绑定地址若是主机名，交给 DNS 的
 *  解析结果判断，不能按前缀猜测（`192.168.attacker.example` 之类不是私网地址）。 */
function isPrivateIpv4(address: string): boolean {
    if (isIP(address) !== 4) return false;
    const [a, b] = address.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * 宿主自己对外提供的入口地址；只有宿主真的对局域网监听时才有。
 * @param protocol - 宿主实际协议。
 * @param host - 宿主绑定地址。
 * @param port - 宿主监听端口（未监听时 undefined）。
 */
function hostAddresses(protocol: 'http:' | 'https:', host: string, port: number | undefined): string[] {
    if (port === undefined || host === 'localhost' || host.startsWith('127.')) return [];
    if (isPrivateIpv4(host)) return [`${protocol}//${host}:${port}`];
    if (!isWildcardHost(host)) return [];
    return privateIpv4Addresses()
        .slice(0, 4)
        .map(address => `${protocol}//${address}:${port}`);
}

/** 等宿主监听出端口（宿主入口可能晚于插件激活就绪）；0 = 系统分配中，不算就绪。 */
async function waitForEntry(entry: () => HostEntry | null, timeoutMs: number, signal: AbortSignal): Promise<HostEntry> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        signal.throwIfAborted();
        const current = entry();
        if (current?.port !== undefined && current.port > 0) return current;
        if (Date.now() > deadline) throw new Error('web server did not start listening');
        await delay(40, undefined, { signal });
    }
}

export async function createApplication(options: ApplicationOptions) {
    const { config, gateways, lazy } = options;
    const pluginName = options.pluginName ?? 'dsh-remote';
    const hostFlavor = options.hostFlavor ?? 'stock-dsh';
    const pluginVersion = options.pluginVersion ?? '0.0.0';
    // 手机在同一局域网直连（明文）是 v1 的既定形态：http 只允许回环、通配或私网绑定；
    // 公网可达的绑定仍然必须 HTTPS。
    const entry = options.hostEntry();
    const bindHost = entry?.host ?? '127.0.0.1';
    const bindProtocol = entry?.protocol ?? 'http:';
    const localOnly = ['127.0.0.1', '::1', 'localhost'].includes(bindHost);
    if (bindProtocol !== 'https:' && !localOnly && !isWildcardHost(bindHost) && !isPrivateIpv4(bindHost)) {
        throw new Error('dsh-remote requires HTTPS outside loopback or a private network');
    }
    const addresses = entry ? hostAddresses(entry.protocol, entry.host, entry.port) : [];
    // 宿主实例标识要在日志中枢之前确定：每条记录都带它，用来区分进程代际。
    const hostInstanceId = randomUUID();
    // 数据库必须在可信入口之前打开：公网中继配置存在 metadata 里，而它决定了
    // TLS 监听端口与叶子证书的 SAN（两者都必须在启动入口之前确定）。
    const database = new RemoteDatabase(config.databasePath);
    const dataDirectory = config.databasePath === ':memory:' ? join(tmpdir(), 'dsh-remote-memory') : dirname(config.databasePath);
    // 宿主身份：安装级 ID 来自桌面库（跨重启稳定），名字按「面板存储名 > 配置名 >
    // OS 主机名」解析。读库/读 OS 失败只降级名字，不阻塞启动。
    const desktopId = database.desktopId();
    const hostIdentity = createHostIdentity({
        id: desktopId,
        configuredName: config.desktopName,
        storedName: safeMetaValue(database, 'desktop_name'),
        osName: readOsHostname(),
    });
    const tunnelStore = new TunnelStore(database, dataDirectory);
    // 可变持有者：保存设置时就地更新，不必重启插件。
    const tunnel: { config: TunnelConfig; error?: string } = tunnelStore.read();
    // 中继探测结果只驻留内存：库里存一个「上次可用」比没有更危险（配置和网络都会变）。
    // 一次探测要真的出趟公网，所以 60s 内复用结果，避免面板每次打开都拿用户的
    // 公网端口当心跳。
    const tunnelProbe: { last: TunnelProbe | null; inflight: Promise<TunnelProbe> | null } = { last: null, inflight: null };
    let tunnelSaving: Promise<unknown> | null = null;
    // 日志中枢先于其它服务建好，启动期间的宿主日志也能被接住。
    // 内存库（`:memory:`）没有目录，此时只保留内存环，避免往工作目录里乱写。
    const logs = new LogHub({
        dir: config.databasePath === ':memory:' ? undefined : join(dirname(config.databasePath), 'logs'),
        enabled: config.logFileEnabled !== false && config.databasePath !== ':memory:',
        minFileLevel: config.logLevel ?? 'info',
        ...(config.logRingSize === undefined ? {} : { ringSize: config.logRingSize }),
        ...(config.logMaxBytesPerFile === undefined ? {} : { maxBytesPerFile: config.logMaxBytesPerFile }),
        ...(config.logMaxFiles === undefined ? {} : { maxFiles: config.logMaxFiles }),
        hostInstanceId,
    });
    await logs.init();
    // 关闭序列汇点：宿主层（网关 close、策略注销、传输前端）与 core 自己的资源
    // 共用一条逆序清理链，保持与抽取前 bootstrap 相同的关闭顺序语义。
    // 日志中枢最后关：宿主日志漏斗在整个关闭期间都还能记录。
    const cleanups: (() => void | Promise<void>)[] = [];
    cleanups.push(() => logs.close());
    let closed = false;
    const startup = new AbortController();
    const entryOpenings = new Set<Promise<void>>();
    // 明文代理仅显式启用，在 0.0.0.0 上只转发 /dsh-remote/；不改变宿主监听配置。
    const lanEnabled = config.lanEnabled === true;
    const lan: { proxy: LanProxy | null; error?: string; requestedPort?: number } = { proxy: null };
    // 端口写在数据库旁边：下次启动复用同一端口，手机上填过的地址才不会失效。
    const lanPortFile = join(dirname(config.databasePath), 'lan-port');
    const savedLanPort = async (): Promise<number> => {
        if ((config.lanPort ?? 0) !== 0) return config.lanPort ?? 0;
        try {
            const saved = Number((await readFile(lanPortFile, 'utf8')).trim());
            return Number.isInteger(saved) && saved > 1024 && saved < 65536 ? saved : 0;
        } catch {
            return 0;
        }
    };
    let lanStarting: Promise<void> | null = null;
    const ensureLan = (): Promise<void> => {
        if (closed || !lanEnabled || lan.proxy !== null || lanStarting !== null) return lanStarting ?? Promise.resolve();
        lanStarting = (async () => {
            try {
                const host = await waitForEntry(options.hostEntry, 5_000, startup.signal);
                const port = await savedLanPort();
                startup.signal.throwIfAborted();
                lan.requestedPort = port;
                const proxy = await startLanProxy({
                    upstreamOrigin: hostOrigin(host),
                    port,
                    allowPortFallback: (config.lanPort ?? 0) === 0,
                    signal: startup.signal,
                });
                if (closed) {
                    await proxy.close();
                    return;
                }
                lan.proxy = proxy;
                if (config.databasePath !== ':memory:') {
                    await writeFile(lanPortFile, String(proxy.port)).catch(() => undefined);
                }
            } catch (error) {
                if (!closed) lan.error = error instanceof Error ? error.message : String(error);
            } finally {
                lanStarting = null;
            }
        })();
        const opening = lanStarting;
        entryOpenings.add(opening);
        void opening.then(
            /** Retire only this opening, including ones invalidated by newer configurations. */
            () => {
                entryOpenings.delete(opening);
            }
        );
        return lanStarting;
    };
    /** LAN 入口现状；`starting` 时顺手推进启动，页面下一次轮询即可看到结果。 */
    const lanReport = () => {
        if (!lanEnabled || closed) return { state: 'disabled' as const };
        if (lan.proxy !== null) {
            return {
                state: 'listening' as const,
                port: lan.proxy.port,
                requested_port: lan.requestedPort,
                actual_port: lan.proxy.port,
                addresses: [...lan.proxy.addresses],
                loopback_port: options.hostEntry()?.port,
            };
        }
        if (lan.error !== undefined)
            return { state: 'failed' as const, reason: lan.error, requested_port: lan.requestedPort, loopback_port: options.hostEntry()?.port };
        void ensureLan();
        return { state: 'starting' as const, loopback_port: options.hostEntry()?.port };
    };
    // 可信入口：与明文入口同一套转发，只是外层换成 TLS。证书由桌面本地 CA 签发，
    // 手机先按二维码里的 tls_fp 校验 CA，通过后才把它加进信任根。
    // core 要求显式 true；DSH 配置 Schema 默认启用，明文开关独立控制。
    const lanTlsEnabled = config.lanTlsEnabled === true;
    const lanTrust: { value: LanTrust | null } = { value: null };
    let trustLoading: Promise<LanTrust> | null = null;
    const lanTls: { proxy: LanProxy | null; error?: string; requestedPort?: number } = { proxy: null };
    let tlsGeneration = 0;
    let tlsOpening = new AbortController();
    const lanTlsPortFile = join(dirname(config.databasePath), 'lan-tls-port');
    const savedLanTlsPort = async (): Promise<number> => {
        // 启用公网中继时必须用配置里的本机端口：frpc 的 localPort 是静态配置，入口
        // 监听在别的端口会让隧道指向一个不存在的后端（症状是"连上了马上断"，很难查）。
        if (tunnel.config.enabled) return tunnel.config.localPort;
        if ((config.lanTlsPort ?? 0) !== 0) return config.lanTlsPort ?? 0;
        try {
            const saved = Number((await readFile(lanTlsPortFile, 'utf8')).trim());
            return Number.isInteger(saved) && saved > 1024 && saved < 65536 ? saved : 0;
        } catch {
            return 0;
        }
    };
    /** 叶子证书要覆盖本机私网地址与（启用中继时的）公网域名。 */
    const tlsSans = () => ({
        dns: ['localhost', ...(tunnel.config.enabled && tunnel.config.host !== '' ? [tunnel.config.host] : [])],
        ips: [...privateIpv4Addresses(), '127.0.0.1'],
    });
    let tlsStarting: Promise<void> | null = null;
    const ensureLanTls = (): Promise<void> => {
        if (closed || !lanTlsEnabled || lanTls.proxy !== null || tlsStarting !== null) return tlsStarting ?? Promise.resolve();
        const generation = tlsGeneration;
        const signal = AbortSignal.any([startup.signal, tlsOpening.signal]);
        tlsStarting = (async () => {
            try {
                const host = await waitForEntry(options.hostEntry, 5_000, signal);
                signal.throwIfAborted();
                const origin = hostOrigin(host);
                if (lanTrust.value === null) {
                    // Configuration generations share one authority initialization; concurrent
                    // opens must not mint competing pinned identities for the same profile.
                    trustLoading ??=
                        config.databasePath === ':memory:'
                            ? Promise.resolve(ephemeralLanTrust())
                            : loadOrCreateLanTrust(join(dirname(config.databasePath), 'tls'), startup.signal);
                    const trust = await trustLoading;
                    signal.throwIfAborted();
                    lanTrust.value = trust;
                }
                const leaf = lanTrust.value.leaf(tlsSans());
                const port = await savedLanTlsPort();
                signal.throwIfAborted();
                lanTls.requestedPort = port;
                const proxy = await startLanProxy({
                    upstreamOrigin: origin,
                    port,
                    allowPortFallback: !tunnel.config.enabled && (config.lanTlsPort ?? 0) === 0,
                    signal,
                    tls: {
                        cert: leaf.certPem,
                        key: leaf.keyPem,
                        /** Recheck expiry and current SANs while preserving the pinned authority. */
                        renew: () => {
                            const current = lanTrust.value?.leaf(tlsSans());
                            if (current === undefined) {
                                throw new Error('desktop TLS authority is unavailable');
                            }
                            return { cert: current.certPem, key: current.keyPem };
                        },
                        /** Keep renewal failures visible without leaking key or certificate material. */
                        onRenewalError: () => {
                            logs.plugin('tls.renewal.failed', {}, { level: 'error', scope: 'transport' });
                        },
                    },
                    caDer: lanTrust.value.caDer,
                });
                if (closed || generation !== tlsGeneration || signal.aborted) {
                    await proxy.close();
                    return;
                }
                lanTls.proxy = proxy;
                if (config.databasePath !== ':memory:') {
                    await writeFile(lanTlsPortFile, String(proxy.port)).catch(() => undefined);
                }
            } catch (error) {
                if (!closed && generation === tlsGeneration) {
                    lanTls.error = error instanceof Error ? error.message : String(error);
                }
            } finally {
                if (generation === tlsGeneration) {
                    tlsStarting = null;
                }
            }
        })();
        const opening = tlsStarting;
        entryOpenings.add(opening);
        void opening.then(
            /** Keep cancelled older generations joinable until their I/O actually settles. */
            () => {
                entryOpenings.delete(opening);
            }
        );
        return tlsStarting;
    };
    /** 可信入口现状；`fingerprint` 是二维码 `tls_fp` 的来源。 */
    const lanTlsReport = () => {
        if (!lanTlsEnabled || closed) return { state: 'disabled' as const };
        if (lanTls.proxy !== null) {
            return {
                state: 'listening' as const,
                port: lanTls.proxy.port,
                requested_port: lanTls.requestedPort,
                actual_port: lanTls.proxy.port,
                addresses: [...lanTls.proxy.addresses],
                ...(lanTrust.value === null ? {} : { fingerprint: lanTrust.value.fingerprint }),
            };
        }
        if (lanTls.error !== undefined) return { state: 'failed' as const, reason: lanTls.error, requested_port: lanTls.requestedPort };
        void ensureLanTls();
        return { state: 'starting' as const };
    };
    /** 手机入口该公布的地址：可信入口就绪后只公布 https。 */
    const entryAddresses = (): string[] => (closed ? [] : lanTlsEnabled && lanTls.proxy !== null ? [...lanTls.proxy.addresses] : addresses);
    /**
     * 手机可用的全部候选入口（只列 https 的）：局域网若干 + 公网一个。
     *
     * 由 `hello` 下发（wire minor 7）。手机靠它刷新候选，所以用户**后开**中继不必
     * 重新扫码——这是"插件只探测、手机自己选路"的另一半。
     * @returns 候选入口；没配置的项直接省略。
     */
    const entryEndpoints = (): { lan: string[]; relay?: string } => {
        if (closed) {
            return { lan: [] };
        }
        const lan = lanTlsEnabled && lanTls.proxy !== null ? [...lanTls.proxy.addresses] : [];
        const relay = lanTls.proxy !== null && lanTls.proxy.port === tunnel.config.localPort ? deriveTunnel(tunnel.config).endpoint : '';
        return { lan, ...(relay === '' ? {} : { relay }) };
    };
    const syncCheckpoints = new SqliteSyncRepository(database);
    const devices = new DeviceService(new SqliteDeviceRepository(database), {
        ...config,
        onRevoke: deviceId => syncCheckpoints.deleteForDevice(deviceId),
        // 可信入口就绪后，二维码只报 https + CA 指纹；未就绪时保持明文 v1 行为。
        //
        // 局域网地址是**首选候选**，公网（中继）地址**并列**写上：手机自己探测两条路
        // 再决定走哪条。宿主以前在这里"中继优先"，结果是中继一挂、人在家里也连不上。
        secureEntry: () => {
            const proxy = lanTls.proxy;
            const trust = lanTrust.value;
            if (closed || !lanTlsEnabled || proxy === null || trust === null) return undefined;
            const relay = proxy.port === tunnel.config.localPort ? deriveTunnel(tunnel.config).endpoint : '';
            // 没有私网地址时保留回环兜底：那是模拟器/端口转发场景，今天的既有行为。
            const lan = proxy.addresses[0] ?? `https://127.0.0.1:${proxy.port ?? 0}`;
            return { endpoint: lan, ...(relay === '' ? {} : { relay }), fingerprint: trust.fingerprint };
        },
    });
    // 升级迁移：面板与配对授权从来只做「当时全部工作区」的快照（没有逐工作区勾选），
    // 因此命中权限预设的旧设备迁移为 `all`——否则它们在这次升级后仍然看不到今天新建的
    // 工作区。幂等：重复启动是空操作。
    devices.backfillWorkspaceScope(scopes => presetForScopes(scopes) !== null);
    // 更新分发：默认目录与 logs/ 同级，鉴权复用设备令牌（同一套身份，撤销即失效）。
    const updateFeedRoot = (config.updateFeedDir ?? '') === '' ? join(dirname(config.databasePath), 'updates') : (config.updateFeedDir as string);
    const updateFeed =
        config.updateFeedEnabled === false
            ? null
            : new UpdateFeed({
                  root: updateFeedRoot,
                  authenticate: token => {
                      const context = devices.authenticate(token);
                      return context === undefined ? undefined : { device_id: context.device_id };
                  },
                  ...(config.updateFeedMaxStreams === undefined ? {} : { maxStreams: config.updateFeedMaxStreams }),
                  logs,
              });
    // 工作区图片（wire minor 12）：模型写在回答里的**绝对本地路径**图片。
    // 只读、只给图片、只给该设备被授权工作区内的文件；边界见 file-route 的模块注释。
    const workspaceFileRoute = new WorkspaceFileRoute({
        authenticate: token => {
            const context = devices.authenticate(token);
            return context === undefined ? undefined : { device_id: context.device_id };
        },
        /** Require session read permission before discovering any granted workspace image roots. */
        rootsOf: (deviceId: string) => {
            const device = devices.list().find(
                /** Resolve the current device grants for this authenticated request. */
                item => item.device_id === deviceId
            );
            if (device === undefined || device.revoked_at !== null || !device.scopes.includes('read.session')) {
                return [];
            }
            return lazy?.workspaceRoots?.(deviceId) ?? [];
        },
    });
    // 附件上传（wire minor 9）：手机把图片字节流式交给 fileUploads，换一次性回执。
    const access = new AccessService(devices);
    const commandRepo = new SqliteCommandRepository(database);
    const commands = new CommandDispatcher(commandRepo, {
        desktopId,
        ...(options.promptDelivery ? { promptDelivery: options.promptDelivery } : {}),
    });
    const sessions = new SessionService({ gateway: gateways.session, access, commands });
    const subagents = new SubagentService({
        gateway: gateways.subagent ?? UNAVAILABLE_SUBAGENT_GATEWAY,
        authorize: sessions,
        commands,
    });
    const attachmentRoute = new AttachmentRoute({
        reader: lazy?.attachmentReader ?? (() => undefined),
        /** Preserve the device revision and cancellation scope through every asynchronous read. */
        authenticate: token => {
            const context = devices.authenticate(token);
            return context === undefined ? undefined : { device_id: context.device_id, context, signal: context.signal };
        },
        /** Reauthorize the current target session, including its current workspace, before responding. */
        authorize: async (identity, sessionId, signal) => {
            signal.throwIfAborted();
            const context = identity.context as AuthenticatedDeviceContext | undefined;
            if (context === undefined) {
                return fail('UNAUTHORIZED');
            }
            await sessions.authorizeSession(context, sessionId, 'read.session');
            signal.throwIfAborted();
        },
        /** Find the requested canonical reference only in the target session's authoritative event. */
        resolveReference: async (identity, sessionId, seq, requested, signal) => {
            const context = identity.context as AuthenticatedDeviceContext | undefined;
            if (context === undefined) {
                return fail('UNAUTHORIZED');
            }
            const session = await sessions.authorizeSession(context, sessionId, 'read.session');
            signal.throwIfAborted();
            const readEvent = gateways.session.readEvent;
            if (readEvent === undefined) {
                return fail('UNSUPPORTED_ATTACHMENT_EVENTS');
            }
            const raw = await readEvent(session.address, seq, signal);
            signal.throwIfAborted();
            if (raw === null || raw.event.seq !== seq) {
                return null;
            }
            for (const ref of attachmentReferences(raw)) {
                if (
                    ref.attachment_id === requested.attachmentId &&
                    ref.media_type === requested.mediaType &&
                    ref.bytes === requested.bytes &&
                    ref.width === requested.width &&
                    ref.height === requested.height
                ) {
                    return {
                        attachmentId: ref.attachment_id,
                        mediaType: ref.media_type,
                        bytes: ref.bytes,
                        width: ref.width,
                        height: ref.height,
                        ...(ref.name === undefined ? {} : { name: ref.name }),
                    };
                }
            }
            return null;
        },
        logs,
    });
    const workspaces = new WorkspaceService({
        access,
        devices,
        listWorkspaces: () => gateways.session.workspaces(),
        ...(gateways.workspaceAdmin === undefined ? {} : { admin: gateways.workspaceAdmin }),
        ...(gateways.workspaceBrowse === undefined ? {} : { browse: gateways.workspaceBrowse }),
        log: (event, data) => logs.plugin(event, data, { level: 'info', scope: 'workspace' }),
    });
    cleanups.push(() => {
        workspaces.close();
    });
    // 上传路由依赖会话授权（回执是会话作用域的），所以放在 sessions 之后建。
    const uploadRoute = new UploadRoute({
        uploader: lazy?.imageUploader ?? (() => undefined),
        limits: lazy?.uploadLimits,
        authenticate: token => {
            const context = devices.authenticate(token);
            return context === undefined ? undefined : { device_id: context.device_id, context };
        },
        authorize: async (identity, sessionId) => {
            const context = identity.context as AuthenticatedDeviceContext | undefined;
            if (context === undefined) return false;
            try {
                await sessions.authorizeSession(context, sessionId, 'control.session');
                return true;
            } catch (error) {
                // 会话不存在是 404，不是"没权限"：交给路由区分，别把两者混成 403。
                if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'SESSION_NOT_FOUND') throw error;
                return false;
            }
        },
        logs,
    });
    /** All application queues share stable authenticated identity and process-wide accounting. */
    const reserveQueue = (context: AuthenticatedDeviceContext, bytes: number): (() => void) =>
        transportAdmission.reserveBytes(context.device_id, bytes).release;
    /** 断线补齐窗口的原始分页有自己的预算，不与排队字节抢同一个上限。 */
    const reserveReplay = (context: AuthenticatedDeviceContext, bytes: number): (() => void) =>
        transportAdmission.reserveReplayBytes(context.device_id, bytes).release;
    /** 交付物元数据富化：事件交给客户端之前补 size/mime；旧客户端忽略，旧宿主无此位。 */
    const delivery = new DeliveryCatalog();
    const events = new EventService({
        gateway: gateways.session,
        sessions,
        access,
        maxQueueBytes: config.maxQueueBytes,
        maxFrameBytes: config.maxFrameBytes,
        hostInstanceId,
        reserve: reserveQueue,
        delivery,
    });
    const sync = new SyncService({
        gateway: gateways.session,
        sessions,
        access,
        checkpoints: syncCheckpoints,
        hostInstanceId,
        maxQueueBytes: config.maxQueueBytes,
        maxFrameBytes: config.maxFrameBytes,
        reserve: reserveQueue,
        reserveReplay,
        delivery,
        ...(options.historyUnavailable === undefined ? {} : { historyUnavailable: options.historyUnavailable }),
    });
    const timeline =
        config.timelineEnabled === true && options.hostFlavor !== 'zcode'
            ? new TimelineService({
                  gateway: gateways.session,
                  sessions,
                  access,
                  hostInstanceId,
                  cachePath: config.databasePath === ':memory:' ? ':memory:' : join(dirname(config.databasePath), 'timeline-cache-v1.db'),
              })
            : null;
    if (timeline !== null) {
        cleanups.push(/** Stop index subscriptions and join worker writes before shutdown. */ () => timeline.close());
    }
    sync.pruneStale(Date.now());
    // 启动时清一次已过期凭据与过期配对窗口：长期运行的宿主靠凭据轮换节流清理，
    // 但重启是最可靠的回收点（历史库里的过期行会一直躺着，见 DeviceService.prune）。
    devices.prune(Date.now());
    // 目录推送（wire minor 17）：宿主适配器给了 `directory` 端口才启用；没给就继续轮询。
    const directoryPort = gateways.session.directory;
    const directoryCache =
        directoryPort === undefined
            ? null
            : new DirectoryStateCache(
                  {
                      workspaces: () => directoryPort.workspaces(),
                      // 全量读必须来自本次宿主计算（`all()`），定向读逐会话给出结果（`some()`）；
                      // 这里必须完整转发 `tier`，否则热路径会退化成整行重读。
                      all: () => directoryPort.all(),
                      some: (ids, touchedAt, tier) => directoryPort.some(ids, touchedAt, tier),
                      // 新工作区注册后让宿主列表缓存立即失效：否则新工作区的会话行要等 TTL 才归属。
                      invalidate: () => directoryPort.invalidate?.(),
                  },
                  { onDirty: cb => directoryPort.onDirty(cb) },
                  {
                      log: (event, data) => logs.plugin(`directory.${event}`, data, { level: 'debug', scope: 'directory' }),
                  }
              );
    const directory =
        directoryCache === null
            ? undefined
            : new DirectoryStreamService(directoryCache, access, {
                  hostInstanceId,
                  reserve: reserveQueue,
                  log: (event, data) => logs.plugin(event, data, { level: 'debug', scope: 'directory' }),
              });
    if (directoryCache !== null)
        cleanups.push(() => {
            directoryCache.stop();
        });
    const approvals = new ApprovalService(gateways.approval, sessions, commands);
    // 计划审阅：把宿主的 plan-review 问答接到手机；不是计划审阅的问答原样放给桌面。
    const plans = new PlanService(gateways.question, sessions, commands);
    // 普通提问（wire minor 13）：同一网关的另一半，读卡与回答都走它。
    const questions = new QuestionService(gateways.question, sessions, commands);
    // 压缩（wire minor 14）：宿主没有 compaction 服务时网关回 unavailable，不影响其余功能。
    const compaction = new CompactionService(gateways.compaction, sessions, commands);
    // 诊断报告（wire minor 15）属于共享应用，两种宿主都保留主分支的上报能力。
    const reports = new LogReportService(createReportStore(logs.dir), {
        logs,
        ...(logs.dir === undefined ? {} : { hostLogs: createHostLogSource({ dir: logs.dir }) }),
    });
    let reportPruning: Promise<void> | null = null;
    /** Start one maintenance pass; overlapping ticks are skipped and failures stay diagnostic-only. */
    function pruneReports(): void {
        if (closed || reportPruning !== null) {
            return;
        }
        reportPruning = Promise.resolve().then(
            /** Defer invocation so synchronous storage failures follow the same failure path. */
            async () => {
                try {
                    await reports.prune();
                } catch {
                    try {
                        logs.record({
                            level: 'warn',
                            code: 'log.report.failed',
                            scope: 'report',
                            data: { phase: 'prune', code: 'REPORT_UNAVAILABLE' },
                        });
                    } catch {
                        // Diagnostics must not interrupt maintenance or application shutdown.
                    }
                } finally {
                    reportPruning = null;
                }
            }
        );
    }
    pruneReports();
    const reportPruneTimer = setInterval(pruneReports, 60_000);
    reportPruneTimer.unref();
    // 工作区改动审阅（wire minor 25）：只读 Git 投影，复用会话授权过滤后的工作区路径。
    const changes = new WorkspaceChangesService({
        workspaces: {
            workspaces: async context => {
                const allowed = await sessions.workspaces(context);
                return allowed.flatMap(item =>
                    typeof item.path === 'string' && item.path !== '' ? [{ workspace_id: item.workspace_id, path: item.path }] : []
                );
            },
        },
        reader: new GitChangeReader(),
        log: (event, data) => logs.plugin(event, data, { level: 'debug', scope: 'changes' }),
    });
    cleanups.push(() => {
        changes.close();
    });

    cleanups.push(
        /** Stop maintenance and join its current pass before the log hub is closed. */
        async () => {
            clearInterval(reportPruneTimer);
            await reportPruning;
        }
    );
    const publicRoutes = new PublicRoutes(devices);
    const shutdownReport: { state: 'open' | 'closing' | 'closed' | 'failed'; elapsed_ms?: number; pending: string[] } = { state: 'open', pending: [] };
    let closing: Promise<void> | undefined;
    /** Stop admission first, then settle owned work within one five-second budget. */
    function close(): Promise<void> {
        if (closing !== undefined) return closing;
        closed = true;
        startup.abort();
        tlsGeneration++;
        tlsOpening.abort();
        publicRoutes.close();
        devices.dispose();
        attachmentRoute.close();
        shutdownReport.state = 'closing';
        const started = Date.now();
        closing = (async () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const errors: unknown[] = [];
            const deadline = new Promise<never>(
                /** Give every shutdown phase the same deadline. */ (_resolve, reject) => {
                    timer = setTimeout(
                        /** Refuse to mark a non-cooperating host cleanup as complete. */ () => {
                            reject(new Error('Application shutdown deadline exceeded'));
                        },
                        5000
                    );
                }
            );
            /** Record the precise stage that failed or remained pending after the deadline. */
            async function settle(label: string, operation: () => void | Promise<void>): Promise<boolean> {
                try {
                    await Promise.race([Promise.resolve(operation()), deadline]);
                    return true;
                } catch (error) {
                    shutdownReport.pending.push(label);
                    errors.push(error);
                    return false;
                }
            }
            try {
                // Start transport reclamation before joining any non-cooperating host cleanup.
                await settle(
                    'entry-listeners',
                    /** Join both listener owners and preserve failures. */ async () => {
                        await Promise.all([lan.proxy?.close(), lanTls.proxy?.close()]);
                    }
                );
                await settle(
                    'entry-openings',
                    /** Join cancelled generations as well as the latest opens. */ async () => {
                        await Promise.all(entryOpenings);
                    }
                );
                await settle(
                    'tunnel-configuration',
                    /** Keep the database alive until pending config writes settle. */ async () => {
                        await tunnelSaving;
                    }
                );
                for (const [index, dispose] of [...cleanups].reverse().entries()) {
                    await settle(`cleanup:${index}:${dispose.name || 'anonymous'}`, dispose);
                }
                const drained = await settle('command-drain', /** Pending receipts must settle before SQLite closes. */ () => commands.drain());
                if (drained && errors.length === 0) {
                    await settle('database', /** A failed SQLite close is also an incomplete shutdown. */ () => database.close());
                } else {
                    shutdownReport.pending.push('database-retained-for-unsettled-work');
                }
            } finally {
                clearTimeout(timer);
                shutdownReport.elapsed_ms = Date.now() - started;
                shutdownReport.state = errors.length === 0 ? 'closed' : 'failed';
            }
            if (errors.length > 0) {
                throw new AggregateError(errors, `Application shutdown incomplete: ${shutdownReport.pending.join(', ')}`);
            }
        })();
        return closing;
    }
    try {
        cleanups.push(() => gateways.approval.close?.());
        cleanups.push(() => gateways.question.close?.());
        cleanups.push(() => lan.proxy?.close() ?? Promise.resolve());
        cleanups.push(() => lanTls.proxy?.close() ?? Promise.resolve());
        const approvalPolicy = gateways.approval.bindPolicy?.(database, devices);
        await commands.reconcile(async (command, requestId) => options.reconcilePrompt(command as { session_id?: string }, requestId));
        // 入口起不来不阻塞启动：页面会显示 failed 并提示回退到 USB/手填。
        void ensureLan();
        if (lanTlsEnabled) void ensureLanTls();
        return {
            approvalPolicy,
            hostRuntimeStatus: options.hostRuntimeStatus,
            devices,
            access,
            commands,
            sessions,
            subagents,
            events,
            sync,
            timeline,
            approvals,
            plans,
            questions,
            compaction,
            reports,
            workspaces,
            changes,
            directory,
            gateway: gateways.session,
            close,
            logs,
            updateFeed,
            updateFeedRoot,
            entryEndpoints,
            hostInstanceId,
            /** Advertise safe image downloads only while both public services are available. */
            get unavailableCapabilities(): readonly string[] {
                const unavailable = [...(options.unavailableCapabilities ?? []), 'attachment-images'];
                if (!options.hostRuntimeStatus) unavailable.push(...RUNTIME_CAPABILITIES);
                if (timeline === null) {
                    unavailable.push('session-timeline-v1');
                }
                if (gateways.subagent === undefined) {
                    unavailable.push(SUBAGENT_TREE_CAPABILITY, SUBAGENT_CONTROL_CAPABILITY);
                }
                // 目录推送（wire minor 17/22）：有没有流由**端口**决定，不由宿主各自记住。
                // 没有 directory 端口时 v1 与 v2 都不成立；`directoryV2Enabled=false` 是
                // 回滚开关，两者都摘。手机据此继续轮询，而不是打开一条注定失败的流。
                if (directoryCache === null || config.directoryV2Enabled === false) {
                    unavailable.push(DIRECTORY_STREAM_CAPABILITY, DIRECTORY_V2_CAPABILITY);
                }
                // 团队协作（wire minor 28）：宿主没有 Team 端口（ZCode）或服务未挂载时整项摘掉，
                // 手机据此不渲染入口，而不是点开一个必然失败的页面。
                if (gateways.session.team === undefined || !gateways.session.team.available()) {
                    unavailable.push(TEAM_CAPABILITY);
                }
                // 目标（wire minor 35）：宿主没有目标服务时整项摘掉，手机不渲染入口。
                if (gateways.session.goal === undefined || !gateways.session.goal.available()) {
                    unavailable.push(SESSION_GOAL_CAPABILITY);
                }
                try {
                    if (gateways.session.readEvent === undefined || typeof lazy?.attachmentReader?.()?.readImage !== 'function') {
                        unavailable.push(SESSION_ATTACHMENT_IMAGE_CAPABILITY);
                    }
                } catch {
                    unavailable.push(SESSION_ATTACHMENT_IMAGE_CAPABILITY);
                }
                return unavailable;
            },
            /** 诊断面板在应用关闭后要把入口标记成不可用；设备上下文解析也用它拒绝新调用。 */
            closed: () => closed,
            /**
             * 手机可达的局域网入口（首选 TLS，明文回退）：sidecar 面板引导用。
             * 与 entryEndpoints（仅 https，DSH hello 既有行为）分开，不改变 hello 契约。
             */
            lanEntryAddresses: (): string[] =>
                closed ? [] : lanTlsEnabled && lanTls.proxy !== null ? [...lanTls.proxy.addresses] : lan.proxy !== null ? [...lan.proxy.addresses] : [],
            /** 宿主层挂载传输前端之后，把它的卸载动作补进同一条逆序关闭链。 */
            registerCleanup: (dispose: () => void | Promise<void>) => {
                if (closed) {
                    throw new Error('Cannot register cleanup after application shutdown');
                }
                cleanups.push(dispose);
            },
            /** 附件上限（wire minor 9）；宿主没装附件能力时 undefined，hello 整块省略。 */
            attachmentLimits: lazy?.uploadLimits,
            /**
             * `/dsh-remote` 前缀内的设备侧路由分发（更新/附件/工作区图片/上传/公开路由）。
             *
             * 信任栅栏与 503 由**宿主前端**负责（各自有不同的栅栏实现），这里只做
             * pathname → 处理器的派发；整个前缀里没有一条免栅栏路由。
             */
            async serveDeviceRoute(request: IncomingMessage, response: ServerResponse): Promise<void> {
                if (closed) {
                    response.writeHead(503);
                    response.end();
                    return;
                }
                const pathname = (request.url ?? '').split('?')[0] ?? '';
                if (updateFeed !== null && pathname.startsWith(UPDATE_PREFIX)) {
                    await updateFeed.handle(request, response);
                    return;
                }
                if (pathname.startsWith(ATTACHMENT_PREFIX)) {
                    await attachmentRoute.handle(request, response);
                    return;
                }
                if (pathname.startsWith(FILE_PREFIX)) {
                    await workspaceFileRoute.handle(request, response);
                    return;
                }
                if (pathname.startsWith(UPLOAD_PREFIX)) {
                    await uploadRoute.handle(request, response);
                    return;
                }
                await publicRoutes.handle(request, response);
            },
            tunnel: {
                // 中继开着但 TLS 入口起不来（本机端口被占用最常见）必须显示在面板上：
                // 只在 diagnostics 里报，用户会以为"保存成功就通了"。
                report: () => tunnelStore.report(tunnel.error ?? (tunnel.config.enabled ? lanTls.error : undefined), tunnelProbe.last),
                /**
                 * 真的走一遍公网入口，回答「现在能用吗」。
                 *
                 * 不抛错：探测失败是正常结果，面板要把它当状态渲染。60s 内复用上次结果
                 * （`force` 忽略缓存）；同一时刻只允许一次在飞。
                 * @param force - 忽略缓存，强制重探。
                 * @returns 探测结果。
                 */
                async probe(force: boolean): Promise<TunnelProbe> {
                    if (closed) {
                        return { state: 'unavailable', detail: '桌面入口已关闭', checked_at: Date.now() };
                    }
                    const last = tunnelProbe.last;
                    if (!force && last !== null && Date.now() - last.checked_at < 60_000) return last;
                    if (tunnelProbe.inflight !== null) return tunnelProbe.inflight;
                    const trust = lanTrust.value;
                    const generation = tlsGeneration;
                    const signal = AbortSignal.any([startup.signal, tlsOpening.signal]);
                    const relay = deriveTunnel(tunnel.config).endpoint;
                    const running = (async (): Promise<TunnelProbe> => {
                        const result =
                            trust === null || lanTls.proxy === null || lanTls.proxy.port !== tunnel.config.localPort
                                ? {
                                      state: 'incomplete' as const,
                                      // 这里以前只有一句"还没就绪"：用户既不知道是端口被占还是配置没开。
                                      detail: lanTlsEnabled
                                          ? lanTls.error === undefined
                                              ? '本机 TLS 入口还没就绪，没有可比的 CA 指纹（稍等再试）'
                                              : `本机 TLS 入口没起来：${lanTls.error}`
                                          : '宿主关闭了可信入口（DSH_REMOTE_LAN_TLS=0），中继没有可转发的 TLS 后端',
                                      checked_at: Date.now(),
                                  }
                                : await probeTunnelRelay({
                                      relay,
                                      fingerprint: trust.fingerprint,
                                      caPem: trust.caPem,
                                      signal,
                                      // 带凭据的代理地址只在 frpc.toml 里：探测与 frpc 必须走同一条路。
                                      ...(tunnel.config.proxyURL === '' ? {} : { proxyUrl: await tunnelStore.runtimeProxy() }),
                                  });
                        if (!closed && generation === tlsGeneration) {
                            tunnelProbe.last = result;
                        }
                        return result;
                    })();
                    tunnelProbe.inflight = running;
                    try {
                        return await running;
                    } finally {
                        if (tunnelProbe.inflight === running) {
                            tunnelProbe.inflight = null;
                        }
                    }
                },
                // 校验失败不抛错：面板要显示「哪个字段错了」，而 RPC 错误只带 code。
                async save(input: unknown) {
                    if (closed) {
                        throw new Error('Cannot change tunnel configuration after shutdown');
                    }
                    if (tunnelSaving !== null) {
                        return fail('RATE_LIMITED');
                    }
                    /** Keep one configuration mutation owned until its I/O and listener change settle. */
                    const running = (async () => {
                        let saved: TunnelConfig;
                        try {
                            saved = await tunnelStore.save(input);
                            startup.signal.throwIfAborted();
                        } catch (error) {
                            return {
                                ok: false as const,
                                error: error instanceof Error ? error.message : String(error),
                                tunnel: await tunnelStore.report(tunnel.error, tunnelProbe.last),
                            };
                        }
                        tunnel.config = saved;
                        tunnel.error = undefined;
                        // 配置变了，旧的探测结论立刻作废：地址/端口/SAN 都可能已经不同。
                        tunnelProbe.last = null;
                        tunnelProbe.inflight = null;
                        tlsGeneration++;
                        const generation = tlsGeneration;
                        tlsOpening.abort();
                        tlsOpening = new AbortController();
                        // 证书 SAN / 端口 / 二维码地址都依赖这份配置，保存后立刻按新配置重建入口。
                        if (lanTlsEnabled) {
                            const previous = lanTls.proxy;
                            lanTls.proxy = null;
                            lanTls.error = undefined;
                            tlsStarting = null;
                            if (previous !== null) await previous.close().catch(() => undefined);
                            if (!closed && generation === tlsGeneration) {
                                await ensureLanTls();
                            }
                        }
                        return {
                            ok: true as const,
                            tunnel: await tunnelStore.report(tunnel.error ?? (tunnel.config.enabled ? lanTls.error : undefined), tunnelProbe.last),
                        };
                    })();
                    tunnelSaving = running;
                    try {
                        return await running;
                    } finally {
                        tunnelSaving = null;
                    }
                },
            },
            logBuild: {
                plugin: pluginName,
                version: pluginVersion,
                protocol: { major: 1, minor: WIRE_MINOR },
                platform: process.platform,
                node: process.version,
                host_instance_id: hostInstanceId,
            },
            /** 宿主身份（wire minor 32）：hello 与诊断面板共用同一份事实。 */
            hostIdentity: () => hostIdentity.snapshot(),
            diagnostics() {
                return {
                    plugin: pluginName,
                    version: pluginVersion,
                    host_compatibility: hostFlavor,
                    host: hostIdentity.snapshot(),
                    device_http_path: '/dsh-remote/api',
                    device_stream_path: '/dsh-remote/remote.mux',
                    devices: closed ? 0 : devices.active().length,
                    protocol: { major: 1, minor: WIRE_MINOR },
                    recovery: 'bounded-resume-ack',
                    database: shutdownReport.state === 'closed' ? 'closed' : 'ready',
                    addresses: entryAddresses(),
                    lan: { ...lanReport(), tls: lanTlsReport() },
                    logs: logs.snapshot(),
                    shutdown: { ...shutdownReport, pending: [...shutdownReport.pending] },
                    transport_admission: transportAdmission.snapshot(),
                    command_storage: closed ? null : commandRepo.statistics(),
                    // 更新分发现状：关掉或没有目录时 channels 为空，手机侧据此提示「桌面没有可分发版本」。
                    update: updateFeed === null ? { enabled: false } : { enabled: true, dir: updateFeedRoot, channels: updateFeed.channels() },
                };
            },
        };
    } catch (error) {
        await close();
        throw error;
    }
}

export type CoreApplication = Awaited<ReturnType<typeof createApplication>>;
export type { CommandReceipt };
