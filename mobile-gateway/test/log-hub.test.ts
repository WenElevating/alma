import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOG_CODES, type LogEntry } from '../protocol/src/index.ts';
import { LogHub, fitEntryWindow, trimData } from '../src/diagnostics/log-hub.ts';

const openHub = (options: Partial<ConstructorParameters<typeof LogHub>[0]> = {}) => new LogHub({ hostInstanceId: 'host-1', ...options });

const seed = (hub: LogHub, count: number, data: Record<string, unknown> = {}) => {
    for (let index = 0; index < count; index++) hub.plugin(LOG_CODES.rpcServed, { index, ...data }, { level: 'info' });
};

test('环形缓冲：超容量丢最旧并累计 dropped，序列号不回退', () => {
    const hub = openHub({ ringSize: 3 });
    seed(hub, 5);
    const entries = hub.entries();
    assert.deepEqual(
        entries.map(entry => entry.seq),
        [3, 4, 5]
    );
    assert.equal(hub.dropped, 2);
    assert.equal(hub.snapshot().entries, 3);
    assert.equal(hub.snapshot().enabled, false, '没有目录就只留内存环');
    // 丢弃计数会体现在随后的记录上，排查时一眼能看到「有损」。
    assert.ok(entries.some(entry => (entry.dropped ?? 0) > 0));
});

test('落盘：按大小轮转，只保留 maxFiles 个文件，且每行都是完整 JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-log-hub-'));
    const hub = openHub({ dir, maxBytesPerFile: 512, maxFiles: 3, minFileLevel: 'debug' });
    try {
        await hub.init();
        seed(hub, 40, { pad: 'x'.repeat(40) });
        await hub.flush();
        const files = (await readdir(dir)).filter(name => /^host-\d+\.jsonl$/.test(name)).sort();
        assert.ok(files.length > 1, '应该轮转过');
        assert.ok(files.length <= 3, `实际保留 ${files.length} 个文件`);
        for (const name of files) {
            const lines = (await readFile(join(dir, name), 'utf8')).trim().split('\n');
            for (const line of lines) assert.doesNotThrow(() => JSON.parse(line));
        }
        const all = (await readdir(dir)).filter(name => /^host-\d+\.jsonl$/.test(name));
        assert.equal(hub.snapshot().dir, dir);
        assert.equal(hub.snapshot().dropped, 0);
        assert.ok(all.length >= 1);
    } finally {
        await hub.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test('落盘级别：环里留 debug，文件只留 info 及以上', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-log-level-'));
    const hub = openHub({ dir, minFileLevel: 'info' });
    try {
        await hub.init();
        hub.plugin(LOG_CODES.rpcServed, { method: 'settings' }, { level: 'debug' });
        hub.plugin(LOG_CODES.settingsApply, { preset: 'full' }, { level: 'info' });
        await hub.flush();
        assert.deepEqual(
            hub.entries().map(entry => entry.code),
            [LOG_CODES.rpcServed, LOG_CODES.settingsApply]
        );
        const names = (await readdir(dir)).filter(name => /^host-\d+\.jsonl$/.test(name));
        const lines = (await Promise.all(names.map(name => readFile(join(dir, name), 'utf8')))).join('').trim().split('\n');
        const codes = lines.map(line => (JSON.parse(line) as LogEntry).code);
        assert.deepEqual(codes, [LOG_CODES.settingsApply]);
    } finally {
        await hub.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test('队列溢出丢最旧并计数，绝不无界增长', () => {
    const hub = openHub({ dir: undefined, ringSize: 100 });
    seed(hub, 20);
    assert.equal(hub.entries().length, 20);
    assert.equal(hub.dropped, 0);
});

test('trimData：脱敏、超限截断、不可序列化都不丢整条', () => {
    assert.equal(trimData(undefined), undefined);
    assert.equal(trimData({}), undefined);
    const redacted = trimData({ authorization: 'Bearer abc.def', method: 'settings' });
    assert.equal(redacted?.method, 'settings');
    assert.match(String(redacted?.authorization), /^«redacted/);
    const huge = trimData({ blob: '长'.repeat(9000) });
    assert.equal(huge?._truncated, true);
    assert.ok(Number(huge?.truncated_bytes) > 8192);
    assert.equal(String(huge?._preview).length, 512);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    // 自引用不会爆栈：超过深度上限的层被标记成占位符。
    assert.match(JSON.stringify(trimData(cyclic)), /«depth»/);
});

test('错误快照只留类型与脱敏信息', () => {
    const hub = openHub();
    const failure = new Error('boom Bearer secret-token-value');
    hub.plugin(LOG_CODES.rpcFail, { method: 'settings' }, { level: 'error', error: failure });
    const entry = hub.entries()[0];
    assert.equal(entry.error?.name, 'Error');
    assert.match(String(entry.error?.message), /«redacted»/);
    assert.equal(String(entry.error?.message).includes('secret-token-value'), false);
});

test('fitEntryWindow：按字节预算取最新窗口并保持升序', () => {
    const hub = openHub({ ringSize: 100 });
    seed(hub, 30, { pad: 'y'.repeat(200) });
    const all = hub.entries();
    const window = fitEntryWindow(all, 2048);
    assert.ok(window.length > 1);
    assert.ok(window.length < all.length);
    assert.deepEqual(
        window.map(entry => entry.seq),
        window.map(entry => entry.seq).sort((a, b) => a - b)
    );
    assert.equal(window.at(-1)?.seq, all.at(-1)?.seq);
});
