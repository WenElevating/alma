/**
 * LAN entry for the phone: a reverse proxy that exposes **only** the
 * `/dsh-remote/` surface on `0.0.0.0` while DSH itself stays on loopback.
 *
 * Why a proxy instead of a second mount of the device routes: the Host owns
 * authentication, rate limiting and stream state; forwarding bytes keeps one
 * implementation of each. The proxy never adds an auth branch — it rewrites
 * `Host` to loopback (the upstream browser-trust fence accepts loopback and
 * rejects any other authority) and strips `cookie`/`origin`, so a LAN client
 * cannot reach the owner session through it.
 *
 * Paths are allow-listed by prefix; everything else is 404. The multiplex
 * WebSocket is tunnelled as raw bytes after the same allow-list check.
 *
 * @module dsh-remote/transport/lan-proxy
 */

import { connect } from 'node:net';
import {
    createServer,
    request as httpRequest,
    type ClientRequest,
    type IncomingHttpHeaders,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import type { Socket } from 'node:net';

import { LAN_CA_PATH } from './lan-tls.ts';

/** Every proxied path must start with this prefix. */
export const LAN_PREFIX = '/dsh-remote/';
/** The only upgrade path the proxy forwards. */
export const LAN_MUX_PATH = '/dsh-remote/remote.mux';

/** Proxy lifecycle as the diagnostics envelope reports it. */
export type LanState = 'starting' | 'listening' | 'disabled' | 'failed';

/** One running (or refused) LAN entry. */
export interface LanProxy {
    /** `listening` once bound, otherwise the reason it is not. */
    readonly state: LanState;
    /** Bound port (the OS-assigned value when the config asked for 0). */
    readonly port?: number;
    /** Port requested at startup, before any automatic saved-port fallback. */
    readonly requestedPort: number;
    /** `<scheme>://<lan-ip>:<port>` for every private IPv4 interface. */
    readonly addresses: readonly string[];
    /** 是否走 TLS（地址前缀为 https）。 */
    readonly secure: boolean;
    /** 公开的 CA 证书（启用 TLS 时，手机从 {@link LAN_CA_PATH} 取回）。 */
    readonly caDer?: Buffer;
    /** Why the entry is `failed`, or why it is `disabled`. */
    readonly reason?: string;
    /** Stop listening and drop in-flight tunnels. */
    close(): Promise<void>;
}

/** Inputs for {@link startLanProxy}. */
export interface LanProxyOptions {
    /** Cancel an obsolete opening before it can publish its listener. */
    readonly signal?: AbortSignal;
    /** Loopback origin of the DSH web server (`http://127.0.0.1:51345`). */
    readonly upstreamOrigin: string;
    /** Port to bind; `0` asks the OS. */
    readonly port?: number;
    /** Only saved automatically allocated ports may fall back to a new port. */
    readonly allowPortFallback?: boolean;
    /**
     * 提供则用 TLS 监听（证书由桌面本地 CA 签发）。
     * 手机入口从明文 HTTP 切到 HTTPS 由这里决定，上游仍是回环明文。
     */
    readonly tls?: {
        readonly cert: string;
        readonly key: string;
        /** Recheck leaf validity and SANs; return material for new TLS handshakes. */
        readonly renew?: () => { readonly cert: string; readonly key: string };
        /** Surface renewal failures without throwing from a maintenance timer. */
        readonly onRenewalError?: (error: unknown) => void;
    };
    /** 启用 TLS 时一并暴露公开 CA（免凭据，只有公钥材料）。 */
    readonly caDer?: Buffer;
}

/** Private IPv4 addresses of this machine (10/8, 172.16/12, 192.168/16). */
export function privateIpv4Addresses(): string[] {
    const found: string[] = [];
    for (const entries of Object.values(networkInterfaces())) {
        for (const entry of entries ?? []) {
            if (entry.family !== 'IPv4' || entry.internal) continue;
            const [a, b] = entry.address.split('.').map(Number);
            if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) found.push(entry.address);
        }
    }
    return found;
}

/** Headers safe to forward: Host is rewritten, credentials are dropped. */
function forwardedHeaders(headers: IncomingHttpHeaders, upstreamHost: string): IncomingHttpHeaders {
    const next: IncomingHttpHeaders = {};
    for (const [name, value] of Object.entries(headers)) {
        const key = name.toLowerCase();
        // A LAN client must not inherit the desktop browser session, and the
        // upstream fence decides trust from Host alone.
        if (
            key === 'host' ||
            key === 'cookie' ||
            key === 'origin' ||
            key === 'referer' ||
            key === 'forwarded' ||
            key.startsWith('x-forwarded-') ||
            key === 'x-real-ip'
        ) {
            continue;
        }
        next[name] = value;
    }
    next.host = upstreamHost;
    next['x-dsh-proxy'] = '1';
    return next;
}

/** `http://192.168.1.12:51345`（或 https）for every private interface the proxy serves. */
function addressesOf(port: number, scheme: 'http' | 'https'): string[] {
    return privateIpv4Addresses().map(address => `${scheme}://${address}:${port}`);
}

/**
 * Bind and start forwarding. Rejects when the listener cannot bind (port in
 * use, permission denied); the caller decides how to report it.
 * @param options - upstream origin and requested port.
 */
export async function startLanProxy(options: LanProxyOptions): Promise<LanProxy> {
    options.signal?.throwIfAborted();
    const upstream = new URL(options.upstreamOrigin);
    const upstreamPort = Number(upstream.port === '' ? (upstream.protocol === 'https:' ? 443 : 80) : upstream.port);
    const upstreamHost = `127.0.0.1:${upstreamPort}`;
    const tunnels = new Set<Socket>();
    // Track inbound sockets too: `server.close()` waits for them, so a keep-alive
    // or upgraded client would otherwise keep the port open past shutdown.
    const connections = new Set<Socket>();
    // 在途 HTTP 转发与已收到的上游响应：代理拥有它们的生命周期。下游断开或
    // `proxy.close()` 必须一起销毁，否则长流（sync/follow）会在上游留下 socket
    // 与 Peer/同步任务，直到上游自己结束才释放（审查 R15）。
    const forwards = new Set<ClientRequest>();
    const upstreamResponses = new Set<IncomingMessage>();
    /** forward → 它当前的上游响应；下游断开时两者都要销毁。 */
    const upstreamOf = new WeakMap<ClientRequest, IncomingMessage>();
    let closed = false;

    /** 请求处理器：公开 CA 证书 → 前缀白名单 → 回环上游转发。 */
    const handler = (request: IncomingMessage, response: ServerResponse): void => {
        if (closed) {
            response.writeHead(404);
            response.end();
            return;
        }
        const pathname = (request.url ?? '').split('?')[0] ?? '';
        // 手机在信任建立之前只能拿公开的 CA 证书：唯一免凭据的响应，只有公钥材料。
        if (options.caDer !== undefined && request.method === 'GET' && pathname === LAN_CA_PATH) {
            response.writeHead(200, {
                'content-type': 'application/pkix-cert',
                'content-length': String(options.caDer.length),
                'cache-control': 'no-store',
            });
            response.end(options.caDer);
            return;
        }
        // Keep routing independent of URL normalization in the upstream framework.
        if (!pathname.startsWith(LAN_PREFIX) || /(?:^|\/)(?:\.|\.\.)(?:\/|$)|\\|%(?:25|2e|2f|5c|00)/iu.test(pathname)) {
            response.writeHead(404).end();
            return;
        }
        const forward = httpRequest({
            host: '127.0.0.1',
            port: upstreamPort,
            method: request.method,
            path: request.url,
            headers: forwardedHeaders(request.headers, upstreamHost),
        });
        forwards.add(forward);
        forward.once('close', () => forwards.delete(forward));
        /** 销毁这次转发的上游 request 与 upstream response（幂等）。 */
        const release = (): void => {
            const upstreamResponse = upstreamOf.get(forward);
            if (upstreamResponse !== undefined && !upstreamResponse.destroyed) upstreamResponse.destroy();
            upstreamOf.delete(forward);
            forwards.delete(forward);
            if (!forward.destroyed) forward.destroy();
        };
        // 下游已经断开/关闭时写响应只能是尽力而为：写失败是预期路径，不能变成未处理 'error'。
        const failDownstream = (): void => {
            if (response.destroyed) return;
            if (!response.headersSent) response.writeHead(502);
            response.end();
        };
        forward.on('error', failDownstream);
        forward.on('response', upstreamResponse => {
            upstreamResponses.add(upstreamResponse);
            upstreamOf.set(forward, upstreamResponse);
            upstreamResponse.once('close', () => {
                upstreamResponses.delete(upstreamResponse);
                upstreamOf.delete(forward);
            });
            // 下游断开导致上游 socket 被销毁时，上游流以 aborted/error 收尾；
            // 必须消费掉，否则这里就是未处理的 'error'。
            upstreamResponse.on('error', () => {
                if (!response.destroyed) response.destroy();
            });
            upstreamResponse.on('aborted', () => {
                if (!response.destroyed) response.destroy();
            });
            response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
            upstreamResponse.pipe(response);
        });
        // 下游 aborted/close（手机取消、断网或 proxy.close()）：立即释放上游。
        request.once('aborted', release);
        request.on('error', release);
        response.once('close', () => {
            if (!response.writableEnded) release();
        });
        response.on('error', () => {
            /* 下游写失败：连接已断，无需再处理 */
        });
        request.pipe(forward);
    };

    const server: Server = (
        options.tls === undefined ? createServer(handler) : createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, handler)
    ) as Server;

    server.on('connection', socket => {
        connections.add(socket);
        socket.on('close', () => connections.delete(socket));
    });

    server.on('upgrade', (request, socket: Socket, head) => {
        if (closed || request.url !== LAN_MUX_PATH) {
            socket.destroy();
            return;
        }
        const target = connect(upstreamPort, '127.0.0.1', () => {
            if (closed || socket.destroyed) {
                target.destroy();
                return;
            }
            const lines = [`GET ${request.url} HTTP/1.1`, `Host: ${upstreamHost}`];
            for (const [name, value] of Object.entries(forwardedHeaders(request.headers, upstreamHost))) {
                if (name.toLowerCase() === 'host' || value === undefined) continue;
                for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
            }
            target.write(`${lines.join('\r\n')}\r\n\r\n`);
            if (head.length > 0) target.write(head);
            socket.pipe(target).pipe(socket);
        });
        // Own a connecting tunnel immediately: close may happen before connect fires.
        tunnels.add(target);
        target.on('error', () => socket.destroy());
        target.on('close', () => tunnels.delete(target));
        socket.on('error', () => target.destroy());
        // 下游关闭/半关闭时必须销毁上游：只 end() 会让 Host 侧的 mux 订阅一直挂着
        // （手机断网、切前台后台、杀进程都属于这条路径），直到 Host 自己结束为止。
        socket.on('close', () => target.destroy());
        socket.on('end', () => target.destroy());
    });

    /** Bind the configured port; only automatic saved preferences may move. */
    const bind = (requested: number): Promise<number> =>
        new Promise<number>((resolve, reject) => {
            const onError = (error: NodeJS.ErrnoException): void => {
                server.off('listening', onListening);
                reject(error);
            };
            const onListening = (): void => {
                server.off('error', onError);
                const address = server.address();
                if (address === null || typeof address === 'string') {
                    reject(new Error('lan proxy has no port'));
                    return;
                }
                resolve(address.port);
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(requested, '0.0.0.0');
        });
    let port: number;
    try {
        port = await bind(options.port ?? 0);
    } catch (error) {
        if (options.allowPortFallback !== true || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
            throw error;
        }
        options.signal?.throwIfAborted();
        port = await bind(0);
    }
    if (options.signal?.aborted) {
        await new Promise<void>(resolve => {
            server.close(() => resolve());
        });
        options.signal.throwIfAborted();
    }

    /** Update the TLS context without dropping established streams or identity. */
    const renewal =
        options.tls?.renew === undefined
            ? undefined
            : setInterval(
                  () => {
                      if (closed) {
                          return;
                      }
                      try {
                          const material = options.tls?.renew?.();
                          if (material !== undefined) {
                              const secureServer = server as HttpsServer;
                              secureServer.setSecureContext(material);
                          }
                      } catch (error) {
                          options.tls?.onRenewalError?.(error);
                      }
                  },
                  24 * 60 * 60 * 1000
              );
    renewal?.unref();

    let closing: Promise<void> | undefined;
    /** Release maintenance, requests, upstream streams, tunnels and listener once. */
    const close = (): Promise<void> => {
        if (closing !== undefined) {
            return closing;
        }
        closed = true;
        clearInterval(renewal);
        // 先释放 HTTP 转发：下游连接稍后销毁，但 destroy 顺序不保证事件先到，
        // 因此显式销毁每个在途 forward 与其上游响应。
        for (const forward of forwards) {
            const upstreamResponse = upstreamOf.get(forward);
            if (upstreamResponse !== undefined && !upstreamResponse.destroyed) upstreamResponse.destroy();
            if (!forward.destroyed) forward.destroy();
        }
        forwards.clear();
        for (const upstreamResponse of upstreamResponses) if (!upstreamResponse.destroyed) upstreamResponse.destroy();
        upstreamResponses.clear();
        for (const connection of connections) connection.destroy();
        connections.clear();
        for (const tunnel of tunnels) tunnel.destroy();
        tunnels.clear();
        closing = new Promise<void>(
            /** Settle only after the listener closes or reclamation expires. */ (resolve, reject) => {
                const deadline = setTimeout(
                    /** Force the remaining HTTP resources and report failure. */ () => {
                        server.closeAllConnections();
                        reject(new Error('LAN proxy shutdown deadline exceeded'));
                    },
                    5000
                );
                server.close(
                    /** Preserve listener errors instead of falsely reporting clean shutdown. */ error => {
                        clearTimeout(deadline);
                        if (error !== undefined) {
                            reject(error);
                        } else {
                            resolve();
                        }
                    }
                );
            }
        );
        return closing;
    };

    return Object.freeze({
        state: 'listening' as const,
        port,
        requestedPort: options.port ?? 0,
        addresses: addressesOf(port, options.tls === undefined ? 'http' : 'https'),
        secure: options.tls !== undefined,
        ...(options.caDer === undefined ? {} : { caDer: options.caDer }),
        close,
    });
}
