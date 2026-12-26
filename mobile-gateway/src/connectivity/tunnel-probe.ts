/**
 * 公网中继可用性探测：这条路到底通不通？
 *
 * 为什么由桌面自己探：手机不在场时也得能回答「我打开中继了，现在能用吗」。而
 * 唯一诚实的答案是**真的走一遍**——桌面出公网 → frps → frpc → 回到本机 TLS 入口。
 *
 * 探测动作刻意选成和手机完全同构的一步：`GET /dsh-remote/tls/ca`，把取回的证书
 * 按 SHA-256 与本机 CA 比对。
 *   - 拿到且哈希一致 → TCP、TLS、HTTP 路由、隧道转发全通，手机也会通；
 *   - 拿不到 → frpc 没跑、frps 没放通，或者域名解析不了（原因会带出去）；
 *   - 哈希不一致 → 这条路走到了**别的桌面**（配置填错，或被中间人顶替），
 *     这比"连不上"严重得多，必须在界面上说清楚。
 *
 * 使用桌面已持有的 CA 校验证书链、主机名与有效期，再比对公开 CA 内容。
 * 公开 CA 可以被重放，单独比较响应哈希不能证明对端持有桌面私钥。
 *
 * @module connectivity/tunnel-probe
 */

import { request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { isIP } from 'node:net';
import { X509Certificate } from 'node:crypto';

import { LAN_CA_PATH } from '../transport/lan-tls.ts';
import { certificateFingerprint } from '../transport/x509.ts';
import { openThroughProxy, ProxyError } from './outbound-proxy.ts';
import type { TunnelProbe } from '../ui/contract.ts';

/** `/tls/ca` 只该返回一张证书；超过这个体量说明对面不是我们的桌面。 */
export const PROBE_MAX_BYTES = 16 * 1024;

/** 默认超时：够跨洋一次 TLS 握手，又不至于让面板等到用户以为卡死。 */
export const PROBE_TIMEOUT_MS = 4000;

/**
 * 经代理探测的超时。
 *
 * 必须比直连宽松：代理连目标失败时往往要等它自己的 SYN 超时（实测 10s 才回
 * rep=4）。用 4s 就会把「目标端口没人转发」误报成「代理握手超时」，方向全错。
 */
export const PROXY_PROBE_TIMEOUT_MS = 15000;

export interface TunnelProbeOptions {
    /** Application shutdown or configuration change invalidates the entire probe. */
    signal?: AbortSignal;
    /** 派生出的公网地址，如 `https://relay.example.com:8443`。 */
    relay: string;
    /** 本机 CA 证书 DER 的 SHA-256（base64url），即二维码里的 `tls_fp`。 */
    fingerprint: string;
    /** Already trusted desktop CA PEM; missing trust fails closed before I/O. */
    caPem?: string;
    /**
     * frpc 用的出站代理；空串/省略表示直连。
     *
     * 探测必须和 frpc 走同一条路：在必须过代理的网络里，直连探测永远超时，
     * 面板就会把「代理没配」误报成「frps 没放通」。
     */
    proxyUrl?: string;
    /** 超时毫秒；省略用 {@link PROBE_TIMEOUT_MS}。 */
    timeoutMs?: number;
}

/**
 * 探测一次公网中继。
 *
 * 永不抛错：失败是一种正常结果，面板要拿它当状态渲染。
 * @param options - 公网地址、期望指纹与超时。
 * @returns 探测结果（含耗时，便于用户判断"慢"和"不通"）。
 */
export async function probeTunnelRelay(options: TunnelProbeOptions): Promise<TunnelProbe> {
    const relay = options.relay.trim();
    const fingerprint = options.fingerprint.trim();
    if (relay === '') return { state: 'incomplete', detail: '中继已关闭：打开「启用中继」并保存后，测试才会真的走一遍公网入口', checked_at: Date.now() };
    if (fingerprint === '') return { state: 'incomplete', detail: '本机 TLS 入口还没就绪（没有可比的 CA 指纹）', checked_at: Date.now() };
    let url: URL;
    try {
        url = new URL(relay);
    } catch {
        return { state: 'incomplete', detail: `公网地址不合法：${relay}`, checked_at: Date.now() };
    }
    if (url.protocol !== 'https:') return { state: 'incomplete', detail: '公网地址必须是 https', checked_at: Date.now() };
    if (options.caPem === undefined || options.caPem === '') {
        return { state: 'incomplete', detail: '缺少本机可信 CA，不能验证中继 TLS 身份', checked_at: Date.now() };
    }
    const started = Date.now();
    const proxied = options.proxyUrl !== undefined && options.proxyUrl !== '';
    const timeout = options.timeoutMs ?? (proxied ? PROXY_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS);
    const deadline = new AbortController();
    const signal = options.signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, options.signal]);
    const timer = setTimeout(
        /** Share one absolute deadline across dialing, TLS and response bytes. */ () => {
            deadline.abort(
                proxied
                    ? new ProxyError('EPROXY_CONNECT', '整轮探测超时，代理没连上可信桌面入口；检查 frpc/frps 和代理网络')
                    : withCode(new Error('连接超时'), 'ETIMEDOUT')
            );
        },
        timeout
    );
    try {
        signal.throwIfAborted();
        if (certificateFingerprint(new X509Certificate(options.caPem).raw) !== fingerprint) {
            throw withCode(new Error('本机 CA 与预期指纹不符'), 'EPROBE_TRUST');
        }
        const target = new URL(LAN_CA_PATH, url);
        const der = proxied
            ? await fetchCaThroughProxy(target, options.proxyUrl as string, timeout, options.caPem, signal)
            : await fetchCa(target, options.caPem, signal);
        const actual = certificateFingerprint(der);
        const latency = Date.now() - started;
        if (actual !== fingerprint) {
            return {
                state: 'unavailable',
                detail: '指纹不符：这条路连到的不是这台桌面（域名/端口填错了，或被中间人顶替）。不要在这种状态下连接',
                latency_ms: latency,
                checked_at: Date.now(),
            };
        }
        return { state: 'ok', detail: '通', latency_ms: latency, checked_at: Date.now() };
    } catch (error) {
        return {
            state: 'unavailable',
            detail: describe(signal.aborted ? signal.reason : error),
            latency_ms: Date.now() - started,
            checked_at: Date.now(),
        };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 取回 `/tls/ca` 的证书字节（有界）。
 * @param target - 完整 URL。
 * @param caPem - 已固定的桌面 CA。
 * @param signal - 整轮截止或应用关闭时取消网络读取。
 * @returns 证书 DER。
 */
function fetchCa(target: URL, caPem: string, signal: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const request = httpsRequest(
            target,
            {
                method: 'GET',
                ca: caPem,
                rejectUnauthorized: true,
                agent: false,
                signal,
                headers: { accept: 'application/pkix-cert' },
            },
            response => {
                const status = response.statusCode ?? 0;
                if (status !== 200) {
                    response.resume();
                    request.destroy();
                    reject(withCode(new Error(`HTTP ${status}`), 'EPROBE_HTTP'));
                    return;
                }
                const chunks: Buffer[] = [];
                let total = 0;
                response.on('data', (chunk: Buffer) => {
                    total += chunk.length;
                    if (total > PROBE_MAX_BYTES) {
                        request.destroy(withCode(new Error(`响应超过 ${PROBE_MAX_BYTES} 字节`), 'EPROBE_TOO_LARGE'));
                        return;
                    }
                    chunks.push(chunk);
                });
                response.on('end', () => {
                    const body = Buffer.concat(chunks);
                    if (body.length === 0) reject(withCode(new Error('响应是空的'), 'EPROBE_EMPTY'));
                    else resolve(body);
                });
                response.on('error', reject);
            }
        );
        request.on('error', reject);
        request.end();
    });
}

/**
 * 经代理取回 `/tls/ca`：先 CONNECT/SOCKS5 到目标端口，再在同一 socket 上做 TLS。
 *
 * 为什么自己解析这一小段 HTTP：`https.request` 没有「用一条已有 socket」的稳定入口，
 * 而这里只需要一个 `GET` + `content-length` 的响应，几十行比引依赖更划算。
 * @param target - `/tls/ca` 的完整 URL。
 * @param proxyUrl - 已校验的代理地址。
 * @param timeoutMs - 整段超时。
 * @returns 证书 DER。
 */
async function fetchCaThroughProxy(target: URL, proxyUrl: string, timeoutMs: number, caPem: string, signal: AbortSignal): Promise<Buffer> {
    const port = Number(target.port === '' ? 443 : target.port);
    const socket = await openThroughProxy(proxyUrl, { host: target.hostname, port }, timeoutMs, signal);
    if (signal.aborted) {
        socket.destroy();
        signal.throwIfAborted();
    }
    const secure = tlsConnect({
        socket,
        ca: caPem,
        ...(isIP(target.hostname) === 0 ? { servername: target.hostname } : {}),
        rejectUnauthorized: true,
        /** An existing proxy socket has no target host metadata; validate it explicitly. */
        checkServerIdentity: (_host, certificate) => checkServerIdentity(target.hostname, certificate),
    });
    /** TLS over an existing socket needs explicit cancellation ownership. */
    const cancel = (): void => {
        secure.destroy(signal.reason instanceof Error ? signal.reason : new Error('Probe cancelled'));
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
        await new Promise<void>((resolve, reject) => {
            secure.once('secureConnect', resolve);
            secure.once('error', reject);
            secure.once('close', () => reject(withCode(new Error('TLS 连接在握手前关闭'), 'ECONNRESET')));
            if (signal.aborted) {
                cancel();
            }
        });
        secure.write(`GET ${target.pathname}${target.search} HTTP/1.1\r\nHost: ${target.host}\r\nAccept: application/pkix-cert\r\nConnection: close\r\n\r\n`);
        const raw = await readAll(secure);
        const parsed = parseHttpResponse(raw);
        if (parsed.status !== 200) throw withCode(new Error(`HTTP ${parsed.status}`), 'EPROBE_HTTP');
        if (parsed.body.length === 0) throw withCode(new Error('响应是空的'), 'EPROBE_EMPTY');
        return parsed.body;
    } finally {
        signal.removeEventListener('abort', cancel);
        secure.destroy();
    }
}

/**
 * 读完一条响应（有上限）。
 * @param stream - 已建立的数据流。
 * @returns 原始字节。
 */
function readAll(stream: Socket): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        stream.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > PROBE_MAX_BYTES + 4096) {
                stream.destroy(withCode(new Error('响应大得离谱'), 'EPROBE_TOO_LARGE'));
                return;
            }
            chunks.push(chunk);
        });
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
    });
}

/**
 * 最小 HTTP/1.1 响应解析：状态码、`content-length` 与 chunked 两种正文。
 * @param raw - 原始字节。
 * @returns 状态码与正文。
 */
function parseHttpResponse(raw: Buffer): { status: number; body: Buffer } {
    const end = raw.indexOf('\r\n\r\n');
    if (end < 0) throw withCode(new Error('响应头不完整'), 'EPROBE_PROTOCOL');
    const head = raw.subarray(0, end).toString('latin1').split('\r\n');
    const status = Number(/^HTTP\/1\.[01]\s+(\d{3})/u.exec(head[0] ?? '')?.[1] ?? 0);
    const headers = new Map<string, string>();
    for (const line of head.slice(1)) {
        const index = line.indexOf(':');
        if (index < 0) continue;
        headers.set(line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim());
    }
    const rest = raw.subarray(end + 4);
    if ((headers.get('transfer-encoding') ?? '').toLowerCase().includes('chunked')) {
        return { status, body: dechunk(rest) };
    }
    const length = Number(headers.get('content-length') ?? '');
    if (Number.isInteger(length) && length >= 0 && rest.length > length) return { status, body: rest.subarray(0, length) };
    return { status, body: rest };
}

/**
 * 解 chunked 正文。
 * @param raw - chunked 编码的字节。
 * @returns 解码后的正文。
 */
function dechunk(raw: Buffer): Buffer {
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < raw.length) {
        const lineEnd = raw.indexOf('\r\n', offset);
        if (lineEnd < 0) break;
        const size = Number.parseInt(raw.subarray(offset, lineEnd).toString('latin1').split(';', 1)[0] ?? '', 16);
        if (!Number.isFinite(size) || size === 0) break;
        const start = lineEnd + 2;
        chunks.push(raw.subarray(start, start + size));
        offset = start + size + 2;
    }
    return Buffer.concat(chunks);
}

/**
 * 把节点错误翻译成能指导下一步的中文。
 *
 * 「连不上」有三种完全不同的修法（改 DNS / 起 frpc / 放通端口），把它们混成一句话
 * 等于让用户去猜。
 * @param error - 任意异常。
 * @returns 人话描述。
 */
function describe(error: unknown): string {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    switch (code) {
        case 'EPROXY_CONNECT':
            // 这条的 message 已经指明了该去查什么（frpc/frps/防火墙/token），不再补
            // 「检查代理地址」——那句话在目标是问题时会把人带偏。
            return `经代理失败：${error instanceof Error ? error.message : ''}`;
        case 'EPROXY_AUTH':
        case 'EPROXY_PROTOCOL':
        case 'EPROXY_TIMEOUT':
            return `经代理失败：${error instanceof Error ? error.message : ''}（检查「出站代理」填的地址与账号）`;
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
            return '域名解析失败：DNS 里没有这个域名';
        case 'ECONNREFUSED':
            return '远程端口没人监听：frpc 没在跑，或它还在用旧配置（保存后必须重启 frpc，端口/代理/token 才会生效），或 frps 没放通这个端口';
        case 'ECONNRESET':
            return '连接被重置：frps 拒绝了这次转发（检查 token 与 remotePort 冲突）';
        case 'ETIMEDOUT':
        case 'ESOCKETTIMEDOUT':
            return '连接超时：域名能解析，但握手没回来（检查服务器防火墙与 frps 端口）';
        case 'EHOSTUNREACH':
        case 'ENETUNREACH':
            return '网络不可达：本机当前出不了公网';
        case 'EPROBE_HTTP':
            return `对面回的不是证书：${error instanceof Error ? error.message : ''}（端口被别的服务占了？）`;
        case 'EPROBE_TOO_LARGE':
            return '取回的证书大得离谱：这个端口后面不是本机的 TLS 入口';
        case 'EPROBE_EMPTY':
            return '取回的证书是空的：TLS 通了但转发到了错误的后端';
        case 'CERT_HAS_EXPIRED':
        case 'CERT_SIGNATURE_FAILURE':
        case 'CERT_NOT_YET_VALID':
        case 'ERR_TLS_CERT_ALTNAME_INVALID':
        case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
        case 'SELF_SIGNED_CERT_IN_CHAIN':
        case 'DEPTH_ZERO_SELF_SIGNED_CERT':
            return 'TLS 身份验证失败：检查桌面证书有效期、域名与本机 CA 信任';
        default:
            return error instanceof Error ? error.message : String(error);
    }
}

/**
 * 给错误挂上稳定的错误码（Node 的 `code` 是字符串约定的最佳载体）。
 * @param error - 错误对象。
 * @param code - 稳定错误码。
 * @returns 同一个错误对象。
 */
function withCode(error: Error, code: string): Error {
    return Object.assign(error, { code });
}
