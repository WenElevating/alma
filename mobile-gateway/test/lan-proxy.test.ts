/**
 * LAN 入口（只转发 /dsh-remote/ 的反向代理）行为锁定：
 * 暴露面、Host 改写、凭据剥离、升级隧道、端口分配与关闭。
 *
 * 这里刻意用 `node:http` + `agent: false` 而不是 fetch：测试进程必须能自己退出，
 * 不能被 undici 的连接池挂住。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { startLanProxy, LAN_PREFIX, LAN_MUX_PATH } from '../src/transport/lan-proxy.ts';

interface Seen {
    method: string;
    url: string;
    host: string | undefined;
    cookie: string | undefined;
    origin: string | undefined;
    authorization?: string | undefined;
}

interface Upstream {
    origin: string;
    seen: Seen[];
    close(): Promise<void>;
}

/** 上游桩：记录收到的请求，`/dsh-remote/ok` 回 200，mux 路径完成 101 + echo。 */
async function stubUpstream(): Promise<Upstream> {
    const seen: Seen[] = [];
    const sockets = new Set<Socket>();
    const server: Server = createHttpServer((req: IncomingMessage, res) => {
        seen.push({
            method: req.method ?? '',
            url: req.url ?? '',
            host: req.headers.host,
            cookie: req.headers.cookie,
            origin: req.headers.origin,
            authorization: req.headers.authorization,
        });
        if (req.url === '/dsh-remote/ok') {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
            return;
        }
        // 更新分发走同一个前缀；这里只证明它被转发到了上游。
        if ((req.url ?? '').startsWith('/dsh-remote/updates/')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"ok":true}');
            return;
        }
        res.writeHead(404);
        res.end();
    });
    server.on('connection', socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    server.on('upgrade', (req, socket: Socket) => {
        seen.push({ method: 'UPGRADE', url: req.url ?? '', host: req.headers.host, cookie: req.headers.cookie, origin: req.headers.origin });
        if (req.url !== LAN_MUX_PATH) {
            socket.destroy();
            return;
        }
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        socket.on('data', chunk => socket.write(chunk));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address !== null && typeof address !== 'string');
    return {
        origin: `http://127.0.0.1:${address.port}`,
        seen,
        close: async () => {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>(resolve => {
                server.close(() => resolve());
            });
        },
    };
}

/** 一次性 GET：不保留连接。 */
function get(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const request = httpRequest({ host: '127.0.0.1', port, path, headers, agent: false }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => {
                body += chunk;
            });
            response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
        });
        request.on('error', reject);
        request.end();
    });
}

/** 等条件成立（短轮询）：socket/流销毁是异步收尾，不能只看一次。 */
async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
        if (Date.now() > deadline) throw new Error('waitFor timeout');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

/** 长流上游桩：写出首帧后保持连接（模拟 sync/follow），并记录响应与 socket。 */
async function holdingUpstream(): Promise<{
    origin: string;
    response: () => ServerResponse | undefined;
    sockets: () => number;
    close: () => Promise<void>;
}> {
    let held: ServerResponse | undefined;
    const sockets = new Set<Socket>();
    const server: Server = createHttpServer((_request, response) => {
        held = response;
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.write('first frame\n');
    });
    server.on('connection', socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address !== null && typeof address !== 'string');
    return {
        origin: `http://127.0.0.1:${address.port}`,
        response: () => held,
        sockets: () => sockets.size,
        close: async () => {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>(resolve => {
                server.close(() => resolve());
            });
        },
    };
}

/** 发一次 Upgrade 请求，拿到响应头就断开。 */
function upgrade(port: number, path: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => {
            socket.write(`GET ${path} HTTP/1.1\r\nHost: 192.168.1.5:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
        });
        let received = '';
        const finish = (): void => {
            socket.destroy();
            resolve(received);
        };
        socket.on('data', chunk => {
            received += chunk.toString('utf8');
            if (received.includes('\r\n\r\n')) finish();
        });
        socket.on('error', finish);
        socket.on('close', () => resolve(received));
        setTimeout(() => {
            socket.destroy();
            reject(new Error('upgrade timeout'));
        }, 2_000).unref();
    });
}

test('只放行 /dsh-remote/ 前缀，并改写 Host、剥离 cookie/origin', async () => {
    const upstream = await stubUpstream();
    const proxy = await startLanProxy({ upstreamOrigin: upstream.origin });
    try {
        assert.equal(proxy.state, 'listening');
        assert.ok((proxy.port ?? 0) > 0, 'port=0 时应回填真实端口');

        const allowed = await get(proxy.port ?? 0, `${LAN_PREFIX}ok`, { cookie: 'dsh_session=secret', origin: 'http://evil.example' });
        assert.equal(allowed.status, 200);
        assert.equal(allowed.body, 'ok');
        const forwarded = upstream.seen.at(-1);
        assert.equal(forwarded?.host, new URL(upstream.origin).host, 'Host 必须改写成回环上游');
        assert.equal(forwarded?.cookie, undefined, 'cookie 不能过代理');
        assert.equal(forwarded?.origin, undefined, 'origin 不能过代理');

        const blocked = await get(proxy.port ?? 0, '/api/session', { cookie: 'dsh_session=secret' });
        assert.equal(blocked.status, 404);
        assert.equal(upstream.seen.filter(item => item.url === '/api/session').length, 0, '非 /dsh-remote/ 不得触达上游');
    } finally {
        await proxy.close();
        await upstream.close();
    }
});

test('更新分发路径走同一前缀转发，且设备 Bearer 原样送达上游', async () => {
    const upstream = await stubUpstream();
    const proxy = await startLanProxy({ upstreamOrigin: upstream.origin });
    try {
        const response = await get(proxy.port ?? 0, '/dsh-remote/updates/android/stable/manifest.json', {
            authorization: 'Bearer device-token',
            cookie: 'dsh_session=secret',
        });
        assert.equal(response.status, 200, '更新分发必须能被局域网入口转发');
        const forwarded = upstream.seen.at(-1);
        assert.equal(forwarded?.url, '/dsh-remote/updates/android/stable/manifest.json');
        assert.equal(forwarded?.authorization, 'Bearer device-token', '设备令牌不能丢');
        assert.equal(forwarded?.cookie, undefined, 'owner cookie 仍不得过代理');
    } finally {
        await proxy.close();
        await upstream.close();
    }
});

test('WebSocket 升级只隧道 remote.mux，其它路径直接断开', async () => {
    const upstream = await stubUpstream();
    const proxy = await startLanProxy({ upstreamOrigin: upstream.origin });
    try {
        const forwarded = await upgrade(proxy.port ?? 0, LAN_MUX_PATH);
        assert.match(forwarded, /101 Switching Protocols/);
        assert.equal(upstream.seen.at(-1)?.cookie, undefined);

        const refused = await upgrade(proxy.port ?? 0, '/dsh-remote/other');
        assert.ok(!refused.includes('101'), '非 mux 路径不得建立隧道');
    } finally {
        await proxy.close();
        await upstream.close();
    }
});

test('关闭后不再监听', async () => {
    const upstream = await stubUpstream();
    const proxy = await startLanProxy({ upstreamOrigin: upstream.origin });
    const port = proxy.port ?? 0;
    await proxy.close();
    await assert.rejects(get(port, `${LAN_PREFIX}ok`));
    await upstream.close();
});

test('上游不可达时回 502', async () => {
    const proxy = await startLanProxy({ upstreamOrigin: 'http://127.0.0.1:9' });
    try {
        const response = await get(proxy.port ?? 0, `${LAN_PREFIX}ok`);
        assert.equal(response.status, 502);
    } finally {
        await proxy.close();
    }
});

// —— R15：HTTP forward 的生命周期必须跟随下游 / proxy.close() ——

test('下游断开后销毁上游 response 与 socket（R15）', async () => {
    const upstream = await holdingUpstream();
    const proxy = await startLanProxy({ upstreamOrigin: upstream.origin });
    try {
        await new Promise<void>((resolve, reject) => {
            const request = httpRequest({ host: '127.0.0.1', port: proxy.port ?? 0, path: `${LAN_PREFIX}api/mobile.v1/sync`, agent: false }, response => {
                // 手机读完首帧就断开：代理必须把上游请求/响应一起收掉。
                response.once('data', () => {
                    response.destroy();
                    resolve();
                });
                response.on('error', () => resolve());
            });
            request.on('error', reject);
            request.end();
        });
        await waitFor(() => upstream.response()?.destroyed === true);
        await waitFor(() => upstream.sockets() === 0);
    } finally {
        await proxy.close();
        await upstream.close();
    }
});

test('proxy.close() 销毁仍在传输的上游 response 与 socket（R15）', async () => {
    const upstream = await holdingUpstream();
    const proxy = await startLanProxy({ upstreamOrigin: upstream.origin });
    try {
        await new Promise<void>((resolve, reject) => {
            const request = httpRequest({ host: '127.0.0.1', port: proxy.port ?? 0, path: `${LAN_PREFIX}api/mobile.v1/follow`, agent: false }, response => {
                response.once('data', () => resolve());
                response.on('error', () => resolve());
            });
            request.on('error', reject);
            request.end();
        });
        assert.equal(upstream.response()?.destroyed, false, '关闭前上游流应仍然存活');
        assert.equal(upstream.sockets(), 1);
        await proxy.close();
        await waitFor(() => upstream.response()?.destroyed === true);
        await waitFor(() => upstream.sockets() === 0);
    } finally {
        await proxy.close();
        await upstream.close();
    }
});
