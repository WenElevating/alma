/** Alma 的历史窗口、重连与并发订阅回归。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AlmaHttpClient } from '../src/integrations/alma/client/http.ts';
import { parseMessageRow } from '../src/integrations/alma/client/types.ts';
import { AlmaRuntime } from '../src/integrations/alma/gateway/runtime.ts';
import { SessionLog } from '../src/integrations/alma/projection/log.ts';
import { defaultFakeAlmaState, startFakeAlma, type FakeMessageRow } from './alma/fake-alma.ts';
import type { RawRecord } from '../src/sessions/ports.ts';

/** 行 id 与 UIMessage id 故意不同，首行和分页缝都有非展示消息。 */
function rows(count: number): FakeMessageRow[] {
    const seed = defaultFakeAlmaState().threads[0]!.messages[0]!;
    return Array.from({ length: count }, (_, index) => ({
        ...seed,
        id: 'row#' + index,
        timestamp: new Date(1000 + index).toISOString(),
        message: {
            id: 'message-' + index,
            role: index % 17 === 0 ? 'system' : index % 3 === 1 ? 'user' : 'assistant',
            parts: [{ type: 'text', text: 'row-' + index }],
        },
    }));
}

/** 等待本机 WS 的可观察结果，不用固定延迟断言完成。 */
async function until(condition: () => boolean): Promise<void> {
    const end = Date.now() + 2500;
    while (!condition()) {
        assert.ok(Date.now() < end, '等待本机事件超时');
        await delay(5);
    }
}

/** 首屏和重复读只访问必要的页，跨页与一次性投影逐条相同。 */
test('Alma 以行 id 回源，跨越热缓存和隐藏行时序号、时间和轮次完整', async t => {
    const fake = await startFakeAlma();
    t.after(() => fake.close());
    const messages = rows(253);
    fake.state.threads[0]!.messages = messages;
    const urls: string[] = [];
    const http = new AlmaHttpClient({
        baseUrl: fake.baseUrl,
        fetchImpl: async (url, init) => {
            urls.push(String(url).slice(fake.baseUrl.length));
            return fetch(url, init);
        },
    });
    const runtime = new AlmaRuntime({ config: { liveEvents: false, maxRecordsPerThread: 32 }, http });
    t.after(() => runtime.close());
    const log = await runtime.logFor('t-1');
    assert.deepEqual(urls, ['/api/threads/t-1?tail=50']);
    assert.ok(log.length <= 32);
    const original = log.lastSeq;
    const actual: RawRecord[] = [];
    let before = original + 1;
    for (;;) {
        const options = { before_seq: before, through_seq: before - 1, max_messages: 7 };
        const [page, same] = await Promise.all([log.readHistory(options), log.readHistory(options)]);
        assert.deepEqual(page, same);
        assert.ok(page.records.length > 0 && page.records.length <= 7);
        assert.equal(page.records.at(-1)!.event.seq, before - 1);
        actual.unshift(...page.records);
        before = page.records[0]!.event.seq;
        if (!page.hasMore) {
            break;
        }
    }
    const full = new SessionLog();
    full.materialize(messages.map(row => parseMessageRow(row)!));
    assert.deepEqual(
        actual.map(({ event }) => ({ ...event, seq: event.seq - before + 1 })),
        full.records.map(row => row.event)
    );
    assert.equal(log.lastSeq, original);
    assert.ok(log.length <= 32);
    assert.equal(urls.filter(url => url.includes('before=row%23203&limit=50')).length, 1);
    const newest = await log.readHistory({ before_seq: original + 1, max_messages: 3 });
    assert.deepEqual(newest.records, actual.slice(-3));
});

/** 每个设备都能接到同一条流式帧。 */
test('Alma 临时帧广播给所有订阅者，LRU 保护已打开的会话', async t => {
    const fake = await startFakeAlma();
    t.after(() => fake.close());
    fake.state.threads.push({ ...fake.state.threads[0]!, id: 't-2', messages: [] });
    const runtime = new AlmaRuntime({ config: { baseUrl: fake.baseUrl, liveEvents: false, maxCachedThreads: 1 } });
    t.after(() => runtime.close());
    const log = await runtime.logFor('t-1');
    const signal = AbortSignal.timeout(1500);
    const first = log.follow(signal)[Symbol.asyncIterator]();
    const second = log.follow(signal)[Symbol.asyncIterator]();
    t.after(async () => {
        await first.return?.();
        await second.return?.();
    });
    await Promise.all([first.next(), second.next()]);
    await runtime.logFor('t-2');
    assert.ok(runtime.cachedLog('t-1') === log);
    log.pushEphemeral({ type: 'chunk', attemptId: 'm1', chunk: { type: 'text-delta', index: 0, text: 'x' } });
    const frames = await Promise.all([first.next(), second.next()]);
    assert.deepEqual(
        frames.map(frame => frame.value?.type),
        ['assistant-stream', 'assistant-stream']
    );
});

/** 正在读取的旧 HTTP 快照不得吞掉期间到达的消息。 */
test('Alma 在快照完成前接收实时消息，reset 不触发轮次结束回调', async t => {
    const fake = await startFakeAlma();
    t.after(() => fake.close());
    const captured = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const http = new AlmaHttpClient({
        baseUrl: fake.baseUrl,
        fetchImpl: async (url, init) => {
            const response = await fetch(url, init);
            if (String(url).includes('/api/threads/t-1')) {
                captured.resolve();
                await resume.promise;
            }
            return response;
        },
    });
    const runtime = new AlmaRuntime({ config: { baseUrl: fake.baseUrl }, http });
    t.after(() => runtime.close());
    const turns: string[] = [];
    runtime.onTurn((_, state) => turns.push(state));
    runtime.start();
    await until(() => runtime.connected);
    const loading = runtime.logFor('t-1');
    await captured.promise;
    fake.broadcastThread({ type: 'thread_generating', data: { id: 't-1', isGenerating: false, reason: 'reset' } });
    fake.broadcastThread({ type: 'message_added', data: rows(2)[1] });
    fake.broadcastThread({ type: 'generation_completed', data: { threadId: 't-1' } });
    await until(() => turns.includes('completed'));
    resume.resolve();
    const log = await loading;
    assert.deepEqual(turns, ['completed']);
    assert.equal(log.records.filter(record => record.event.type === 'user/message').length, 2);
    assert.equal(log.openTurn, false);
});

/** 无增量游标的 WS 重连、删除和分支重载都要令旧订阅重新建立基线。 */
test('Alma 重连核对缺失消息，删除后旧投影不可复用', async t => {
    const fake = await startFakeAlma();
    t.after(() => fake.close());
    const runtime = new AlmaRuntime({ config: { baseUrl: fake.baseUrl, reconnectMinMs: 10, reconnectMaxMs: 20 } });
    t.after(() => runtime.close());
    runtime.start();
    await until(() => runtime.connected);
    const log = await runtime.logFor('t-1');
    const first = log.follow(AbortSignal.timeout(3000))[Symbol.asyncIterator]();
    await first.next();
    const oldTail = first.next();
    const lost = assert.rejects(oldTail, { code: 'BASELINE_REQUIRED' });
    fake.disconnectThreads();
    fake.state.threads[0]!.messages.push(rows(2)[1]!);
    await lost;
    await until(() => runtime.connected);
    const refreshed = await runtime.logFor('t-1');
    assert.notEqual(refreshed.generation, log.generation);
    assert.equal(refreshed.records.filter(record => record.event.type === 'user/message').length, 2);
    fake.state.threads[0]!.messages.pop();
    fake.broadcastThread({ type: 'message_deleted', data: { threadId: 't-1', id: 'row#1' } });
    await until(() => runtime.cachedLog('t-1') !== refreshed);
    const rebuilt = await runtime.logFor('t-1');
    assert.notEqual(rebuilt.generation, refreshed.generation);
    assert.equal(rebuilt.records.filter(record => record.event.type === 'user/message').length, 1);
});

/** Large history is pulled by page, including turn seams. No 50k-message startup allocation. */
test('50k projected events retain contiguous history without a full transcript read', async t => {
    const fake = await startFakeAlma();
    t.after(() => fake.close());
    const messages = rows(40_000);
    fake.state.threads[0]!.messages = messages;
    const runtime = new AlmaRuntime({ config: { baseUrl: fake.baseUrl, liveEvents: false } });
    t.after(() => runtime.close());
    const log = await runtime.logFor('t-1');
    assert.ok(log.length < 200);
    let before = log.lastSeq + 1;
    let count = 0;
    for (;;) {
        const page = await log.readHistory({ before_seq: before, max_messages: 200 });
        assert.ok(page.records.length > 0);
        for (const row of [...page.records].reverse()) assert.equal(row.event.seq, --before);
        count += page.records.length;
        if (!page.hasMore) break;
    }
    assert.ok(count >= 50_000);
    const full = new SessionLog({ maxRecords: 100_000 });
    full.materialize(messages.map(row => parseMessageRow(row)!));
    assert.equal(count, full.length);
});

test('临时文本按 part 合并，正式事件落后超过热窗口时明确要求新基线', async () => {
    const log = new SessionLog({ maxRecords: 32 });
    const stream = log.follow(AbortSignal.timeout(2000))[Symbol.asyncIterator]();
    await stream.next();
    for (const text of ['a', 'b']) {
        log.pushEphemeral({ type: 'chunk', attemptId: 'reply', chunk: { type: 'text-delta', index: 0, text } });
    }
    assert.deepEqual((await stream.next()).value, {
        type: 'assistant-stream',
        frame: { type: 'chunk', attemptId: 'reply', chunk: { type: 'text-delta', index: 0, text: 'ab' } },
    });
    for (let i = 0; i < 40; i++) {
        log.appendRaw('record', {}, i);
    }
    await assert.rejects(stream.next(), (error: { code?: string }) => error.code === 'BASELINE_REQUIRED');
});

/** A tail made entirely of non-display rows must still allow older pages to be reached. */
test('不可展示的尾页不会掩盖更早的消息', async t => {
    const fake = await startFakeAlma();
    t.after(() => fake.close());
    const messages = rows(80);
    for (const item of messages.slice(-50)) {
        item.message.role = 'system';
    }
    fake.state.threads[0]!.messages = messages;
    const runtime = new AlmaRuntime({ config: { baseUrl: fake.baseUrl, liveEvents: false } });
    t.after(() => runtime.close());
    const log = await runtime.logFor('t-1');
    const page = await log.readHistory({ max_messages: 20 });
    assert.ok(page.records.length);
    assert.equal(page.records.at(-1)?.event.seq, log.lastSeq);
});
