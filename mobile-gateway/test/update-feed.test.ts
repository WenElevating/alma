import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseRange, UpdateFeed } from '../src/updates/update-feed.ts';

const APK = 'ABCDEF';
const GOOD_TOKEN = 'good-token';

/** 一条最小但形状正确的清单；`__BASE__` 由插件在服务时改写成相对基址。 */
function manifestBody(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
        schema: 1,
        channel: 'stable',
        generated_at: '2026-11-11T00:00:00.000Z',
        min_supported_version_code: 0,
        latest: {
            version_code: 20,
            version_name: '0.1.19+20',
            published_at: '2026-11-11T00:00:00.000Z',
            min_sdk: 29,
            mandatory: false,
            rollout_percent: 100,
            notes: 'e2e',
            apks: [
                {
                    abi: 'arm64-v8a',
                    url: '__BASE__/stable/dsh-mobile-20-arm64-v8a.apk',
                    size: APK.length,
                    sha256: 'b'.repeat(64),
                },
            ],
            ...overrides,
        },
    });
}

/** 建临时分发目录 + 真实 HTTP 服务，返回请求入口。 */
async function setup(options: { maxStreams?: number; manifest?: string } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'dsh-update-feed-'));
    await mkdir(join(root, 'stable'), { recursive: true });
    await writeFile(join(root, 'stable', 'manifest.json'), options.manifest ?? manifestBody());
    await writeFile(join(root, 'stable', 'dsh-mobile-20-arm64-v8a.apk'), APK);
    // 目录里放一个清单没列出的文件：它必须不可达。
    await writeFile(join(root, 'stable', 'old-build.apk'), 'XXXXXX');
    const feed = new UpdateFeed({
        root,
        authenticate: token => (token === GOOD_TOKEN ? { device_id: 'device-1' } : undefined),
        ...(options.maxStreams === undefined ? {} : { maxStreams: options.maxStreams }),
    });
    const server: Server = createServer((request, response) => {
        void feed.handle(request, response);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const base = `http://127.0.0.1:${address.port}`;
    return {
        base,
        feed,
        root,
        async close() {
            await new Promise<void>(resolve => server.close(() => resolve()));
            await rm(root, { recursive: true, force: true });
        },
    };
}

const auth = { authorization: `Bearer ${GOOD_TOKEN}` };
const manifestPath = '/dsh-remote/updates/android/stable/manifest.json';
const apkPath = '/dsh-remote/updates/android/stable/dsh-mobile-20-arm64-v8a.apk';

test('更新分发：没有设备令牌或令牌无效都回 401，且不泄露目录内容', async () => {
    const ctx = await setup();
    try {
        const anonymous = await fetch(ctx.base + manifestPath);
        assert.equal(anonymous.status, 401);
        assert.equal((await anonymous.json()).error.code, 'UNAUTHORIZED');
        const wrong = await fetch(ctx.base + manifestPath, { headers: { authorization: 'Bearer nope' } });
        assert.equal(wrong.status, 401);
    } finally {
        await ctx.close();
    }
});

test('更新分发：清单把 __BASE__ 改写成相对基址并带 ETag', async () => {
    const ctx = await setup();
    try {
        const response = await fetch(ctx.base + manifestPath, { headers: auth });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const text = await response.text();
        assert.ok(!text.includes('__BASE__'), '占位符必须被改写');
        const parsed = JSON.parse(text) as { latest: { apks: { url: string }[] } };
        assert.equal(parsed.latest.apks[0]?.url, '/dsh-remote/updates/android/stable/dsh-mobile-20-arm64-v8a.apk');
        // 根相对是本协议的前提：入口（局域网/中继）由客户端按清单生效地址解析。
        assert.ok(parsed.latest.apks[0]?.url.startsWith('/dsh-remote/'), '资产地址必须是根相对，不能写死入口');
        const etag = response.headers.get('etag');
        assert.ok(etag, '必须给 ETag');
        const cached = await fetch(ctx.base + manifestPath, { headers: { ...auth, 'if-none-match': etag! } });
        assert.equal(cached.status, 304);
    } finally {
        await ctx.close();
    }
});

test('更新分发：APK 全量、单区间续传与不可满足区间', async () => {
    const ctx = await setup();
    try {
        const full = await fetch(ctx.base + apkPath, { headers: auth });
        assert.equal(full.status, 200);
        assert.equal(full.headers.get('accept-ranges'), 'bytes');
        assert.equal(full.headers.get('content-type'), 'application/vnd.android.package-archive');
        assert.equal(await full.text(), APK);

        const resumed = await fetch(ctx.base + apkPath, { headers: { ...auth, range: 'bytes=2-4' } });
        assert.equal(resumed.status, 206);
        assert.equal(resumed.headers.get('content-range'), `bytes 2-4/${APK.length}`);
        assert.equal(await resumed.text(), 'CDE');

        const tail = await fetch(ctx.base + apkPath, { headers: { ...auth, range: 'bytes=4-' } });
        assert.equal(tail.status, 206);
        assert.equal(await tail.text(), 'EF');

        const unsatisfiable = await fetch(ctx.base + apkPath, { headers: { ...auth, range: `bytes=${APK.length + 2}-` } });
        assert.equal(unsatisfiable.status, 416);
        assert.equal(unsatisfiable.headers.get('content-range'), `bytes */${APK.length}`);
    } finally {
        await ctx.close();
    }
});

test('更新分发：HEAD 只回头部，方法不对回 405', async () => {
    const ctx = await setup();
    try {
        const head = await fetch(ctx.base + apkPath, { method: 'HEAD', headers: auth });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get('content-length'), String(APK.length));
        assert.equal(await head.text(), '');

        const post = await fetch(ctx.base + manifestPath, { method: 'POST', headers: auth });
        assert.equal(post.status, 405);
        assert.equal(post.headers.get('allow'), 'GET, HEAD');
    } finally {
        await ctx.close();
    }
});

test('更新分发：只服务清单列举的资产，目录穿越与未列举文件都不可达', async () => {
    const ctx = await setup();
    try {
        const unlisted = await fetch(ctx.base + '/dsh-remote/updates/android/stable/old-build.apk', { headers: auth });
        assert.equal(unlisted.status, 404);

        // %2e%2e%2f 在服务端解码后变成 ..，必须被路径校验挡住。
        const traversal = await fetch(ctx.base + '/dsh-remote/updates/android/stable/%2e%2e%2f%2e%2e%2fsecret.txt', { headers: auth });
        assert.equal(traversal.status, 404);

        const unknownChannel = await fetch(ctx.base + '/dsh-remote/updates/android/beta/manifest.json', { headers: auth });
        assert.equal(unknownChannel.status, 404);

        const badChannel = await fetch(ctx.base + '/dsh-remote/updates/android/../manifest.json', { headers: auth });
        assert.equal(badChannel.status, 404);
    } finally {
        await ctx.close();
    }
});

test('更新分发：并发上限回 429 并要求稍后重试', async () => {
    const ctx = await setup({ maxStreams: 0 });
    try {
        const busy = await fetch(ctx.base + apkPath, { headers: auth });
        assert.equal(busy.status, 429);
        assert.equal(busy.headers.get('retry-after'), '2');
        assert.equal((await busy.json()).error.code, 'TOO_MANY_STREAMS');
    } finally {
        await ctx.close();
    }
});

test('更新分发：清单没列资产时 APK 不可达；清单损坏时整条 404', async () => {
    const noAssets = await setup({
        manifest: JSON.stringify({ schema: 1, channel: 'stable', latest: { version_code: 21 } }),
    });
    try {
        // 清单本身可读（手机据此知道有个更旧的版本信息），但没列资产 → APK 不可达。
        const manifest = await fetch(noAssets.base + manifestPath, { headers: auth });
        assert.equal(manifest.status, 200);
        const apk = await fetch(noAssets.base + apkPath, { headers: auth });
        assert.equal(apk.status, 404);
    } finally {
        await noAssets.close();
    }

    const broken = await setup({ manifest: '{"schema":1,' });
    try {
        const manifest = await fetch(broken.base + manifestPath, { headers: auth });
        assert.equal(manifest.status, 404);
        assert.equal((await manifest.json()).error.code, 'NOT_FOUND');
    } finally {
        await broken.close();
    }
});

test('区间解析：开放端、后缀区间与非法写法', () => {
    assert.deepEqual(parseRange(undefined, 10), null);
    assert.deepEqual(parseRange('bytes=0-3', 10), { start: 0, end: 3 });
    assert.deepEqual(parseRange('bytes=4-', 10), { start: 4, end: 9 });
    assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 });
    // 结束位置越界按文件末尾收敛，这是 RFC 允许的行为。
    assert.deepEqual(parseRange('bytes=5-99', 10), { start: 5, end: 9 });
    assert.equal(parseRange('bytes=10-', 10), 'invalid');
    assert.equal(parseRange('bytes=0-1,3-4', 10), 'invalid');
    assert.equal(parseRange('items=0-1', 10), 'invalid');
    assert.equal(parseRange('bytes=-', 10), 'invalid');
});
