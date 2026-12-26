import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { fail, ProtocolError, type AuthenticatedDeviceContext } from '../../protocol/src/index.ts';
import type { CoreApplication, HostEntry, RemoteConfig } from '../core/application.ts';
import { createDeviceTransport } from '../transport/http-front.ts';
import { MOBILE_API, MOBILE_STREAM_METHODS, type MobileRequestContext } from '../transport/mobile-api.ts';

/** The transport is shared. Host-specific gateways remain under integrations/. */
interface GatewayOptions {
    config: RemoteConfig;
    port: number;
    api?: typeof MOBILE_API;
    assemble: (entry: () => HostEntry) => Promise<CoreApplication>;
    health?: () => Promise<Record<string, unknown>>;
    workspace?: () => unknown;
    onClose?: () => Promise<void>;
    ticketRequired: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * 校验请求的 Host 是否为本机回环。
 *
 * @param request - 入站请求。
 * @returns 合法回环 authority；否则 undefined。
 */
function loopbackAuthority(request: IncomingMessage): URL | undefined {
    try {
        const url = new URL(`http://${request.headers.host ?? ''}`);
        return LOOPBACK_HOSTS.has(url.hostname) && url.username === '' && url.password === '' ? url : undefined;
    } catch {
        return undefined;
    }
}

/** Rotate the private control token at startup, before allowing requests. */
async function createOwnerToken(path: string): Promise<string> {
    const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
    if (path !== ':memory:') {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(join(dirname(path), 'owner-token'), token, { mode: 0o600 });
    }
    return token;
}

/**
 * owner 方法的调用方信息（owner 方法不读设备上下文，`device` 一律拒绝）。
 *
 * @param config - 核心配置（提供队列预算）。
 * @param requireOwner - owner 校验回调。
 * @returns 请求上下文。
 */
export function ownerContext(config: RemoteConfig, requireOwner: () => void): MobileRequestContext {
    return {
        get device(): AuthenticatedDeviceContext {
            return fail('UNAUTHORIZED');
        },
        requireOwner,
        maxQueueBytes: config.maxQueueBytes,
    };
}

/** Bind the loopback origin before core starts any TLS proxies. */
export async function startGateway(options: GatewayOptions): Promise<{ port: number; close(): Promise<void> }> {
    const config = options.config;
    const methods = options.api ?? MOBILE_API;
    const tickets = new Map<string, number>();
    const sessions = new Map<string, number>();
    let application: CoreApplication | null = null;
    let apiHandler: ((request: IncomingMessage, response: ServerResponse) => Promise<void> | void) | null = null;
    let upgradeHandler: ((request: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => void) | null = null;
    const ownerToken = await createOwnerToken(config.databasePath);
    let closing: Promise<void> | undefined;
    const portFile = !options.ticketRequired || config.databasePath === ':memory:' ? undefined : join(dirname(config.databasePath), 'host-port');
    let handle: (request: IncomingMessage, response: ServerResponse) => Promise<void> = async (_req, res) => {
        res.writeHead(503).end();
    };
    const server = createServer((req, res) => {
        void handle(req, res).catch(() => {
            if (!res.headersSent) res.writeHead(500);
            res.end();
        });
    });
    /** Stop admission first. Even failed application cleanup must release the socket. */
    function close(): Promise<void> {
        closing ??= (async () => {
            tickets.clear();
            sessions.clear();
            const stopped = new Promise<void>(resolve => server.close(() => resolve()));
            try {
                await application?.close();
            } finally {
                server.closeAllConnections();
                await stopped;
                if (portFile) await unlink(portFile).catch(() => {});
                await options.onClose?.();
            }
        })();
        return closing;
    }
    try {
        server.on('upgrade', (request, socket, head) => {
            if (request.url === '/dsh-remote/remote.mux' && upgradeHandler && !closing) {
                upgradeHandler(request, socket, head);
            } else {
                socket.end();
            }
        });
        server.listen(options.port, '127.0.0.1');
        await once(server, 'listening');
        const httpPort = (server.address() as { port: number }).port;
        const created = await options.assemble(() => ({ protocol: 'http:', host: '127.0.0.1', port: httpPort }));
        application = created;
        const { devices } = created;
        interface SidecarPeer {
            signal: AbortSignal;
            device?: AuthenticatedDeviceContext;
            owner?: boolean;
        }

        const transports: (() => void)[] = [];
        transports.push(
            createDeviceTransport({
                registerHttp: route => {
                    if (route.path === '/dsh-remote/api') apiHandler = route.handler;
                    return () => {
                        apiHandler = null;
                    };
                },
                registerUpgrade: route => {
                    if (route.path === '/dsh-remote/remote.mux') upgradeHandler = route.handler;
                    return () => {
                        upgradeHandler = null;
                    };
                },
                trustFence: request => loopbackAuthority(request) !== undefined,
                admit: request => {
                    const authorization = request.headers.authorization;
                    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return undefined;
                    const token = authorization.slice(7);
                    const device = devices.authenticate(token);
                    if (device !== undefined) {
                        return { signal: device.signal, device, device_id: device.device_id };
                    }
                    if (!request.headers['x-dsh-proxy'] && (token === ownerToken || (sessions.get(token) ?? 0) > Date.now())) {
                        return { signal: new AbortController().signal, owner: true };
                    }
                    return undefined;
                },
                invoke: async ({ method, args, peer, signal }) => dispatch(method, args, peer as SidecarPeer, signal),
                stream: async ({ method, args, peer, signal }) => dispatchStream(method, args, peer as SidecarPeer, signal),
                logging: {
                    logs: created.logs,
                    ...(config.logSlowMs === undefined ? {} : { slowMs: config.logSlowMs }),
                    // Only the authenticated peer may supply device identity for request correlation.
                    deviceIdOf: peer => peer.device_id,
                },
                webSocketModule: (await import('ws')) as never,
                wireError: error => {
                    if (error instanceof ProtocolError) {
                        return { code: 'mobile/error', message: error.message, details: { ...error.details, code: error.code } };
                    }
                    // 非协议错误不把内部消息（可能含路径/上游文本）带给设备。
                    return { code: 'mobile/error', message: 'Remote request failed', details: { code: 'INTERNAL_ERROR' } };
                },
                maxQueueBytes: config.maxQueueBytes,
                streamMethods: MOBILE_STREAM_METHODS,
            })
        );
        for (const dispose of transports) created.registerCleanup(dispose);

        /**
         * 分发一次非流 RPC。
         *
         * @param method - mobile.v1 方法名。
         * @param args - 解析后的参数（含 request）。
         * @param peer - 调用方身份。
         * @param signal - 取消信号。
         * @returns handler 结果。
         */
        const dispatch = function (method: string, args: Record<string, unknown>, peer: SidecarPeer, signal: AbortSignal): Promise<unknown> {
            const entry = Object.hasOwn(methods, method) ? methods[method] : undefined;
            if (entry === undefined || entry.stream === true) return Promise.resolve(fail('FORBIDDEN'));
            const rc = requestContext(entry.access, peer);
            return Promise.resolve(entry.handler(application!, rc, args.request, signal));
        };

        /**
         * 分发一次流式 RPC。
         *
         * @param method - mobile.v1 流方法名。
         * @param args - 参数。
         * @param peer - 调用方身份。
         * @param signal - 取消信号。
         * @returns 异步帧流。
         */
        const dispatchStream = async function* (method: string, args: Record<string, unknown>, peer: SidecarPeer, signal: AbortSignal): AsyncIterable<unknown> {
            const entry = Object.hasOwn(methods, method) ? methods[method] : undefined;
            if (entry === undefined || entry.stream !== true) return fail('FORBIDDEN');
            yield* entry.handler(application!, requestContext(entry.access, peer), args.request, signal) as AsyncIterable<unknown>;
        };

        /**
         * 组装设备/owner 请求上下文。
         *
         * @param access - 方法所需身份。
         * @param peer - 调用方身份。
         * @returns 请求上下文。
         */
        const requestContext = function (access: 'device' | 'owner', peer: SidecarPeer): MobileRequestContext {
            if (access === 'owner')
                return ownerContext(config, () => {
                    if (peer.owner !== true) fail('FORBIDDEN');
                });
            if (peer.device === undefined) fail('UNAUTHORIZED');
            return {
                device: peer.device!,
                requireOwner: () => {
                    if (peer.owner !== true) fail('FORBIDDEN');
                },
                maxQueueBytes: config.maxQueueBytes,
                freshen: () => {
                    if (peer.device !== undefined) devices.current(peer.device);
                },
            };
        };

        // 管理面板（/panel）：只在回环 server 上可达，LAN 代理不转发 /panel。
        const panelHtml = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>dsh-remote · Mobile Gateway</title>
<style>html,body{margin:0;background:#101418;color:#e8eaed;font-family:system-ui,sans-serif}</style>
</head>
<body><div id="root"></div><script type="module" src="/panel/index.js"></script></body>
</html>`;
        let panelScript: Buffer | null = null;
        /**
         * 读取面板脚本资源（打包产物 / 源码直跑两种形态）。
         *
         * @returns 脚本字节；找不到返回 null。
         */
        const panelAsset = async function (): Promise<Buffer | null> {
            if (panelScript !== null) return panelScript;
            const path = import.meta.url.endsWith('.ts') ? '../../dist/lib/panel/index.js' : './panel/index.js';
            try {
                panelScript = await readFile(new URL(path, import.meta.url));
                return panelScript;
            } catch {
                return null;
            }
        };

        /**
         * 处理本机 HTTP 请求。
         *
         * @param request - 请求。
         * @param response - 响应。
         */
        handle = async (request, response) => {
            const pathname = (request.url ?? '').split('?')[0] ?? '';
            if (closing || !application) {
                response.writeHead(503).end();
                return;
            }
            if (pathname === '/panel' || pathname.startsWith('/panel/') || pathname === '/shutdown' || pathname === '/health') {
                const authority = loopbackAuthority(request);
                const origin = request.headers.origin;
                if (
                    request.headers['x-dsh-proxy'] ||
                    authority === undefined ||
                    (origin !== undefined && origin !== authority.origin) ||
                    request.headers['sec-fetch-site'] === 'cross-site'
                ) {
                    response.writeHead(403);
                    response.end();
                    return;
                }
            }
            if (pathname === '/panel' || pathname === '/panel/') {
                response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
                response.end(panelHtml);
                return;
            }
            if (pathname === '/panel/index.js') {
                const asset = await panelAsset();
                if (asset === null) {
                    response.writeHead(503);
                    response.end();
                    return;
                }
                response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
                response.end(asset);
                return;
            }
            const authorization = request.headers.authorization;
            const isOwner = authorization === 'Bearer ' + ownerToken;
            const post = request.method === 'POST';
            response.setHeader('cache-control', 'no-store');
            if (pathname === '/health' && options.health) {
                const upstream = await options.health();
                const transport = created.diagnostics().lan.tls.state;
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(
                    JSON.stringify({
                        ...upstream,
                        status: 'ok',
                        version: created.logBuild.version,
                        tls: transport === 'listening' ? 'ready' : transport === 'starting' ? 'starting' : 'failed',
                    })
                );
                return;
            }
            if (pathname === '/shutdown') {
                if (!post || !isOwner) {
                    response.writeHead(403).end();
                    return;
                }
                response.writeHead(204).end();
                void close().catch(() => {
                    process.exitCode = 1;
                });
                return;
            }
            if (pathname === '/panel/ticket' || pathname === '/panel/session') {
                const now = Date.now();
                for (const map of [tickets, sessions]) {
                    for (const [key, expires] of map) {
                        if (expires <= now) map.delete(key);
                    }
                }
                response.setHeader('content-type', 'application/json');
                if (pathname === '/panel/ticket') {
                    if (!post || !isOwner || tickets.size >= 16) {
                        response.writeHead(403).end();
                        return;
                    }
                    const ticket = randomUUID();
                    tickets.set(ticket, now + 60_000);
                    response.end(JSON.stringify({ ticket }));
                    return;
                }
                let token: string | undefined;
                if (!options.ticketRequired) {
                    token = ownerToken;
                } else if (!isOwner) {
                    const ticket = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
                    if (!post || !tickets.delete(ticket) || sessions.size >= 32) {
                        response.writeHead(403).end();
                        return;
                    }
                    token = randomUUID();
                    sessions.set(token, now + 15 * 60_000);
                }
                response.end(JSON.stringify({ token, endpoint: created.lanEntryAddresses()[0], workspace: options.workspace?.() }));
                return;
            }
            if (pathname === '/dsh-remote/api' || pathname.startsWith('/dsh-remote/api/')) {
                if (apiHandler === null) {
                    response.writeHead(503);
                    response.end();
                    return;
                }
                await apiHandler(request, response);
                return;
            }
            if (pathname === '/dsh-remote' || pathname.startsWith('/dsh-remote/')) {
                if (application === null || application.closed()) {
                    response.writeHead(503);
                    response.end();
                    return;
                }
                if (loopbackAuthority(request) === undefined) {
                    response.writeHead(403);
                    response.end();
                    return;
                }
                await application.serveDeviceRoute(request, response);
                return;
            }
            response.writeHead(404);
            response.end();
        };

        if (portFile) await writeFile(portFile, String(httpPort), { mode: 0o600 });
        return { port: httpPort, close };
    } catch (error) {
        await close().catch(() => {});
        throw error;
    }
}
