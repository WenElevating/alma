/**
 * Alma HTTP 客户端：单次请求可覆盖默认超时，供新建/配置 Agent 这类冷启动请求使用。
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { AlmaHttpClient } from '../src/integrations/alma/client/http.ts';

async function startSlowServer(): Promise<{ server: Server; baseUrl: string }> {
    const server = createServer((_request, response) => {
        setTimeout(() => {
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify({ ok: true }));
        }, 80);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('单次请求的超时覆盖能让慢响应超过默认预算并成功返回', async t => {
    const { server, baseUrl } = await startSlowServer();
    t.after(() => server.close());
    const client = new AlmaHttpClient({ baseUrl, timeoutMs: 20 });
    await assert.rejects(client.request('GET', '/slow'), { code: 'TIMEOUT' });
    assert.deepEqual(await client.request('GET', '/slow', undefined, undefined, { timeoutMs: 500 }), { ok: true });
});
