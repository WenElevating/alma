/**
 * Alma mobile host 入口：独立 Node sidecar，对外讲 `mobile.v1`，对内连接 Alma
 * 本机 HTTP/WS API。
 *
 * 组装沿用 `dsh-remote` 的宿主无关路径：`createApplication` 装配设备、命令、同步、
 * 审批/提问/压缩/工作区/日志等服务，`createDeviceTransport` 提供 HTTP RPC 与
 * NDJSON/WebSocket mux；本文件只提供 Alma 宿主件（AlmaClient、物化日志、owner
 * 令牌、`/panel` 与启动配置），不复制核心业务。
 *
 * 用法：`ALMA_BASE_URL=http://127.0.0.1:23001 ALMA_HOST_DB=<db> node lib/alma-host.js`
 *
 * @module dsh-remote/alma-host
 */
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { startGateway } from './gateway/runtime.ts';
import { ALMA_MOBILE_API } from './transport/mobile-api.ts';
import { createApplication, type CoreApplication, type HostEntry, type RemoteConfig } from './core/application.ts';
import { resolveAlmaBaseUrl, type AlmaAdapterConfig } from './integrations/alma/config.ts';
import { ALMA_UNAVAILABLE_CAPABILITIES, almaReconcilePrompt, createAlmaGateways, type AlmaGateways } from './integrations/alma/index.ts';
import type { AlmaHttpClient } from './integrations/alma/client/http.ts';
import type { AlmaSocketLike } from './integrations/alma/client/ws.ts';

/** 构造 Alma mobile host 的选项。 */
export interface AlmaHostOptions {
    /** `dsh-remote` 核心配置（DB、配对 TTL、LAN/TLS 等）。 */
    config: RemoteConfig;
    /** Alma 本机入口；省略时从环境变量/默认端口解析。 */
    baseUrl?: string;
    /** Alma 适配器覆盖项（超时、重连、缓存上限等）。 */
    alma?: Partial<AlmaAdapterConfig>;
    /** 本机回环入口端口；0 = 系统分配。 */
    port?: number;
    /** 测试注入的 Alma HTTP 客户端。 */
    http?: AlmaHttpClient;
    /** 测试注入的线程事件 socket。 */
    threadSocket?: AlmaSocketLike;
    /** 测试注入的审批 handoff socket。 */
    approvalSocket?: AlmaSocketLike;
    /** 测试注入的提问 handoff socket。 */
    questionSocket?: AlmaSocketLike;
    /** 审批/提问兜底轮询间隔（毫秒）。 */
    pollIntervalMs?: number;
    /** 上传图片的内容寻址目录；省略时只存内存。 */
    attachmentsDir?: string;
    /** 诊断日志。 */
    log?: (message: string) => void;
    /** 时间源；测试可注入固定时钟。 */
    now?: () => number;
}

/** Alma 宿主件：核心应用装配前的网关集合。 */
export interface AlmaHost {
    /** `dsh-remote` 核心配置。 */
    readonly config: RemoteConfig;
    /** Alma 网关集合。 */
    readonly gateways: AlmaGateways;
}

/** 在宿主件之上装配应用时需要的宿主差异。 */
export interface AlmaAssemblyOptions {
    /** 宿主侧手机可达入口的现状；不开入口的宿主返回 null。 */
    hostEntry: () => HostEntry | null;
}

const pluginVersion: string = createRequire(import.meta.url)('../package.json').version;
/**
 * 建立 Alma 宿主件（Alma 网关、journal、物化日志）。
 *
 * @param options - 配置、入口、注入依赖与日志。
 * @returns 宿主件。
 */
export async function openAlmaHost(options: AlmaHostOptions): Promise<AlmaHost> {
    const log = options.log ?? (() => {});
    const databasePath = options.config.databasePath;
    const baseUrl = options.baseUrl ?? resolveAlmaBaseUrl(process.env);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(baseUrl).hostname)) {
        throw new Error('Alma upstream must use loopback');
    }
    if (databasePath !== ':memory:') await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
    const gateways = createAlmaGateways({
        config: { ...options.alma, baseUrl },
        workspaceOptions: options.config,
        ...(options.http === undefined ? {} : { http: options.http }),
        ...(options.threadSocket === undefined ? {} : { threadSocket: options.threadSocket }),
        ...(options.approvalSocket === undefined ? {} : { approvalSocket: options.approvalSocket }),
        ...(options.questionSocket === undefined ? {} : { questionSocket: options.questionSocket }),
        ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
        deliveryPath: databasePath === ':memory:' ? databasePath : databasePath + '.delivery.sqlite',
        ...(options.attachmentsDir !== undefined
            ? { attachmentsDir: options.attachmentsDir }
            : databasePath === ':memory:'
              ? {}
              : { attachmentsDir: join(dirname(databasePath), 'mobile-attachments') }),
        log,
        ...(options.now === undefined ? {} : { now: options.now }),
    });
    return { config: options.config, gateways };
}

/**
 * 在宿主件之上装配宿主无关应用，并登记清理。
 *
 * @param host - Alma 宿主件。
 * @param options - hostEntry 提供者。
 * @returns 已装配的核心应用。
 */
export async function assembleAlmaHost(host: AlmaHost, options: AlmaAssemblyOptions): Promise<CoreApplication> {
    const created = await createApplication({
        config: { ...host.config, liveWorkspaceGrants: true, lanEnabled: false },
        gateways: host.gateways.gateways,
        reconcilePrompt: almaReconcilePrompt(host.gateways.session),
        hostEntry: options.hostEntry,
        pluginName: 'dsh-remote',
        pluginVersion,
        hostFlavor: 'alma',
        hostRuntimeStatus: () => (host.gateways.runtime.connected ? 'connected' : 'recovering'),
        promptDelivery: (id, sid) => host.gateways.session.promptDelivery(id, sid),
        unavailableCapabilities: [...ALMA_UNAVAILABLE_CAPABILITIES],
        lazy: {
            attachmentReader: () => host.gateways.attachments,
            imageUploader: () => host.gateways.attachments,
            uploadLimits: () => host.gateways.attachments.limits,
        },
    });
    host.gateways.session.bindDiagnostics((phase, context, ms) => {
        const failed = ['failed', 'unconfirmed', 'disconnected'].includes(phase);
        created.logs.plugin(
            failed ? 'msg.fail' : phase === 'submit' ? 'msg.send' : 'msg.ack',
            { phase, ms },
            { context, level: failed ? 'warn' : 'info', scope: 'alma' }
        );
    });
    await host.gateways.session.restoreQueued();
    created.registerCleanup(() => host.gateways.close());
    return created;
}

/**
 * 关闭 Alma 宿主件。
 *
 * @param host - Alma 宿主件。
 */
export async function closeAlmaHost(host: AlmaHost): Promise<void> {
    await host.gateways.close();
}

/** The desktop owns the lifetime of the loopback gateway. */
export async function startAlmaHost(options: AlmaHostOptions) {
    const host = await openAlmaHost(options);
    const warm = new AbortController();
    // Start loading the installed profile while the gateway opens its stores and TLS listener.
    void host.gateways.runtime.http.request('GET', '/api/agent-catalog?defaults=1', undefined, warm.signal).catch(() => undefined);
    try {
        return await startGateway({
            config: host.config,
            onClose: async () => warm.abort(),
            port: options.port ?? 0,
            api: {
                ...ALMA_MOBILE_API,
                hello: {
                    access: 'device',
                    async handler(app, rc, request, signal) {
                        const hello = ALMA_MOBILE_API.hello!.handler(app, rc, request, signal);
                        const canCreate = () => {
                            const { scopes } = app.access.current(rc.device);
                            return scopes.includes('read.session') && scopes.includes('control.session');
                        };
                        if (!canCreate()) return hello;
                        // Directory metadata is optional. Only an actual create may wait for the ACP profile.
                        const timeout = AbortSignal.timeout(1500);
                        const defaults = await host.gateways.session
                            .newSessionDefaults(signal ? AbortSignal.any([signal, timeout]) : timeout)
                            .catch(() => undefined);
                        return canCreate() && defaults && hello && typeof hello === 'object' ? { ...hello, new_session: defaults } : hello;
                    },
                },
            },
            ticketRequired: true,
            assemble: hostEntry => assembleAlmaHost(host, { hostEntry }),
            health: async () => {
                const runtime = host.gateways.runtime;
                try {
                    const health = await runtime.http.health(AbortSignal.timeout(500));
                    return {
                        upstream: runtime.connected && health.status === 'ok' ? 'connected' : 'disconnected',
                        deviceId: health.deviceId,
                        instanceId: health.instanceId,
                    };
                } catch {
                    return { upstream: 'disconnected' };
                }
            },
        });
    } catch (error) {
        warm.abort();
        await closeAlmaHost(host);
        throw error;
    }
}

// CLI：直接 `node lib/alma-host.js`（或 ALMA_HOST_RUN=1）时按环境变量起服务。
if (process.env.ALMA_HOST_RUN === '1' || process.argv[1]?.replace(/\\/g, '/').endsWith('alma-host.js')) {
    const databasePath = process.env.ALMA_HOST_DB ?? join(process.cwd(), 'mobile-host-v2', 'host.db');
    const baseUrl = resolveAlmaBaseUrl(process.env);
    const config: RemoteConfig = {
        databasePath,
        desktopName: process.env.DSH_REMOTE_DESKTOP_NAME ?? '',
        pairingTtlMs: 120_000,
        accessTtlMs: 900_000,
        refreshTtlMs: 30 * 86400_000,
        maxQueueBytes: 1024 * 1024,
        maxFrameBytes: 64 * 1024,
        lanEnabled: false,
        lanPort: Number(process.env.DSH_REMOTE_LAN_PORT ?? 0),
        lanTlsEnabled: true,
        lanTlsPort: Number(process.env.DSH_REMOTE_LAN_TLS_PORT ?? 0),
        updateFeedEnabled: true,
        updateFeedDir: process.env.ALMA_MOBILE_UPDATE_DIR || join(homedir(), '.alma', 'mobile-updates', 'android'),
    };
    startAlmaHost({
        config,
        baseUrl,
        port: Number(process.env.ALMA_HOST_PORT ?? 0),
        log: message => console.log(`[alma-host] ${message}`),
    })
        .then(({ port }) => console.log(`alma-host ready: loopback http://127.0.0.1:${port} -> ${baseUrl}`))
        .catch(error => {
            console.error('alma-host failed:', error);
            process.exit(1);
        });
}
