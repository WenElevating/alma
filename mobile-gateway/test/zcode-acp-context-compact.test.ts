import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import test from 'node:test';
import {
    compactSignalToStatusText,
    compactTimelineSignal,
    contextUsageFromRead,
    extractLatestCompactSummary,
    parseCompactCommand,
} from '../src/zcode-acp/context.ts';
import { ZcodeAcpServer } from '../src/zcode-acp/server.ts';
import { FakeZcodeHost, fakeSpawnFactory } from './zcode/fake-host.ts';

class Client {
    readonly input = new PassThrough();
    readonly output = new PassThrough();
    readonly notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
    private seq = 1;
    private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

    constructor() {
        const rl = createInterface({ input: this.output });
        rl.on('line', line => {
            const frame = JSON.parse(line) as {
                id?: number;
                method?: string;
                params?: Record<string, unknown>;
                result?: unknown;
                error?: { message?: string };
            };
            if (frame.method !== undefined && frame.id === undefined) {
                this.notifications.push({ method: frame.method, params: frame.params ?? {} });
                return;
            }
            if (frame.id !== undefined && this.pending.has(frame.id)) {
                const p = this.pending.get(frame.id)!;
                this.pending.delete(frame.id);
                if (frame.error) p.reject(new Error(frame.error.message || 'rpc error'));
                else p.resolve(frame.result);
            }
        });
    }

    request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
        const id = this.seq++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
    }

    updates(kind: string): Record<string, unknown>[] {
        return this.notifications
            .filter(n => n.method === 'session/update' && (n.params.update as Record<string, unknown>)?.sessionUpdate === kind)
            .map(n => n.params.update as Record<string, unknown>);
    }

    texts(): string[] {
        return this.updates('agent_message_chunk').map(u => String((u.content as Record<string, unknown>)?.text ?? ''));
    }
}

function setup(t: test.TestContext, extra: Record<string, unknown> = {}) {
    const host = new FakeZcodeHost();
    host.defaultResponses['session/send'] = {};
    host.defaultResponses['session/compact'] = { compact: { state: 'accepted' }, response: '', snapshot: {} };
    const client = new Client();
    const server = new ZcodeAcpServer({
        zcodeEntry: 'fake.cjs',
        cwd: '/tmp/demo',
        input: client.input,
        output: client.output,
        spawnImpl: fakeSpawnFactory(host) as never,
        log: () => {},
        requestTimeoutMs: 200,
        promptTimeoutMs: 20_000,
        interactionTimeoutMs: 200,
        cancelSettleTimeoutMs: 100,
        backgroundSettleMs: 10,
        backgroundCheckTimeoutMs: 200,
        ...extra,
    });
    server.start();
    t.after(() => server.close());
    return { host, client, server };
}

const compactEvent = (seq: number, status: string, extra: Record<string, unknown> = {}) => ({
    sessionId: 'new-1',
    seq,
    type: 'session.updated',
    payload: {
        operationId: 'cmp_1',
        messageId: 'm_cmp',
        status,
        display: 'separator',
        compactReason: 'user_requested',
        ...extra,
    },
});

test('context helpers: real usage, compact timeline signal, /compact parsing, summary extraction', () => {
    assert.deepEqual(contextUsageFromRead({ runtime: { contextUsage: { used: 199_046, size: 500_000 } } }), { used: 199_046, size: 500_000 });
    assert.equal(contextUsageFromRead({ runtime: { contextUsage: { used: 0 } } }), undefined);

    const signal = compactTimelineSignal({
        operationId: 'cmp_1',
        display: 'separator',
        compactReason: 'auto',
        status: 'completed',
        preCompactTokenCount: 488_000,
        postCompactTokenCount: 120_000,
    });
    assert.deepEqual(signal, { kind: 'completed', preTokens: 488_000, postTokens: 120_000 });
    assert.equal(compactSignalToStatusText(signal!), 'Compacting completed.');
    assert.equal(compactTimelineSignal({ mode: 'build' }), null);
    assert.equal(compactSignalToStatusText({ kind: 'failed', reason: 'quota' }), 'Compacting failed: quota');

    assert.deepEqual(parseCompactCommand('/compact'), {});
    assert.deepEqual(parseCompactCommand('/compact focus on API'), { instructions: 'focus on API' });
    assert.equal(parseCompactCommand('/compress'), undefined);
    assert.equal(parseCompactCommand('please compact'), undefined);

    const extracted = extractLatestCompactSummary([
        {
            info: { id: 'u_sum', role: 'user', summary: { title: 'Compact summary' }, semantics: { kind: 'compact_summary' } },
            parts: [
                { type: 'text', text: '## Summary\nKept facts' },
                { type: 'compaction', compactBoundary: { postCompactTokenCount: 42_000 } },
            ],
        },
        { info: { id: 'u1', role: 'user' }, parts: [{ type: 'text', text: 'next turn' }] },
    ]);
    assert.deepEqual(extracted, { summary: '## Summary\nKept facts', postTokens: 42_000, summaryMessageId: 'u_sum' });
});

test('running background task keeps ACP prompt alive with session_info_update heartbeats until continuation finishes', async t => {
    const { host, client } = setup(t, { heartbeatIntervalMs: 25 });
    let backgroundRunning = true;
    host.responder = frame => {
        if (frame.method === 'session/read') {
            return {
                runtime: { contextUsage: { used: 199_046, size: 500_000 } },
                projection: { backgroundJobs: [{ taskId: 'task-1', status: backgroundRunning ? 'running' : 'completed' }] },
            };
        }
        return undefined;
    };
    await client.request('session/new', {});
    const p = client.request('session/prompt', { sessionId: 'new-1', prompt: [{ type: 'text', text: 'run tests in background' }] });
    await host.waitFor(f => f.method === 'session/send');

    host.push('session/event', { seq: 1, sessionId: 'new-1', turnId: 't1', type: 'turn.started', payload: {} });
    host.push('session/event', {
        seq: 2,
        sessionId: 'new-1',
        turnId: 't1',
        type: 'turn.completed',
        payload: { response: '已在后台启动测试。', resultType: 'success', usage: { inputTokens: 44_938_284, outputTokens: 12_000 } },
    });
    await new Promise(resolve => setTimeout(resolve, 120));
    // 后台任务运行期间，Alma 收到 session_info_update 心跳（mcpc-tech / Go 均不产生正文），不会触发空闲看门狗。
    const heartbeats = client.updates('session_info_update');
    assert.ok(heartbeats.length >= 2, `expected >=2 heartbeats while waiting on background task, got ${heartbeats.length}`);

    // 后台任务完成，ZCode 自动开启续轮。
    backgroundRunning = false;
    host.push('session/event', { seq: 3, sessionId: 'new-1', turnId: 't2', type: 'turn.started', payload: {} });
    host.push('session/event', {
        seq: 4,
        sessionId: 'new-1',
        turnId: 't2',
        type: 'model.streaming',
        payload: { kind: 'text_delta', delta: '测试全部通过。' },
    });
    host.push('session/event', {
        seq: 5,
        sessionId: 'new-1',
        turnId: 't2',
        type: 'turn.completed',
        payload: { response: '测试全部通过。', resultType: 'success' },
    });

    const res = (await p) as { stopReason: string; usage?: { inputTokens: number } };
    assert.equal(res.stopReason, 'end_turn');
    // 关键：返回给 Alma 的 inputTokens 是 session/read 的真实上下文占用（199,046），不是回合累计的 44,938,284。
    assert.ok(res.usage !== undefined, 'prompt response carries anchored usage');
    assert.equal(res.usage.inputTokens, 199_046);
    const usageUpdates = client.updates('usage_update');
    assert.ok(usageUpdates.length >= 1, 'emits usage_update before resolving prompt');
    assert.equal(usageUpdates.at(-1)!.used, 199_046);
    assert.equal(usageUpdates.at(-1)!.size, 500_000);
    // 正文里没有 "Compacting" 状态文字。
    assert.ok(!client.texts().some(t => t.includes('Compacting')));
});

test('ACP /compact text triggers native ZCode session/compact and reports Compacting status chunks', async t => {
    const { host, client } = setup(t);
    await client.request('session/new', {});
    const p = client.request('session/prompt', { sessionId: 'new-1', prompt: [{ type: 'text', text: '/compact' }] });
    const req = await host.waitFor(f => f.method === 'session/compact');
    assert.equal(req.params!.sessionId, 'new-1');
    assert.ok(!host.received.some(f => f.method === 'session/send' && String(f.params?.content).startsWith('/compact')));

    // 压缩过程时间线（不会重复发 Compacting...）。
    host.push('session/event', compactEvent(1, 'started', { preCompactTokenCount: 480_000 }));
    host.push('session/event', { seq: 2, sessionId: 'new-1', turnId: 'tc1', type: 'turn.started', payload: {} });
    host.push('session/event', compactEvent(3, 'completed', { postCompactTokenCount: 150_000 }));
    host.push('session/event', {
        seq: 4,
        sessionId: 'new-1',
        turnId: 'tc1',
        type: 'turn.completed',
        payload: { response: 'Compacted', resultType: 'success' },
    });

    const res = (await p) as { stopReason: string };
    assert.equal(res.stopReason, 'end_turn');
    const compactingLines = client.texts().filter(t => t.startsWith('Compacting'));
    assert.ok(compactingLines.includes('Compacting...'));
    assert.ok(compactingLines.includes('Compacting completed.'));
    assert.equal(compactingLines.filter(t => t === 'Compacting...').length, 1, 'Compacting... emitted once');
});

test('_alma/zcode/compact extension runs native session/compact and returns summary and real before/after tokens', async t => {
    const { host, client } = setup(t);
    host.defaultResponses['session/messages'] = {
        messages: [
            {
                info: { id: 'u_sum', role: 'user', summary: { title: 'Compact summary' } },
                parts: [
                    { type: 'text', text: '压缩后的完整摘要' },
                    { type: 'compaction', compactBoundary: { postCompactTokenCount: 150_000 } },
                ],
            },
        ],
    };
    let compactionDone = false;
    host.responder = frame => {
        if (frame.method === 'session/read') {
            return { runtime: { contextUsage: { used: compactionDone ? 150_000 : 535_000, size: 500_000 } }, projection: { backgroundJobs: [] } };
        }
        if (frame.method === 'session/compact') {
            setTimeout(() => {
                compactionDone = true;
                host.push('session/event', compactEvent(10, 'completed', { postCompactTokenCount: 150_000 }));
            }, 20);
            return { compact: { state: 'accepted' }, response: '' };
        }
        return undefined;
    };
    await client.request('session/new', {});
    const out = (await client.request('_alma/zcode/compact', { sessionId: 'new-1' })) as Record<string, unknown>;
    assert.equal(out.ok, true);
    assert.equal(out.state, 'compacted');
    assert.equal(out.preTokens, 535_000);
    assert.equal(out.postTokens, 150_000);
    assert.equal(out.summary, '压缩后的完整摘要');
});

test('_alma/zcode/compact skipped race: timeline+turn.completed arrive BEFORE session/compact RPC reply', async t => {
    const { host, client } = setup(t, { promptTimeoutMs: 5000, heartbeatIntervalMs: 20 });
    await client.request('session/new', {});
    // 模拟真实 ZCode：skipped 压缩在 session/compact RPC 响应返回前就把
    // turn.started -> session.updated(skipped) -> turn.completed 全部推完（实测 16ms）。
    host.responder = frame => {
        if (frame.method === 'session/compact') {
            const frameId = frame.id!;
            queueMicrotask(() => {
                host.push('session/event', { seq: 10, sessionId: 'new-1', turnId: 'tc_skip', type: 'turn.started', payload: {} });
                host.push('session/event', compactEvent(11, 'skipped', { preCompactTokenCount: 25_452 }));
                host.push('session/event', {
                    seq: 12,
                    sessionId: 'new-1',
                    turnId: 'tc_skip',
                    type: 'turn.completed',
                    payload: { response: 'Context is up to date; no compression needed', resultType: 'success' },
                });
                host.respond(frameId, { compact: { state: 'accepted' }, response: '', snapshot: {} });
            });
            return undefined; // 手动应答
        }
        if (frame.method === 'session/read') {
            return { runtime: { contextUsage: { used: 25_452, size: 500_000 } }, projection: { backgroundJobs: [] } };
        }
        return undefined;
    };

    const out = (await client.request('_alma/zcode/compact', { sessionId: 'new-1' })) as Record<string, unknown>;
    assert.equal(out.ok, true, `expected ok:true, got ${JSON.stringify(out)}`);
    assert.equal(out.state, 'skipped');
    assert.equal(out.postTokens, 25_452);
    // 外部扩展压缩由 Alma HTTP 手动压缩接口统一广播，桥不向 ACP 流写 Compacting... 正文状态。
    assert.ok(!client.texts().some(s => s.startsWith('Compacting')), `unexpected Compacting chunks: ${JSON.stringify(client.texts())}`);
});

test('_alma/zcode/compact waits for an already_running compaction instead of reading stale usage immediately', async t => {
    const { host, client } = setup(t, { promptTimeoutMs: 5000 });
    await client.request('session/new', {});
    host.defaultResponses['session/compact'] = { compact: { state: 'already_running' }, response: '', snapshot: {} };
    const p = client.request('_alma/zcode/compact', { sessionId: 'new-1' }) as Promise<Record<string, unknown>>;
    await host.waitFor(f => f.method === 'session/compact');
    await new Promise(resolve => setTimeout(resolve, 80));
    host.push('session/event', compactEvent(20, 'completed', { preCompactTokenCount: 480_000, postCompactTokenCount: 120_000 }));

    const out = await p;
    assert.equal(out.ok, true);
    assert.equal(out.state, 'compacted');
    assert.equal(out.alreadyRunning, true);
    assert.equal(out.postTokens, 120_000);
});

test('concurrent _alma/zcode/compact calls on the same session are deduplicated to one ZCode session/compact', async t => {
    const { host, client } = setup(t, { promptTimeoutMs: 5000 });
    await client.request('session/new', {});
    host.responder = frame => {
        if (frame.method === 'session/compact') {
            setTimeout(() => {
                host.push('session/event', compactEvent(30, 'completed', { preCompactTokenCount: 400_000, postCompactTokenCount: 100_000 }));
            }, 30);
            return { compact: { state: 'accepted' }, response: '', snapshot: {} };
        }
        return undefined;
    };
    const [a, b] = await Promise.all([
        client.request('_alma/zcode/compact', { sessionId: 'new-1' }) as Promise<Record<string, unknown>>,
        client.request('_alma/zcode/compact', { sessionId: 'new-1' }) as Promise<Record<string, unknown>>,
    ]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(host.received.filter(f => f.method === 'session/compact').length, 1);
});

test('ACP /compact prompt that ZCode skips still closes Compacting... with Compacting completed. and end_turn', async t => {
    const { host, client } = setup(t, { promptTimeoutMs: 5000 });
    await client.request('session/new', {});
    const p = client.request('session/prompt', { sessionId: 'new-1', prompt: [{ type: 'text', text: '/compact' }] });
    await host.waitFor(f => f.method === 'session/compact');

    host.push('session/event', { seq: 40, sessionId: 'new-1', turnId: 'tc2', type: 'turn.started', payload: {} });
    host.push('session/event', compactEvent(41, 'skipped', { preCompactTokenCount: 25_452 }));
    host.push('session/event', {
        seq: 42,
        sessionId: 'new-1',
        turnId: 'tc2',
        type: 'turn.completed',
        payload: { response: 'Context is up to date; no compression needed', resultType: 'success' },
    });

    const res = (await p) as { stopReason: string };
    assert.equal(res.stopReason, 'end_turn');
    const lines = client.texts().filter(s => s.startsWith('Compacting'));
    assert.deepEqual(lines, ['Compacting...', 'Compacting completed.']);
});
