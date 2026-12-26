/**
 * 出站代理拨号：HTTP `CONNECT` 与 SOCKS5。
 *
 * 为什么自己写而不是装依赖：这里只需要「建立一条到目标端口的原始 TCP」这一件事，
 * 一个几十行的状态机就够了；装一个代理库会把整条依赖链带进一个本来零依赖的插件。
 *
 * 语义与 frpc 对齐：面板里填的 `transport.proxyURL` 是 frpc 连 frps 用的那条代理，
 * 「测试」也走同一条——否则用户在必须过代理的网络里，面板永远只会回「连接超时」，
 * 而真正的原因（没走代理）根本显示不出来。
 *
 * @module connectivity/outbound-proxy
 */

import { connect as netConnect, type Socket } from 'node:net';

/** 代理阶段失败的稳定错误码（挂在 error.code 上，和 Node 的 errno 同一套用法）。 */
export type ProxyFailureCode = 'EPROXY_CONNECT' | 'EPROXY_AUTH' | 'EPROXY_PROTOCOL' | 'EPROXY_TIMEOUT';

/** 带稳定错误码的错误。 */
export class ProxyError extends Error {
    readonly code: ProxyFailureCode;

    /**
     * @param code - 稳定错误码。
     * @param message - 给人看的原因。
     */
    constructor(code: ProxyFailureCode, message: string) {
        super(message);
        this.code = code;
    }
}

/** 代理握手期间的单次读取上限：再长说明对面不是我们认识的那个代理。 */
const MAX_HANDSHAKE_BYTES = 16 * 1024;

/**
 * 通过代理建立一条到 `target` 的 TCP 连接。
 *
 * 返回的 socket 已经是一条**到目标端口**的裸 TCP（HTTP CONNECT 或 SOCKS5 之后），
 * 调用方再在外面套 TLS 即可。
 * @param proxyUrl - 已校验的代理地址（`http://` 或 `socks5://`，可带 `user:pass@`）。
 * @param target - 目标主机与端口（公网中继的域名与远程端口）。
 * @param timeoutMs - 「代理→目标」这一段的超时（不含连代理本身）。
 * @returns 已连通的 socket。
 */
export async function openThroughProxy(proxyUrl: string, target: { host: string; port: number }, timeoutMs: number, signal?: AbortSignal): Promise<Socket> {
    signal?.throwIfAborted();
    const proxy = new URL(proxyUrl);
    const proxyPort = proxy.port === '' ? (proxy.protocol === 'http:' ? 80 : 1080) : Number(proxy.port);
    // 连代理自身单独用 5s：这一段失败是「地址/网络不对」，和中继无关。
    const socket = await dial(proxy.hostname, proxyPort, Math.min(timeoutMs, 5000), `${proxy.protocol}//${proxy.host}`, signal);
    /** Abort pending proxy negotiation and let its existing close handler reject. */
    const cancel = (): void => {
        socket.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Proxy connection cancelled'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
    // 这一段的失败含义完全不同：代理接受了我们，但它连不到目标。生产环境里最常见的是
    // frps 没开这个远程端口（frpc 没连上），或者云防火墙没放通——文案必须指向那里，
    // 而不是让用户去改代理地址。
    const deadline = setTimeout(
        () =>
            socket.destroy(
                new ProxyError(
                    'EPROXY_CONNECT',
                    `代理已接受连接，但 ${Math.round(timeoutMs / 1000)} 秒内没连上 ${target.host}:${target.port}` +
                        '——多半是 frpc 没连上 frps（或用了别的 remotePort），也可能是云防火墙没放通；' +
                        'frps 若配了 auth.token，面板里的「认证 token」必须是同一个。' +
                        'frpc 日志里若已经有「start proxy success」，那就是服务器防火墙 / 云安全组没放通这个端口'
                )
            ),
        timeoutMs
    );
    try {
        signal?.throwIfAborted();
        if (proxy.protocol === 'http:') await httpConnect(socket, proxy, target);
        else await socks5Connect(socket, proxy, target);
        return socket;
    } catch (error) {
        socket.destroy();
        throw error;
    } finally {
        clearTimeout(deadline);
        signal?.removeEventListener('abort', cancel);
    }
}

/**
 * 连代理自身。
 * @param host - 代理主机。
 * @param port - 代理端口。
 * @param timeoutMs - 超时。
 * @param proxyUrl - 原始地址（错误文案用）。
 * @returns 已连通的 socket。
 */
function dial(host: string, port: number, timeoutMs: number, proxyUrl: string, signal?: AbortSignal): Promise<Socket> {
    return new Promise((resolve, reject) => {
        const socket = netConnect({ host, port, ...(signal === undefined ? {} : { signal }) });
        const fail = (error: Error): void => {
            socket.destroy();
            reject(error);
        };
        socket.setTimeout(timeoutMs, () => fail(new ProxyError('EPROXY_TIMEOUT', `连代理超时：${proxyUrl}`)));
        // 这里的失败是「连不上代理」，不是「中继端口没人监听」——两者的修法完全不同，
        // 混成一句话会让用户去查 frps 的防火墙。
        socket.once('error', (error: NodeJS.ErrnoException) =>
            fail(new ProxyError(error.code === 'ETIMEDOUT' ? 'EPROXY_TIMEOUT' : 'EPROXY_CONNECT', `连不上代理 ${proxyUrl}：${error.code ?? error.message}`))
        );
        socket.once('connect', () => {
            socket.setTimeout(0);
            socket.removeAllListeners('error');
            resolve(socket);
        });
    });
}

/**
 * HTTP 代理：发 `CONNECT`，等 200。
 * @param socket - 到代理的 socket。
 * @param proxy - 代理地址。
 * @param target - 目标主机与端口。
 */
function httpConnect(socket: Socket, proxy: URL, target: { host: string; port: number }): Promise<void> {
    return new Promise((resolve, reject) => {
        const authority = `${target.host}:${target.port}`;
        const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
        if (proxy.username !== '') {
            const pair = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
            lines.push(`Proxy-Authorization: Basic ${Buffer.from(pair, 'utf8').toString('base64')}`);
        }
        lines.push('', '');
        socket.write(lines.join('\r\n'));

        let buffer = Buffer.alloc(0);
        const done = (): void => {
            socket.removeListener('data', onData);
            socket.removeListener('error', onError);
            socket.removeListener('close', onClose);
        };
        const onError = (error: Error): void => {
            done();
            reject(error);
        };
        const onClose = (): void => {
            done();
            reject(new ProxyError('EPROXY_PROTOCOL', '代理在完成 CONNECT 之前关闭了连接'));
        };
        const onData = (chunk: Buffer): void => {
            buffer = Buffer.concat([buffer, chunk]);
            if (buffer.length > MAX_HANDSHAKE_BYTES) return onError(new ProxyError('EPROXY_PROTOCOL', '代理的 CONNECT 响应大得离谱'));
            const end = buffer.indexOf('\r\n\r\n');
            if (end < 0) return;
            const head = buffer.subarray(0, end).toString('latin1');
            const status = Number(/^HTTP\/1\.[01]\s+(\d{3})/u.exec(head)?.[1] ?? 0);
            const rest = buffer.subarray(end + 4);
            done();
            if (status !== 200) {
                reject(
                    new ProxyError(
                        status === 407 ? 'EPROXY_AUTH' : 'EPROXY_CONNECT',
                        status === 407 ? '代理要求认证（407）：在代理地址里填上 user:password' : `代理拒绝 CONNECT（HTTP ${status || '未知'}）`
                    )
                );
                return;
            }
            // CONNECT 之后剩下的字节属于隧道本身，必须还回去，否则 TLS 握手会丢数据。
            if (rest.length > 0) socket.unshift(rest);
            resolve();
        };
        socket.on('data', onData);
        socket.once('error', onError);
        socket.once('close', onClose);
    });
}

/**
 * SOCKS5 握手（RFC 1928 + 可选的 RFC 1929 账号密码认证）。
 * @param socket - 到代理的 socket。
 * @param proxy - 代理地址。
 * @param target - 目标主机与端口。
 */
async function socks5Connect(socket: Socket, proxy: URL, target: { host: string; port: number }): Promise<void> {
    const reader = new Reader(socket);
    const user = decodeURIComponent(proxy.username);
    const password = decodeURIComponent(proxy.password);
    socket.write(Buffer.from([0x05, user === '' ? 1 : 2, 0x00, ...(user === '' ? [] : [0x02])]));
    const greeting = await reader.read(2);
    if (greeting[0] !== 0x05) throw new ProxyError('EPROXY_PROTOCOL', 'SOCKS5 代理回了错误的版本号');
    if (greeting[1] === 0x02) {
        if (user === '') throw new ProxyError('EPROXY_AUTH', 'SOCKS5 代理要求账号密码：在代理地址里填上 user:password');
        const userName = Buffer.from(user, 'utf8');
        const passWord = Buffer.from(password, 'utf8');
        socket.write(Buffer.concat([Buffer.from([0x01, userName.length]), userName, Buffer.from([passWord.length]), passWord]));
        const reply = await reader.read(2);
        if (reply[1] !== 0x00) throw new ProxyError('EPROXY_AUTH', 'SOCKS5 认证失败：代理账号或密码不对');
    } else if (greeting[1] !== 0x00) {
        throw new ProxyError('EPROXY_AUTH', 'SOCKS5 代理不接受免认证，也不接受账号密码认证');
    }
    const host = Buffer.from(target.host, 'utf8');
    const port = Buffer.from([(target.port >> 8) & 0xff, target.port & 0xff]);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]), host, port]));
    const reply = await reader.read(4);
    if (reply[0] !== 0x05) throw new ProxyError('EPROXY_PROTOCOL', 'SOCKS5 代理回了错误的版本号');
    if (reply[1] !== 0x00) throw new ProxyError('EPROXY_CONNECT', socks5Reason(reply[1], target));
    // 跳过 BND.ADDR 与 BND.PORT（reply[3] 是地址类型）。
    const addressLength = reply[3] === 0x01 ? 4 : reply[3] === 0x04 ? 16 : ((await reader.read(1))[0] ?? 0);
    await reader.read(addressLength + 2);
}

/**
 * SOCKS5 的 rep 码翻译成人话。
 *
 * rep=4/5 在生产里几乎只有一个原因：frps 那边没有这个远程端口（frpc 没连上，或
 * frps 的 allowPorts 不放行），也可能是云防火墙没放通。所以这两条直接把「下一步
 * 去查什么」写出来，而不是只回一句「主机不可达」。
 * @param code - rep 字节。
 * @param target - 目标主机与端口。
 * @returns 原因。
 */
function socks5Reason(code: number, target: { host: string; port: number }): string {
    const relayHint =
        `代理连不上 ${target.host}:${target.port}：这个远程端口现在没人转发` +
        '——frpc 没连上 frps（或用了别的 remotePort），也可能是云防火墙没放通；' +
        'frps 若配了 auth.token，面板里的「认证 token」必须是同一个。' +
        'frpc 日志里若已经有「start proxy success」，那就是服务器防火墙 / 云安全组没放通这个端口';
    switch (code) {
        case 0x02:
            return 'SOCKS5 代理按规则拒绝（rep=2）';
        case 0x03:
            return 'SOCKS5 代理连不上目标网络（rep=3）';
        case 0x04:
            return `主机不可达（rep=4）：${relayHint}`;
        case 0x05:
            return `连接被拒（rep=5）：${relayHint}`;
        case 0x06:
            return 'SOCKS5 代理连不上目标（TTL 过期）';
        case 0x07:
            return 'SOCKS5 代理不支持 CONNECT 命令';
        case 0x08:
            return 'SOCKS5 代理不支持这种地址类型';
        default:
            return `SOCKS5 代理返回失败（rep=${code}）`;
    }
}

/** 在 socket 上按「读满 n 字节」消费数据的小工具。 */
class Reader {
    #buffer: Buffer = Buffer.alloc(0);
    #waiting: (() => void) | null = null;
    #failure: Error | null = null;

    /**
     * @param socket - 已连通的 socket。
     */
    constructor(socket: Socket) {
        socket.on('data', (chunk: Buffer) => {
            this.#buffer = Buffer.concat([this.#buffer, chunk]);
            this.#wake();
        });
        socket.on('error', (error: Error) => {
            this.#failure = error;
            this.#wake();
        });
        socket.on('close', () => {
            this.#failure = this.#failure ?? new ProxyError('EPROXY_PROTOCOL', 'SOCKS5 代理提前关闭了连接');
            this.#wake();
        });
    }

    /**
     * 读满 n 字节。
     * @param size - 需要的字节数。
     * @returns 读到的字节。
     */
    async read(size: number): Promise<Buffer> {
        while (this.#buffer.length < size) {
            if (this.#failure !== null) throw this.#failure;
            await new Promise<void>(resolve => {
                this.#waiting = resolve;
            });
        }
        const value = this.#buffer.subarray(0, size);
        this.#buffer = this.#buffer.subarray(size);
        return value;
    }

    /** 唤醒等待中的读取。 */
    #wake(): void {
        const waiting = this.#waiting;
        this.#waiting = null;
        waiting?.();
    }
}
