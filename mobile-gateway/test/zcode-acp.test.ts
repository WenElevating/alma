/**
 * ZCode ACP 桥单元/集成测试：内存管道 + 假 ZCode app-server，覆盖 initialize、
 * session/new 模型/模式目录、prompt 事件投影、权限与提问往返、模型/模式切换与取消。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { ZcodeAcpServer } from '../src/zcode-acp/server.ts';
import { FakeZcodeHost, fakeSpawnFactory } from './zcode/fake-host.ts';

function bridge(t: test.TestContext, env?: Record<string, string>) {
    const host = new FakeZcodeHost();
    host.defaultResponses['session/send'] = {};
    const client = new AcpTestClient();
    const server = new ZcodeAcpServer({
        zcodeEntry: 'fake.cjs',
        cwd: '/tmp/demo',
        env,
        input: client.input,
        output: client.output,
        spawnImpl: fakeSpawnFactory(host) as never,
        log: () => {},
        requestTimeoutMs: 80,
        promptTimeoutMs: 160,
        interactionTimeoutMs: 80,
        cancelSettleTimeoutMs: 30,
        backgroundSettleMs: 5,
        backgroundCheckTimeoutMs: 40,
    });
    server.start();
    t.after(() => server.close());
    return { host, client, server };
}

const prompt = { sessionId: 'new-1', prompt: [{ type: 'text', text: 'hello' }] };

const modeEvent = (seq: number, planEnabled: boolean, mode = 'guarded') => ({
    sessionId: 'new-1',
    seq,
    type: 'session.updated',
    payload: { mode, planEnabled, previousMode: mode, previousPlanEnabled: !planEnabled },
});

function modeNotifications(client: AcpTestClient) {
    return client.notifications
        .filter(frame => frame.method === 'session/update' && frame.params.sessionId === 'new-1')
        .map(frame => frame.params.update as Record<string, unknown>)
        .filter(update => update.sessionUpdate === 'current_mode_update')
        .map(update => update.currentModeId);
}

test('read-only planState only inspects a live bound session and uses bounded replay', async t => {
    const { host, client } = bridge(t);
    const check = (sessionId = 'new-1', cwd = '/tmp/demo') => client.request('_alma/zcode/planState', { sessionId, cwd });
    assert.deepEqual(await check(), { known: false });
    assert.equal(host.received.length, 0);
    await client.request('session/new', {});
    host.received.length = 0;
    assert.deepEqual(await check('other'), { known: false });
    assert.deepEqual(await check('new-1', '/other'), { known: false });
    assert.equal(host.received.length, 0);
    host.defaultResponses['session/read'] = { session: { sessionId: 'new-1', mode: 'guarded' }, runtime: { eventSeq: 83 } };
    host.defaultResponses['session/events'] = { events: [modeEvent(81, true), modeEvent(82, false)] };
    assert.deepEqual(await check(), { known: true, sessionId: 'new-1', mode: 'guarded', planEnabled: false });
    assert.deepEqual(
        host.received.map(frame => frame.method),
        ['session/read', 'session/events']
    );
    assert.deepEqual(host.received[1]?.params, { sessionId: 'new-1', afterSeq: 19, limit: 64 });
    assert.deepEqual(modeNotifications(client), []);
    for (const session of [
        { sessionId: 'wrong', mode: 'guarded', planEnabled: true },
        { sessionId: 'new-1', mode: 'guarded', planEnabled: true, workspace: { workspacePath: '/other' } },
        { sessionId: 'new-1', mode: 'guarded', planEnabled: true, parentSessionId: 'parent' },
        { sessionId: 'new-1', mode: 'guarded', planEnabled: 'invalid' },
    ]) {
        host.defaultResponses['session/read'] = { session, runtime: { eventSeq: 83 } };
        assert.deepEqual(await check(), { known: false });
    }
});

test('a read-only planState response racing a newer mode event is discarded', async t => {
    const { host, client } = bridge(t);
    await client.request('session/new', {});
    delete host.defaultResponses['session/read'];
    const request = client.request('_alma/zcode/planState', { sessionId: 'new-1', cwd: '/tmp/demo' });
    const read = await host.waitFor(f => f.method === 'session/read');
    host.push('session/event', modeEvent(4, true));
    host.respond(read.id!, { session: { sessionId: 'new-1', mode: 'guarded', planEnabled: false }, runtime: { eventSeq: 3 } });
    assert.deepEqual(await request, { known: false });
});

test('ZCode plan is a separate bit over the base mode, including on resume and after approval', async t => {
    const { host, client } = bridge(t);
    host.defaultResponses['session/resume'] = { session: { sessionId: 'new-1', mode: 'guarded' }, runtime: { eventSeq: 6 } };
    host.defaultResponses['session/events'] = { events: [modeEvent(5, true), modeEvent(3, false)] };
    const loaded = (await client.request('session/load', { sessionId: 'new-1' })) as { modes: { currentModeId: string } };
    assert.equal(loaded.modes.currentModeId, 'plan');
    const active = client.request('session/prompt', prompt);
    await host.waitFor(f => f.method === 'session/send');
    host.push('session/event', modeEvent(4, false));
    host.push('session/event', { ...modeEvent(7, false), sessionId: 'foreign' });
    host.push('session/event', { ...modeEvent(8, false), payload: { mode: 'guarded' } });
    host.push('session/event', modeEvent(9, false, 'unknown'));
    host.push('session/event', modeEvent(10, false));
    host.push('session/event', modeEvent(10, true));
    host.push('session/event', { seq: 11, sessionId: 'new-1', type: 'turn.completed', payload: {} });
    await active;
    assert.deepEqual(modeNotifications(client), ['guarded']);
});

test('a completed ExitPlanMode reads back the exact session if its mode notification was lost', async t => {
    const { host, client } = bridge(t);
    host.defaultResponses['session/create'] = { session: { sessionId: 'new-1', mode: 'plan' } };
    host.defaultResponses['session/read'] = { session: { sessionId: 'new-1', mode: 'guarded' }, runtime: { eventSeq: 8 } };
    host.defaultResponses['session/events'] = { events: [modeEvent(6, false)] };
    await client.request('session/new', {});
    const active = client.request('session/prompt', prompt);
    await host.waitFor(f => f.method === 'session/send');
    const tool = (seq: number, payload: object) => host.push('session/event', { seq, sessionId: 'new-1', type: 'tool.updated', payload });
    tool(4, { toolCallId: 'c', kind: 'scheduled', toolName: 'ExitPlanMode' });
    tool(7, { toolCallId: 'c', kind: 'result', result: { success: true } });
    host.push('session/event', { seq: 8, sessionId: 'new-1', type: 'turn.completed', payload: {} });
    await active;
    assert.deepEqual(modeNotifications(client), ['guarded']);
});

test('a rejection or a bare base mode cannot prove a plan exit', async t => {
    const { host, client } = bridge(t);
    host.defaultResponses['session/create'] = { session: { sessionId: 'new-1', mode: 'plan' } };
    host.defaultResponses['session/read'] = { session: { sessionId: 'new-1', mode: 'guarded' }, runtime: { eventSeq: 6 } };
    host.defaultResponses['session/events'] = { events: [{ ...modeEvent(2, false), sessionId: 'another' }] };
    await client.request('session/new', {});
    const active = client.request('session/prompt', prompt);
    await host.waitFor(f => f.method === 'session/send');
    host.push('session/event', {
        seq: 3,
        sessionId: 'new-1',
        type: 'tool.updated',
        payload: { toolCallId: 'no', toolName: 'ExitPlanMode', kind: 'result', result: { success: false } },
    });
    host.push('session/event', {
        seq: 4,
        sessionId: 'new-1',
        type: 'tool.updated',
        payload: { toolCallId: 'revise', toolName: 'ExitPlanMode', kind: 'result', result: { success: true } },
    });
    host.push('session/event', { seq: 6, sessionId: 'new-1', type: 'turn.completed', payload: {} });
    await active;
    assert.deepEqual(modeNotifications(client), []);
});

test('a delayed readback cannot overwrite a newer explicit plan or replay a previous exit', async t => {
    const { host, client } = bridge(t);
    host.defaultResponses['session/create'] = { session: { sessionId: 'new-1', mode: 'guarded' } };
    delete host.defaultResponses['session/read'];
    host.defaultResponses['session/events'] = { events: [modeEvent(1, false)] };
    await client.request('session/new', {});
    const active = client.request('session/prompt', prompt);
    await host.waitFor(f => f.method === 'session/send');
    const result = (seq: number) =>
        host.push('session/event', {
            seq,
            sessionId: 'new-1',
            type: 'tool.updated',
            payload: { kind: 'result', toolName: 'ExitPlanMode', toolCallId: 'review-' + seq, result: { success: true } },
        });
    host.push('session/event', modeEvent(2, true));
    result(3);
    const read = await host.waitFor(f => f.method === 'session/read');
    host.push('session/event', modeEvent(4, true));
    host.respond(read.id!, { session: { sessionId: 'new-1', mode: 'guarded', planEnabled: false }, runtime: { eventSeq: 3 } });
    host.defaultResponses['session/read'] = { session: { sessionId: 'new-1', mode: 'guarded' }, runtime: { eventSeq: 6 } };
    result(5);
    host.push('session/event', { seq: 6, sessionId: 'new-1', type: 'turn.completed', payload: {} });
    await active;
    assert.deepEqual(modeNotifications(client), ['plan']);
});

test('a cold resume reads only matching persisted plan evidence from the configured ZCode database', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'zcode-mode-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'db.sqlite');
    const { host, client } = bridge(t, { ZCODE_SESSION_DB_PATH: file });
    const resume = async (id: string) => {
        host.defaultResponses['session/resume'] = { session: { sessionId: id, mode: 'guarded' }, runtime: { eventSeq: 0 } };
        return (await client.request('session/load', { sessionId: id })) as {
            modes: { currentModeId: string; _meta?: { zcodePlanEnabled?: boolean } };
        };
    };
    assert.equal((await resume('missing')).modes._meta?.zcodePlanEnabled, undefined);
    assert.equal(existsSync(file), false);
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE session_entry (session_id TEXT, type TEXT, data TEXT)');
    db.exec(
        'CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, path TEXT, parent_id TEXT, time_archived INTEGER, time_deleted INTEGER, time_compacting INTEGER)'
    );
    const owner = db.prepare("INSERT INTO session VALUES(?,'/tmp/demo','/tmp/demo',NULL,NULL,NULL,NULL)");
    for (const id of ['active', 'done', 'stale', 'wrong-cwd', 'child', 'deleted', 'archived', 'compacting', 'duplicate']) owner.run(id);
    db.exec(`UPDATE session SET path='/another' WHERE id='wrong-cwd';
             UPDATE session SET parent_id='parent' WHERE id='child';
             UPDATE session SET time_deleted=1 WHERE id='deleted';
             UPDATE session SET time_archived=1 WHERE id='archived';
             UPDATE session SET time_compacting=1 WHERE id='compacting'`);
    const write = db.prepare("INSERT INTO session_entry VALUES(?,'runtime/execution_state',?)");
    write.run('active', JSON.stringify({ mode: 'guarded', planEnabled: true }));
    write.run('done', JSON.stringify({ mode: 'guarded', planEnabled: false }));
    write.run('stale', JSON.stringify({ mode: 'yolo', planEnabled: false }));
    const untrusted = ['wrong-cwd', 'child', 'deleted', 'archived', 'compacting', 'orphan', 'duplicate', 'duplicate'];
    for (const id of untrusted) write.run(id, JSON.stringify({ mode: 'guarded', planEnabled: false }));
    db.close();
    assert.equal((await resume('active')).modes.currentModeId, 'plan');
    assert.equal((await resume('done')).modes._meta?.zcodePlanEnabled, false);
    assert.equal((await resume('stale')).modes._meta?.zcodePlanEnabled, undefined);
    assert.equal((await resume('foreign')).modes._meta?.zcodePlanEnabled, undefined);
    for (const id of untrusted) assert.equal((await resume(id)).modes._meta?.zcodePlanEnabled, undefined, id);
});

test('ACP refuses an unsubscribed new or resumed session and accepts a later successful load', async t => {
    const { host, client } = bridge(t);
    delete host.defaultResponses['session/subscribe'];
    const created = client.request('session/new', {});
    const subscribe = await host.waitFor(f => f.method === 'session/subscribe');
    host.respondError(subscribe.id!, 'ZCODE_DENIED', 'subscription denied');
    await assert.rejects(created, /subscription denied/);
    await assert.rejects(client.request('session/prompt', prompt), /Unknown session/);
    await assert.rejects(client.request('session/load', { sessionId: 'new-1' }), /session\/subscribe.*timed out/);
    host.defaultResponses['session/subscribe'] = {};
    await client.request('session/load', { sessionId: 'new-1' });
    host.exit();
    await assert.rejects(client.request('session/set_mode', { sessionId: 'new-1', modeId: 'plan' }), /Unknown session/);
});

test('ACP bounds start, send, turn and interaction waits and rejects stale prompt completions', async t => {
    const { host, client } = bridge(t);
    delete host.defaultResponses['session/list'];
    await assert.rejects(client.request('session/new', {}), /session\/list.*timed out/);
    host.defaultResponses['session/list'] = {};
    await client.request('session/new', {});
    delete host.defaultResponses['session/send'];
    await assert.rejects(client.request('session/prompt', prompt), /session\/send.*timed out/);
    host.defaultResponses['session/send'] = {};
    await client.request('session/load', { sessionId: 'new-1' });
    const request = host.serverRequest('interaction/requestPermission', { sessionId: 'new-1', requestId: 'r' });
    assert.deepEqual((await host.waitFor(f => f.id === request, 500)).result, { action: 'decline' });
    host.defaultResponses['session/stop'] = {};
    await assert.rejects(client.request('session/prompt', prompt), /prompt.*timed out/);
    assert.ok(host.received.some(f => f.method === 'session/stop'));
    host.push('session/event', { seq: 1, sessionId: 'new-1', type: 'turn.completed', payload: { response: 'late' } });
    assert.equal(client.notifications.length, 0);
});

test('ACP fails the pending turn immediately on exit and does not require a send reply to cancel', async t => {
    const { host, client } = bridge(t);
    await client.request('session/new', {});
    const active = client.request('session/prompt', prompt);
    await host.waitFor(f => f.method === 'session/send');
    host.exit();
    await assert.rejects(active, /app-server exited/);
    await assert.rejects(client.request('session/prompt', prompt), /Unknown session/);
});

test('ACP cancel waits for the ZCode terminal event, falls back on stop timeout, and keeps the session', async t => {
    const { host, client } = bridge(t);
    await client.request('session/new', {});
    host.defaultResponses['session/stop'] = {};

    // 取消请求已返回，但 ZCode 回合还没到终态：ACP prompt 仍悬着，避免下一条 prompt 撞 -32010。
    const first = client.request('session/prompt', prompt);
    await host.waitFor(f => f.method === 'session/send');
    let firstSettled = false;
    void first.then(() => {
        firstSettled = true;
    });
    client.notify('session/cancel', { sessionId: 'new-1' });
    await host.waitFor(f => f.method === 'session/stop');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(firstSettled, false, 'cancel must wait for the terminal event');
    host.push('session/event', { seq: 1, sessionId: 'new-1', turnId: 't1', type: 'turn.completed', payload: { resultType: 'cancelled' } });
    assert.deepEqual(await first, { stopReason: 'cancelled' });

    // session/stop 超时：不删会话；兜底兑现 cancelled，之后新 prompt 仍可发送。
    delete host.defaultResponses['session/stop'];
    const second = client.request('session/prompt', { sessionId: 'new-1', prompt: [{ type: 'text', text: 'second' }] });
    await host.waitFor(f => f.method === 'session/send' && f.params!.content === 'second');
    client.notify('session/cancel', { sessionId: 'new-1' });
    assert.deepEqual(await second, { stopReason: 'cancelled' });
    const third = client.request('session/prompt', { sessionId: 'new-1', prompt: [{ type: 'text', text: 'third' }] });
    await host.waitFor(f => f.method === 'session/send' && f.params!.content === 'third');
    host.push('session/event', { seq: 2, sessionId: 'new-1', turnId: 't2', type: 'turn.completed', payload: { response: 'ok' } });
    assert.deepEqual(await third, { stopReason: 'end_turn' });
});

test('ACP retries a follow-up prompt while ZCode is still clearing the cancelled turn', async t => {
    const { host, client } = bridge(t);
    delete host.defaultResponses['session/send'];
    await client.request('session/new', {});
    let busyFrames = 0;
    host.responder = frame => {
        if (frame.method === 'session/send' && frame.params?.content === 'steer') {
            if (busyFrames < 2) {
                busyFrames += 1;
                host.respondError(frame.id!, '-32010', 'A prompt is already running for this session');
                return undefined;
            }
            return {};
        }
        return undefined;
    };
    const promptResult = client.request('session/prompt', { sessionId: 'new-1', prompt: [{ type: 'text', text: 'steer' }] });
    await host.waitFor(f => f.method === 'session/send' && f.params!.content === 'steer');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(busyFrames, 2, 'retries on -32010');
    assert.ok(host.received.filter(f => f.method === 'session/send' && f.params?.content === 'steer').length >= 3);
    host.push('session/event', { seq: 1, sessionId: 'new-1', turnId: 't1', type: 'turn.completed', payload: { response: 'done' } });
    assert.deepEqual(await promptResult, { stopReason: 'end_turn' });
});

test('ACP deduplicates reannounced questions, caches the answer, and maps skip/cancel safely', async t => {
    const { host, client } = bridge(t);
    delete host.defaultResponses['session/send'];
    host.responder = frame => (frame.method === 'session/send' ? {} : undefined);
    await client.request('session/new', {});
    const question = {
        sessionId: 'new-1',
        requestId: 'q-dedupe',
        toolCallId: 'call-1',
        toolName: 'AskUserQuestion',
        questions: [{ question: '选哪个？', header: '选择', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }],
        schema: { interaction: 'question' },
    };
    host.serverRequest('interaction/requestUserInput', question);
    const firstRequest = await eventually(() => client.requests.find(item => item.method === 'session/request_permission') ?? null);
    // ZCode 每秒重发同一 requestId，只换 JSON-RPC server id。
    host.serverRequest('interaction/requestUserInput', question);
    host.serverRequest('interaction/requestUserInput', question);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(client.requests.filter(item => item.method === 'session/request_permission').length, 1, 'reannouncement must not create another card');
    client.respond(firstRequest.id, {
        outcome: { outcome: 'selected', optionId: 'allow_once', _meta: { claudeCode: { askUserQuestion: { answers: { '选哪个？': 'B' } } } } },
    });
    const responses = () => host.received.filter(frame => frame.id?.startsWith('server-') && frame.result !== undefined);
    await eventually(() => (responses().length >= 3 ? true : null));
    for (const response of responses().slice(0, 3)) {
        assert.deepEqual(response.result, { action: 'accept', content: { answers: { '选哪个？': 'B' } } });
    }
    // 迟到重发直接回放缓存结果，不再向 ACP 发请求。
    host.serverRequest('interaction/requestUserInput', question);
    await eventually(() => (responses().length >= 4 ? true : null));
    assert.deepEqual(responses().at(-1)!.result, { action: 'accept', content: { answers: { '选哪个？': 'B' } } });
    assert.equal(client.requests.filter(item => item.method === 'session/request_permission').length, 1);

    // selected allow 但没有答案（Alma 的 skip/decline/timeout）：必须是 decline，不能 accept 空答案。
    const skippedParams = { ...question, requestId: 'q-skip', toolCallId: 'call-2' };
    host.serverRequest('interaction/requestUserInput', skippedParams);
    const skippedRequest = await eventually(
        () => client.requests.find(item => item.id !== firstRequest.id && item.method === 'session/request_permission') ?? null
    );
    client.respond(skippedRequest.id, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    await eventually(() => {
        const match = host.received.find(frame => JSON.stringify(frame.result ?? {}) === '{"action":"decline"}');
        return match ?? null;
    });

    // ACP cancelled → ZCode cancel。
    const cancelledParams = { ...question, requestId: 'q-cancel', toolCallId: 'call-3' };
    host.serverRequest('interaction/requestUserInput', cancelledParams);
    const cancelledRequest = await eventually(
        () => client.requests.find(item => item.id !== firstRequest.id && item.id !== skippedRequest.id && item.method === 'session/request_permission') ?? null
    );
    client.respond(cancelledRequest.id, { outcome: { outcome: 'cancelled' } });
    await eventually(() => host.received.find(frame => JSON.stringify(frame.result ?? {}) === '{"action":"cancel"}') ?? null);
});

test('ACP runtime preferences explicitly keep ZCode question auto-resolution off', async t => {
    const { host, client } = bridge(t);
    await client.request('session/new', {});
    host.serverRequest('session/requestRuntimePreferences', { sessionId: 'new-1' });
    const response = await eventually(
        () =>
            host.received.find(
                frame =>
                    frame.result !== undefined &&
                    typeof frame.result === 'object' &&
                    (frame.result as Record<string, unknown>).askUserQuestionAutoResolutionEnabled !== undefined
            ) ?? null
    );
    assert.deepEqual(response.result, { nativeSearchEnhancementsEnabled: false, askUserQuestionAutoResolutionEnabled: false });
});

test('ACP load restores model options and distinguishes failed results and replayed events', async t => {
    const { host, client } = bridge(t);
    host.defaultResponses['session/resume'] = {
        session: { sessionId: 'new-1', mode: 'plan' },
        settings: {
            model: {
                current: { providerId: 'p', modelId: 'm', options: { reasoningLevel: 'high' } },
                available: [
                    {
                        ref: { providerId: 'p', modelId: 'm' },
                        reasoning: {
                            defaultLevel: 'low',
                            levels: [{ value: 'low' }, { value: 'high' }],
                        },
                    },
                ],
            },
        },
    };
    const loaded = (await client.request('session/load', { sessionId: 'new-1' })) as {
        models: { currentModelId: string };
        modes: { currentModeId: string };
        configOptions: { currentValue: string }[];
    };
    assert.equal(loaded.models.currentModelId, 'p:m');
    assert.equal(loaded.modes.currentModeId, 'plan');
    assert.equal(loaded.configOptions.find(o => 'category' in o && o.category === 'thought_level')?.currentValue, 'high');
    const set = (value: string) => client.request('session/set_config_option', { sessionId: 'new-1', configId: 'reasoning_effort', value });
    await assert.rejects(set('unknown'), /reasoning/);
    await set('low');
    assert.deepEqual(host.lastRequest().params!.model, { providerId: 'p', modelId: 'm', options: { reasoningLevel: 'low' } });
    const active = client.request('session/prompt', prompt);
    await host.waitFor(f => f.method === 'session/send');
    host.push('session/event', { seq: 10, sessionId: 'new-1', turnId: 'fresh', type: 'turn.started' });
    host.push('session/event', { seq: 9, sessionId: 'new-1', turnId: 'old', type: 'turn.completed', payload: { response: 'replay' } });
    host.push('session/event', {
        seq: 11,
        sessionId: 'new-1',
        turnId: 'fresh',
        type: 'turn.completed',
        payload: { resultType: 'failed', error: { message: 'failed turn' } },
    });
    await assert.rejects(active, /failed turn/);
    assert.equal(client.notifications.length, 0);
});

/** 测试用 ACP 客户端：通过内存流发请求/响应并收集通知与反向请求。 */
class AcpTestClient {
    /** 写入桥的流。 */
    readonly input = new PassThrough();
    /** 桥写入的流。 */
    readonly output = new PassThrough();
    /** 收到的通知。 */
    readonly notifications: { method: string; params: Record<string, unknown> }[] = [];
    /** 桥发来的反向请求。 */
    readonly requests: { id: string; method: string; params: Record<string, unknown> }[] = [];
    /** 未决请求。 */
    readonly #pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    /** 请求 id 计数。 */
    #nextId = 0;

    /** 开始读取桥输出。 */
    constructor() {
        const reader = createInterface({ input: this.output, crlfDelay: Infinity });
        reader.on('line', line => {
            const trimmed = line.trim();
            if (trimmed === '') return;
            const message = JSON.parse(trimmed) as Record<string, unknown>;
            if (message.id !== undefined && typeof message.method === 'string') {
                this.requests.push({ id: String(message.id), method: message.method, params: (message.params ?? {}) as Record<string, unknown> });
                return;
            }
            if (message.id !== undefined) {
                const pending = this.#pending.get(String(message.id));
                if (pending === undefined) return;
                this.#pending.delete(String(message.id));
                if (message.error !== undefined) {
                    const error = message.error as Record<string, unknown>;
                    pending.reject(new Error(typeof error.message === 'string' ? error.message : 'error'));
                } else {
                    pending.resolve(message.result);
                }
                return;
            }
            if (typeof message.method === 'string') {
                this.notifications.push({ method: message.method, params: (message.params ?? {}) as Record<string, unknown> });
            }
        });
    }

    /**
     * 发送一次 ACP 请求。
     *
     * @param method - 方法名。
     * @param params - 参数。
     * @returns 对端 result。
     */
    request(method: string, params: unknown): Promise<unknown> {
        const id = `c-${this.#nextId}`;
        this.#nextId += 1;
        return new Promise((resolve, reject) => {
            this.#pending.set(id, { resolve, reject });
            this.input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
    }

    /**
     * 发送一条通知。
     *
     * @param method - 方法名。
     * @param params - 参数。
     */
    notify(method: string, params: unknown): void {
        this.input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    }

    /**
     * 应答桥发来的反向请求。
     *
     * @param id - 请求 id。
     * @param result - 结果。
     */
    respond(id: string, result: unknown): void {
        this.input.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
    }
}

/**
 * 轮询直到条件成立。
 *
 * @param read - 条件读取器。
 * @param timeoutMs - 超时。
 * @returns 条件值。
 */
async function eventually<T>(read: () => T | null, timeoutMs = 2_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = read();
        if (value !== null) return value;
        if (Date.now() > deadline) throw new Error('condition timeout');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

test('ZCode ACP 桥：initialize → session/new → prompt → 权限/提问 → 模型/取消', async () => {
    const host = new FakeZcodeHost();
    host.responder = frame => {
        if (frame.method === 'session/create') {
            return {
                session: {
                    sessionId: 'zs-1',
                    status: 'idle',
                    title: '新会话',
                    createdAt: 1,
                    updatedAt: 1,
                    mode: 'build',
                    workspace: { workspaceKey: '/tmp/demo', workspacePath: '/tmp/demo' },
                },
                settings: {
                    model: {
                        available: [
                            {
                                ref: { providerId: 'p1', modelId: 'm1' },
                                label: 'Model One',
                                providerLabel: 'Provider One',
                                reasoning: { levels: [{ value: 'low', label: 'Low' }], defaultLevel: 'low' },
                            },
                        ],
                        current: { providerId: 'p1', modelId: 'm1' },
                    },
                },
            };
        }
        if (frame.method === 'session/send') return {};
        if (
            frame.method === 'session/setModel' ||
            frame.method === 'session/setMode' ||
            frame.method === 'session/subscribe' ||
            frame.method === 'session/stop'
        )
            return {};
        if (frame.method === 'session/read') return { projection: { backgroundJobs: [] } };
        return undefined;
    };
    const client = new AcpTestClient();
    const server = new ZcodeAcpServer({
        zcodeEntry: 'fake.cjs',
        cwd: '/tmp/demo',
        input: client.input,
        output: client.output,
        spawnImpl: fakeSpawnFactory(host) as never,
        log: () => {},
        cancelSettleTimeoutMs: 50,
        backgroundSettleMs: 5,
        backgroundCheckTimeoutMs: 40,
    });
    server.start();
    try {
        const init = (await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} })) as Record<string, unknown>;
        assert.equal(init.protocolVersion, 1);
        assert.deepEqual(init.agentCapabilities, { loadSession: true, _meta: { zcodeSubagents: true } });

        const created = (await client.request('session/new', { cwd: '/tmp/demo', mcpServers: [] })) as Record<string, unknown>;
        assert.equal(created.sessionId, 'zs-1');
        assert.equal((created.models as { currentModelId: string }).currentModelId, 'p1:m1');
        assert.equal((created.models as { availableModels: { modelId: string }[] }).availableModels[0]!.modelId, 'p1:m1');
        const modelOptions = (created.configOptions as { id?: string; options?: { value: string; description?: string }[] }[]).find(
            option => option.id === 'model'
        )?.options;
        assert.equal(modelOptions?.[0]?.value, 'p1:m1');
        assert.equal(modelOptions?.[0]?.description, 'Provider One');
        const modes = created.modes as { currentModeId: string; availableModes: { id: string }[] };
        assert.equal(modes.currentModeId, 'build');
        assert.ok(modes.availableModes.some(mode => mode.id === 'plan'));
        const createFrame = host.received.find(frame => frame.method === 'session/create')!;
        assert.equal((createFrame.params!.workspace as { workspacePath: string }).workspacePath, '/tmp/demo');

        const promptPromise = client.request('session/prompt', { sessionId: 'zs-1', prompt: [{ type: 'text', text: '你好' }] });
        const sendFrame = await host.waitFor(frame => frame.method === 'session/send');
        assert.equal(sendFrame.params!.content, '你好');
        host.push('session/event', { seq: 1, sessionId: 'zs-1', turnId: 'turn-1', type: 'turn.started', timestamp: 1, payload: { input: '你好' } });
        host.push('session/event', {
            seq: 2,
            sessionId: 'zs-1',
            type: 'tool.updated',
            timestamp: 2,
            payload: { toolCallId: 'call-1', toolName: 'Bash', input: { command: 'ls' } },
        });
        host.push('session/event', { seq: 3, sessionId: 'zs-1', type: 'turn.completed', timestamp: 3, payload: { response: '完成' } });
        const promptResult = (await promptPromise) as Record<string, unknown>;
        assert.deepEqual(promptResult, { stopReason: 'end_turn' });
        await eventually(() =>
            client.notifications.some(
                item => item.method === 'session/update' && (item.params.update as { sessionUpdate?: string }).sessionUpdate === 'agent_message_chunk'
            )
                ? true
                : null
        );
        const updates = client.notifications.map(item => item.params.update as { sessionUpdate: string; toolCallId?: string; content?: { text: string } });
        assert.ok(updates.some(update => update.sessionUpdate === 'tool_call' && update.toolCallId === 'call-1'));
        const textUpdate = updates.find(update => update.sessionUpdate === 'agent_message_chunk');
        assert.equal(textUpdate?.content?.text, '完成');

        // 权限反向请求。
        host.serverRequest('interaction/requestPermission', {
            sessionId: 'zs-1',
            requestId: 'r1',
            toolCallId: 'call-2',
            toolName: 'Bash',
            input: { command: 'rm -rf build' },
        });
        const permissionRequest = await eventually(() => client.requests.find(item => item.method === 'session/request_permission') ?? null);
        assert.equal((permissionRequest.params.toolCall as { title: string }).title, 'Bash');
        client.respond(permissionRequest.id, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
        await eventually(() => (host.received.some(frame => (frame.result as { optionId?: string } | undefined)?.optionId === 'allowOnce') ? true : null));

        // 提问反向请求（Claude _meta 形状）。
        host.serverRequest('interaction/requestUserInput', {
            sessionId: 'zs-1',
            requestId: 'q1',
            toolCallId: 'call-3',
            toolName: 'AskUserQuestion',
            questions: [{ question: '选哪个？', header: '选择', options: [{ label: 'A' }], multiSelect: false }],
            schema: { interaction: 'question' },
        });
        const questionRequest = await eventually(
            () =>
                client.requests.find(item => item.method === 'session/request_permission' && JSON.stringify(item.params._meta ?? {}).includes('选哪个？')) ??
                null
        );
        const meta = questionRequest.params._meta as { claudeCode: { askUserQuestion: { questions: { question: string }[] } } };
        assert.equal(meta.claudeCode.askUserQuestion.questions[0]!.question, '选哪个？');
        client.respond(questionRequest.id, {
            outcome: {
                outcome: 'selected',
                optionId: 'allow_once',
                _meta: { claudeCode: { askUserQuestion: { answers: { '选哪个？': 'A' } } } },
            },
        });
        await eventually(() => (host.received.some(frame => JSON.stringify(frame.result ?? {}).includes('"answers":{"选哪个？":"A"}')) ? true : null));

        // 模型与模式切换：ZCode 要求带推理档位的模型补上默认 reasoningLevel。
        await client.request('session/set_model', { sessionId: 'zs-1', modelId: 'p1:m1' });
        const setModel = host.received.find(frame => frame.method === 'session/setModel')!;
        assert.deepEqual(setModel.params!.model, { providerId: 'p1', modelId: 'm1', options: { reasoningLevel: 'low' } });
        await client.request('session/set_mode', { sessionId: 'zs-1', modeId: 'plan' });
        const setMode = host.received.find(frame => frame.method === 'session/setMode')!;
        assert.equal(setMode.params!.mode, 'plan');

        // 取消进行中的 prompt。
        const cancelPrompt = client.request('session/prompt', { sessionId: 'zs-1', prompt: [{ type: 'text', text: '长任务' }] });
        await host.waitFor(frame => frame.method === 'session/send' && frame.params!.content === '长任务');
        client.notify('session/cancel', { sessionId: 'zs-1' });
        const cancelled = (await cancelPrompt) as Record<string, unknown>;
        assert.deepEqual(cancelled, { stopReason: 'cancelled' });
        assert.ok(host.received.some(frame => frame.method === 'session/stop'));

        // 失败回合：turn.failed 拒绝进行中的 prompt，而不是一直挂着。
        const failedPrompt = client.request('session/prompt', { sessionId: 'zs-1', prompt: [{ type: 'text', text: '会失败' }] });
        await host.waitFor(frame => frame.method === 'session/send' && frame.params!.content === '会失败');
        host.push('session/event', {
            seq: 4,
            sessionId: 'zs-1',
            turnId: 'turn-2',
            type: 'turn.failed',
            timestamp: 4,
            payload: { error: { type: 'billing_error', message: 'Insufficient Balance' }, turnPhase: 'streaming' },
        });
        await assert.rejects(failedPrompt, /Insufficient Balance/);

        // turn.completed 的 resultType=cancelled 映射为 cancelled 停止原因。
        const cancelledResultPrompt = client.request('session/prompt', { sessionId: 'zs-1', prompt: [{ type: 'text', text: '被取消' }] });
        await host.waitFor(frame => frame.method === 'session/send' && frame.params!.content === '被取消');
        host.push('session/event', {
            seq: 5,
            sessionId: 'zs-1',
            turnId: 'turn-3',
            type: 'turn.completed',
            timestamp: 5,
            payload: { response: '', resultType: 'cancelled' },
        });
        assert.deepEqual(await cancelledResultPrompt, { stopReason: 'cancelled' });
    } finally {
        await server.close();
    }
});

test('ACP streams ZCode reasoning and answer chunks without duplicating the completed response', async t => {
    const { host, client } = bridge(t);
    const created = (await client.request('session/new', { cwd: '/tmp/demo', mcpServers: [] })) as { sessionId: string };
    const updatesFrom = (start: number) =>
        client.notifications
            .slice(start)
            .filter(item => item.method === 'session/update')
            .map(item => item.params.update as { sessionUpdate: string; content?: { type?: string; text?: string } });

    const first = client.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: '算一下' }] });
    await host.waitFor(frame => frame.method === 'session/send' && frame.params!.content === '算一下');
    host.push('session/event', { seq: 1, sessionId: created.sessionId, turnId: 't1', type: 'turn.started', payload: { input: '算一下' } });
    host.push('session/event', {
        seq: 2,
        sessionId: created.sessionId,
        turnId: 't1',
        type: 'model.streaming',
        payload: { assistantMessageId: 'a1', kind: 'reasoning_start' },
    });
    host.push('session/event', {
        seq: 3,
        sessionId: created.sessionId,
        turnId: 't1',
        type: 'model.streaming',
        payload: { assistantMessageId: 'a1', kind: 'reasoning_delta', delta: '先算' },
    });
    host.push('session/event', {
        seq: 4,
        sessionId: created.sessionId,
        turnId: 't1',
        type: 'model.streaming',
        payload: { assistantMessageId: 'a1', kind: 'reasoning_delta', delta: '乘法' },
    });
    host.push('session/event', {
        seq: 5,
        sessionId: created.sessionId,
        turnId: 't1',
        type: 'model.streaming',
        payload: { assistantMessageId: 'a1', kind: 'text_delta', delta: '391' },
    });
    host.push('session/event', {
        seq: 6,
        sessionId: created.sessionId,
        turnId: 't1',
        type: 'model.streaming',
        payload: { assistantMessageId: 'a1', kind: 'text_delta', delta: '。' },
    });
    host.push('session/event', {
        seq: 7,
        sessionId: created.sessionId,
        turnId: 't1',
        type: 'turn.completed',
        payload: { response: '391。', resultType: 'success' },
    });
    assert.deepEqual(await first, { stopReason: 'end_turn' });
    await eventually(() => (updatesFrom(0).length >= 4 ? true : null));
    assert.deepEqual(updatesFrom(0), [
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先算' } },
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '乘法' } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '391' } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '。' } },
    ]);

    // 完成事件只用来补流式期间没发过的尾巴，不重复已发正文。
    const beforeSecond = client.notifications.length;
    const second = client.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: '继续' }] });
    await host.waitFor(frame => frame.method === 'session/send' && frame.params!.content === '继续');
    host.push('session/event', { seq: 8, sessionId: created.sessionId, turnId: 't2', type: 'turn.started', payload: { input: '继续' } });
    host.push('session/event', {
        seq: 9,
        sessionId: created.sessionId,
        turnId: 't2',
        type: 'model.streaming',
        payload: { assistantMessageId: 'a2', kind: 'text_delta', delta: '前半' },
    });
    host.push('session/event', {
        seq: 10,
        sessionId: created.sessionId,
        turnId: 't2',
        type: 'turn.completed',
        payload: { response: '前半后半', resultType: 'success' },
    });
    assert.deepEqual(await second, { stopReason: 'end_turn' });
    await eventually(() => (updatesFrom(beforeSecond).length >= 2 ? true : null));
    assert.deepEqual(updatesFrom(beforeSecond), [
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '前半' } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后半' } },
    ]);
});

test('ACP carries streamed tool input and readable results for real ZCode tool events', async t => {
    const { host, client } = bridge(t);
    const created = (await client.request('session/new', { cwd: '/tmp/demo', mcpServers: [] })) as { sessionId: string };
    const toolUpdates = () =>
        client.notifications
            .filter(item => item.method === 'session/update')
            .map(item => item.params.update as Record<string, unknown>)
            .filter(update => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update');
    const textChunks = () =>
        client.notifications
            .filter(item => item.method === 'session/update')
            .map(item => item.params.update as { sessionUpdate: string })
            .filter(update => update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk');

    const turn = client.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: '跑一下' }] });
    await host.waitFor(frame => frame.method === 'session/send' && frame.params!.content === '跑一下');
    let seq = 0;
    const push = (type: string, payload: Record<string, unknown>) =>
        host.push('session/event', { seq: ++seq, sessionId: created.sessionId, turnId: 't1', type, timestamp: seq, payload });
    push('turn.started', { input: '跑一下' });
    // Bash：参数先在 model.streaming 里流式到达，scheduled 事件只剩 inputOmitted。
    push('model.streaming', { assistantMessageId: 'a1', kind: 'tool_input_start', toolCallId: 'c1', toolName: 'Bash', delta: '', done: false });
    push('model.streaming', { assistantMessageId: 'a1', kind: 'tool_input_delta', toolCallId: 'c1', delta: '{"command":"git status' });
    push('model.streaming', { assistantMessageId: 'a1', kind: 'tool_input_delta', toolCallId: 'c1', delta: '","cwd":"/tmp/demo"}' });
    push('model.streaming', { assistantMessageId: 'a1', kind: 'tool_input_end', toolCallId: 'c1', delta: '', done: true });
    push('model.streaming', {
        assistantMessageId: 'a1',
        kind: 'tool_call',
        toolCallId: 'c1',
        toolName: 'Bash',
        input: { command: 'git status', cwd: '/tmp/demo' },
        done: true,
    });
    push('tool.updated', { toolCallId: 'c1', toolName: 'Bash', kind: 'scheduled', inputOmitted: true, inputRef: 'model_stream', inputByteLength: 40 });
    push('tool.updated', { toolCallId: 'c1', kind: 'started', startedAt: 1 });
    push('tool.updated', { toolCallId: 'c1', kind: 'progress', elapsedMs: 5, stdoutTail: 'On branch main' });
    // 没有输出的进度也发一条 in_progress update：桌面靠事件判活，不能把长命令当成无声。
    push('tool.updated', {
        toolCallId: 'c1',
        kind: 'progress',
        elapsedMs: 10,
        outputPreview: { text: 'nothing to commit', totalLines: 1, totalBytes: 17, linesEstimated: false },
    });
    push('tool.updated', { toolCallId: 'c1', kind: 'progress', elapsedMs: 12 });
    push('tool.updated', {
        toolCallId: 'c1',
        kind: 'result',
        result: { success: true, content: 'On branch main\nnothing to commit', perf: { wallMs: 12 } },
        duration: 12,
    });
    push('tool.updated', { toolCallId: 'c1', kind: 'scheduled', toolName: 'Bash', input: { command: 'ls' } });
    push('tool.updated', { kind: 'batch', toolCallIds: ['c1'], successCount: 1, errorCount: 0 });
    // Write：只有 deltas、没有 tool_call 事件，参数从 deltas 解析；result.success=false 记为失败。
    push('model.streaming', { assistantMessageId: 'a1', kind: 'tool_input_start', toolCallId: 'c2', toolName: 'Write' });
    push('model.streaming', { assistantMessageId: 'a1', kind: 'tool_input_delta', toolCallId: 'c2', delta: '{"file_path":"/tmp/demo/a.txt","content":"hi"}' });
    push('model.streaming', { assistantMessageId: 'a1', kind: 'tool_input_end', toolCallId: 'c2' });
    push('tool.updated', { toolCallId: 'c2', kind: 'scheduled', inputOmitted: true, inputRef: 'model_stream' });
    push('tool.updated', { toolCallId: 'c2', kind: 'error', error: { type: 'EACCES', message: 'permission denied', detail: 'open /tmp/demo/a.txt' } });
    // 被拒绝的调用：permission.resolved deny 收尾，不再有结果。
    push('model.streaming', { assistantMessageId: 'a1', kind: 'tool_call', toolCallId: 'c3', toolName: 'WebFetch', input: { url: 'https://example.com' } });
    push('tool.updated', { toolCallId: 'c3', toolName: 'WebFetch', kind: 'scheduled', inputOmitted: true });
    push('permission.resolved', { requestId: 'perm-1', toolCallId: 'c3', decision: 'deny', reason: 'User declined' });
    // 没经过 scheduled 的结果：单条终态 tool_call 带文本输出。
    push('tool.updated', { toolCallId: 'c4', toolName: 'Read', kind: 'result', result: { success: true, content: 'file body' }, duration: 1 });
    push('turn.completed', { response: '完成', resultType: 'success' });
    assert.deepEqual(await turn, { stopReason: 'end_turn' });
    await eventually(() => (toolUpdates().length >= 10 ? true : null));
    assert.deepEqual(toolUpdates(), [
        {
            sessionUpdate: 'tool_call',
            toolCallId: 'c1',
            title: 'Bash',
            kind: 'execute',
            status: 'in_progress',
            rawInput: { command: 'git status', cwd: '/tmp/demo' },
        },
        {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c1',
            status: 'in_progress',
            content: [{ type: 'content', content: { type: 'text', text: 'On branch main' } }],
        },
        {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c1',
            status: 'in_progress',
            content: [{ type: 'content', content: { type: 'text', text: 'nothing to commit' } }],
        },
        { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress' },
        {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c1',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'On branch main\nnothing to commit' } }],
        },
        {
            sessionUpdate: 'tool_call',
            toolCallId: 'c2',
            title: 'Write',
            kind: 'edit',
            status: 'in_progress',
            rawInput: { file_path: '/tmp/demo/a.txt', content: 'hi' },
        },
        {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c2',
            status: 'failed',
            content: [{ type: 'content', content: { type: 'text', text: 'permission denied\nopen /tmp/demo/a.txt' } }],
        },
        {
            sessionUpdate: 'tool_call',
            toolCallId: 'c3',
            title: 'WebFetch',
            kind: 'search',
            status: 'in_progress',
            rawInput: { url: 'https://example.com' },
        },
        {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c3',
            status: 'failed',
            content: [{ type: 'content', content: { type: 'text', text: 'User declined' } }],
        },
        {
            sessionUpdate: 'tool_call',
            toolCallId: 'c4',
            title: 'Read',
            kind: 'read',
            status: 'completed',
            rawInput: {},
            rawOutput: 'file body',
        },
    ]);
    // 工具参数的流式片段不会当成正文或思考泄漏出去。
    assert.deepEqual(
        textChunks().map(chunk => chunk.sessionUpdate),
        ['agent_message_chunk']
    );
});

test('only a matching recreation after a missing resume can authorize draft initialization', async t => {
    const { host, client } = bridge(t);
    const load = () => client.request('session/load', { sessionId: 'old-id', cwd: '/tmp/demo' });
    host.defaultResponses['session/resume'] = { session: { sessionId: 'old-id', mode: 'build' } };
    assert.equal(((await load()) as { _meta?: unknown })._meta, undefined);
    host.received.length = 0;
    delete host.defaultResponses['session/subscribe'];
    const failed = load();
    const subscribe = await host.waitFor(frame => frame.method === 'session/subscribe');
    host.respondError(subscribe.id!, 'ZCODE_SESSION_NOT_FOUND', 'Session not found: old-id');
    await assert.rejects(failed);
    assert.ok(!host.received.some(frame => frame.method === 'session/create'));
    host.defaultResponses['session/subscribe'] = {};
    delete host.defaultResponses['session/resume'];
    for (const session of [
        { sessionId: 'other', mode: 'build' },
        { sessionId: 'old-id', mode: 'build', workspace: { workspacePath: '/other' } },
        { sessionId: 'old-id', mode: 'build', parentSessionId: 'parent' },
        { sessionId: 'old-id', mode: 'build', planEnabled: true },
        { sessionId: 'old-id', mode: 'unknown' },
    ]) {
        host.received.length = 0;
        host.defaultResponses['session/create'] = { session };
        const request = load();
        const resume = await host.waitFor(frame => frame.method === 'session/resume');
        host.respondError(resume.id!, 'ZCODE_SESSION_NOT_FOUND', 'Session not found: old-id');
        await assert.rejects(request);
    }
});

test('ACP load recreates an unpersisted ZCode session under the same ACP id', async t => {
    const { host, client } = bridge(t);
    delete host.defaultResponses['session/resume'];
    host.defaultResponses['session/create'] = {
        session: { sessionId: 'old-id', mode: 'build' },
        settings: {
            model: {
                current: { providerId: 'official', modelId: 'GLM-5.4' },
                available: [{ ref: { providerId: 'official', modelId: 'GLM-5.4' }, label: 'GLM-5.4' }],
            },
        },
    };
    const loading = client.request('session/load', { sessionId: 'old-id', cwd: '/tmp/demo' });
    const resume = await host.waitFor(frame => frame.method === 'session/resume');
    host.respondError(resume.id!, 'ZCODE_SESSION_NOT_FOUND', 'Session not found: old-id');
    const loaded = (await loading) as { models: { currentModelId: string }; _meta?: { almaRecreatedSessionId?: string } };
    assert.equal(loaded._meta?.almaRecreatedSessionId, 'old-id');
    assert.equal(loaded.models.currentModelId, 'official:GLM-5.4');
    const created = host.received.find(frame => frame.method === 'session/create');
    assert.equal(created?.params?.sessionId, 'old-id');
    const subscribe = await host.waitFor(frame => frame.method === 'session/subscribe' && frame.params?.sessionId === 'old-id');
    assert.ok(subscribe);

    const active = client.request('session/prompt', { sessionId: 'old-id', prompt: [{ type: 'text', text: '你好' }] });
    const send = await host.waitFor(frame => frame.method === 'session/send');
    assert.equal(send.params?.sessionId, 'old-id');
    host.push('session/event', { seq: 1, sessionId: 'old-id', type: 'turn.completed', payload: { response: '官方回复' } });
    assert.deepEqual(await active, { stopReason: 'end_turn' });
    const update = client.notifications.find(item => item.method === 'session/update');
    assert.equal(update?.params.sessionId, 'old-id');
});

test('ACP forwards ACP image blocks as ZCode session/send image attachments', async t => {
    const { host, client } = bridge(t);
    await client.request('session/new', {});
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
    const active = client.request('session/prompt', {
        sessionId: 'new-1',
        prompt: [
            { type: 'text', text: '看图' },
            { type: 'image', mimeType: 'image/png', data: png },
            { type: 'image', mimeType: 'image/jpeg', data: 'not base64!' },
        ],
    });
    const send = await host.waitFor(frame => frame.method === 'session/send');
    assert.equal(send.params?.content, '看图');
    assert.deepEqual(send.params?.attachments, [
        {
            type: 'image',
            filename: 'image-1.png',
            mimeType: 'image/png',
            sizeBytes: 4,
            content: `data:image/png;base64,${png}`,
        },
    ]);
    host.push('session/event', { seq: 1, sessionId: 'new-1', type: 'turn.completed', payload: { response: '看到了' } });
    assert.deepEqual(await active, { stopReason: 'end_turn' });
});

test('ACP accepts an image-only prompt and sends empty text with attachments', async t => {
    const { host, client } = bridge(t);
    await client.request('session/new', {});
    const jpeg = Buffer.from([0xff, 0xd8, 0xff]).toString('base64');
    const active = client.request('session/prompt', {
        sessionId: 'new-1',
        prompt: [{ type: 'image', mimeType: 'image/jpeg', data: jpeg }],
    });
    const send = await host.waitFor(frame => frame.method === 'session/send');
    assert.equal(send.params?.content, '');
    assert.deepEqual(send.params?.attachments, [
        {
            type: 'image',
            filename: 'image-1.jpg',
            mimeType: 'image/jpeg',
            sizeBytes: 3,
            content: `data:image/jpeg;base64,${jpeg}`,
        },
    ]);
    host.push('session/event', { seq: 1, sessionId: 'new-1', type: 'turn.completed', payload: { response: '收到图片' } });
    assert.deepEqual(await active, { stopReason: 'end_turn' });
});

test('ACP rejects a prompt with neither text nor valid images and omits attachments when absent', async t => {
    const { host, client } = bridge(t);
    await client.request('session/new', {});
    await assert.rejects(
        client.request('session/prompt', { sessionId: 'new-1', prompt: [{ type: 'resource_link', uri: 'file:///tmp/a' }] }),
        /Prompt text or image is required/
    );
    const active = client.request('session/prompt', { sessionId: 'new-1', prompt: [{ type: 'text', text: '只有文字' }] });
    const send = await host.waitFor(frame => frame.method === 'session/send');
    assert.equal(send.params?.content, '只有文字');
    assert.equal(Object.hasOwn(send.params!, 'attachments'), false);
    host.push('session/event', { seq: 1, sessionId: 'new-1', type: 'turn.completed', payload: { response: '好' } });
    assert.deepEqual(await active, { stopReason: 'end_turn' });
});

test('ACP carries each model context window as _meta so Alma does not assume 128K', async t => {
    const { host, client } = bridge(t);
    host.defaultResponses['session/create'] = {
        session: { sessionId: 'new-1', mode: 'build' },
        settings: {
            model: {
                available: [
                    {
                        ref: { providerId: 'p1', modelId: 'm1' },
                        label: 'Model One',
                        providerLabel: 'Provider One',
                        contextWindow: 1_000_000,
                        maxOutputTokens: 384_000,
                    },
                    { ref: { providerId: 'p1', modelId: 'm2' }, label: 'Model Two' },
                ],
                current: { providerId: 'p1', modelId: 'm1' },
            },
        },
    };
    const created = (await client.request('session/new', { cwd: '/tmp/demo', mcpServers: [] })) as {
        models?: { availableModels: { modelId: string; _meta?: Record<string, unknown> }[] };
        configOptions?: { id?: string; options?: { value: string; _meta?: Record<string, unknown> }[] }[];
    };
    assert.deepEqual(created.models?.availableModels[0], {
        modelId: 'p1:m1',
        name: 'Model One',
        description: 'Provider One',
        _meta: { contextWindow: 1_000_000, maxOutputTokens: 384_000 },
    });
    assert.equal(Object.hasOwn(created.models!.availableModels[1]!, '_meta'), false);
    const modelOptions = created.configOptions?.find(option => option.id === 'model')?.options ?? [];
    assert.deepEqual(modelOptions[0]?.value, 'p1:m1');
    assert.deepEqual(modelOptions[0]?._meta, { contextWindow: 1_000_000, maxOutputTokens: 384_000 });
});

test('ACP keeps a ZCode background subagent turn open through its continuation turns', async t => {
    const { host, client } = bridge(t);
    let backgroundRunning = true;
    host.responder = frame => {
        if (frame.method === 'session/read') {
            return {
                projection: {
                    backgroundJobs: [{ taskId: 'agent-1', status: backgroundRunning ? 'running' : 'completed' }],
                },
            };
        }
        return undefined;
    };
    await client.request('session/new', {});
    const active = client.request('session/prompt', prompt);
    await host.waitFor(frame => frame.method === 'session/send');
    let settled = false;
    void active.then(() => {
        settled = true;
    });

    host.push('session/event', { seq: 1, sessionId: 'new-1', turnId: 't1', type: 'turn.started', payload: {} });
    host.push('session/event', {
        seq: 2,
        sessionId: 'new-1',
        turnId: 't1',
        type: 'model.streaming',
        payload: { kind: 'text_delta', delta: '先派了探索代理。' },
    });
    host.push('session/event', {
        seq: 3,
        sessionId: 'new-1',
        turnId: 't1',
        type: 'tool.updated',
        payload: { toolCallId: 'call_launch', toolName: 'Agent', kind: 'scheduled', input: { description: 'Explore', subagent_type: 'Explore' } },
    });
    host.push('session/event', {
        seq: 4,
        sessionId: 'new-1',
        turnId: 't1',
        type: 'tool.updated',
        payload: {
            toolCallId: 'call_launch',
            toolName: 'Agent',
            kind: 'result',
            result: { success: true, content: 'Async agent launched successfully.\nagentId: agent-1' },
        },
    });
    host.push('session/event', {
        seq: 5,
        sessionId: 'new-1',
        turnId: 't1',
        type: 'turn.completed',
        payload: { response: '先派了探索代理。', resultType: 'success' },
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(settled, false, 'a running background task keeps the prompt open');

    // 子代理内部工具调用：挂在父 Agent 调用下，不能变成主对话的顶层工具行。
    host.push('session/event', {
        seq: 6,
        sessionId: 'new-1',
        turnId: 't1',
        type: 'tool.updated',
        payload: {
            toolCallId: 'tool_subagent_agent-1_call_c1',
            toolName: 'Bash',
            parentToolCallId: 'call_launch',
            agentId: 'agent-1',
            source: 'subagent',
            background: true,
            kind: 'result',
            result: { success: true, content: 'ok' },
        },
    });

    // 后台任务完成后 ZCode 自动开启续轮：新 turnId 的输出仍属于同一个 ACP prompt。
    backgroundRunning = false;
    host.push('session/event', { seq: 7, sessionId: 'new-1', turnId: 't2', type: 'turn.started', payload: {} });
    host.push('session/event', {
        seq: 8,
        sessionId: 'new-1',
        turnId: 't2',
        type: 'model.streaming',
        payload: { kind: 'text_delta', delta: '最终计划如下。' },
    });
    host.push('session/event', {
        seq: 9,
        sessionId: 'new-1',
        turnId: 't2',
        type: 'turn.completed',
        payload: { response: '最终计划如下。', resultType: 'success' },
    });
    assert.deepEqual(await active, { stopReason: 'end_turn' });

    const updates = client.notifications
        .filter(item => item.method === 'session/update' && item.params.sessionId === 'new-1')
        .map(item => item.params.update as Record<string, unknown>);
    const launch = updates.find(update => update.toolCallId === 'call_launch' && update.sessionUpdate === 'tool_call_update');
    assert.deepEqual(launch?._meta, { claudeCode: { toolResponse: { isAsync: true, status: 'async_launched' } } });
    const child = updates.find(update => update.toolCallId === 'tool_subagent_agent-1_call_c1');
    assert.deepEqual(child?._meta, {
        claudeCode: { parentToolUseId: 'call_launch' },
        zcodeSubagent: {
            agentId: 'agent-1',
            source: 'subagent',
            background: true,
        },
    });
    const texts = updates.filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => (update.content as { text: string }).text);
    assert.deepEqual(texts, ['先派了探索代理。', '\n\n最终计划如下。']);
});

test('ACP does not complete a finished turn while a background notification turn is starting', async t => {
    const host = new FakeZcodeHost();
    host.defaultResponses['session/send'] = {};
    const client = new AcpTestClient();
    const server = new ZcodeAcpServer({
        zcodeEntry: 'fake.cjs',
        cwd: '/tmp/demo',
        input: client.input,
        output: client.output,
        spawnImpl: fakeSpawnFactory(host) as never,
        log: () => {},
        requestTimeoutMs: 80,
        promptTimeoutMs: 300,
        backgroundSettleMs: 60,
        backgroundCheckTimeoutMs: 40,
    });
    server.start();
    t.after(() => server.close());
    await client.request('session/new', {});
    const active = client.request('session/prompt', prompt);
    await host.waitFor(frame => frame.method === 'session/send');
    let settled = false;
    void active.then(() => {
        settled = true;
    });
    host.push('session/event', { seq: 1, sessionId: 'new-1', turnId: 't1', type: 'turn.started', payload: {} });
    host.push('session/event', { seq: 2, sessionId: 'new-1', turnId: 't1', type: 'turn.completed', payload: { response: '先等后台任务。' } });
    // session/read 已回“没有仍在跑的任务”，但后台通知续轮在静默宽限内启动。
    await host.waitFor(frame => frame.method === 'session/read');
    await new Promise(resolve => setTimeout(resolve, 15));
    host.push('session/event', { seq: 3, sessionId: 'new-1', turnId: 't2', type: 'turn.started', payload: {} });
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.equal(settled, false, 'the quiet grace must be cancelled by the continuation turn');
    host.push('session/event', { seq: 4, sessionId: 'new-1', turnId: 't2', type: 'turn.completed', payload: { response: '结果回来了。' } });
    assert.deepEqual(await active, { stopReason: 'end_turn' });
    const texts = client.notifications
        .filter(item => item.method === 'session/update' && item.params.sessionId === 'new-1')
        .map(item => item.params.update as Record<string, unknown>)
        .filter(update => update.sessionUpdate === 'agent_message_chunk')
        .map(update => (update.content as { text: string }).text);
    assert.deepEqual(texts, ['先等后台任务。', '\n\n结果回来了。']);
});

test('ACP keeps a long turn alive while ZCode events keep arriving (idle timeout, not a total cap)', async t => {
    // 本文件的 bridge 夹具把 promptTimeoutMs 设成 160ms：合计等待 ~280ms 超过它，
    // 只有按事件重置的空闲计时才能撑过去。
    const { host, client } = bridge(t);
    await client.request('session/new', {});
    const active = client.request('session/prompt', prompt);
    await host.waitFor(frame => frame.method === 'session/send');
    let seq = 0;
    host.push('session/event', { seq: ++seq, sessionId: 'new-1', turnId: 't1', type: 'turn.started', payload: { input: 'hello' } });
    for (let i = 0; i < 4; i++) {
        await new Promise(resolve => setTimeout(resolve, 70));
        host.push('session/event', {
            seq: ++seq,
            sessionId: 'new-1',
            turnId: 't1',
            type: 'tool.updated',
            payload: { toolCallId: `c${i}`, toolName: 'Bash', kind: 'scheduled', input: { command: `echo ${i}` } },
        });
    }
    host.push('session/event', { seq: ++seq, sessionId: 'new-1', turnId: 't1', type: 'turn.completed', payload: { response: 'done' } });
    assert.deepEqual(await active, { stopReason: 'end_turn' });
});

test('ACP still finishes the prompt when session.updated arrives during the completion check', async t => {
    const { host, client } = bridge(t);
    await client.request('session/new', {});
    // 扣住完成检查的 session/read 应答，模拟同一时刻 ZCode 又推来标题/状态更新。
    delete host.defaultResponses['session/read'];
    host.responder = frame => (frame.method === 'session/read' ? undefined : undefined);
    const read = host.waitFor(frame => frame.method === 'session/read');
    const active = client.request('session/prompt', prompt);
    await host.waitFor(frame => frame.method === 'session/send');
    host.push('session/event', { seq: 1, sessionId: 'new-1', turnId: 't1', type: 'turn.started', payload: {} });
    host.push('session/event', {
        seq: 2,
        sessionId: 'new-1',
        turnId: 't1',
        type: 'model.streaming',
        payload: { kind: 'text_delta', delta: '完成了' },
    });
    host.push('session/event', {
        seq: 3,
        sessionId: 'new-1',
        turnId: 't1',
        type: 'turn.completed',
        payload: { response: '完成了', resultType: 'success' },
    });
    const pendingRead = await read;
    host.push('session/event', {
        seq: 4,
        sessionId: 'new-1',
        type: 'session.updated',
        payload: { title: '新标题' },
    });
    host.respond(String(pendingRead.id), { projection: { backgroundJobs: [] } });
    const outcome = await Promise.race([active, new Promise(resolve => setTimeout(() => resolve('hung'), 600))]);
    assert.deepEqual(outcome, { stopReason: 'end_turn' });
});

test('ACP still finishes the prompt when session.updated lands in the post-turn settle window', async t => {
    const host = new FakeZcodeHost();
    host.defaultResponses['session/send'] = {};
    const client = new AcpTestClient();
    const server = new ZcodeAcpServer({
        zcodeEntry: 'fake.cjs',
        cwd: '/tmp/demo',
        input: client.input,
        output: client.output,
        spawnImpl: fakeSpawnFactory(host) as never,
        log: () => {},
        requestTimeoutMs: 80,
        promptTimeoutMs: 300,
        backgroundSettleMs: 120,
        backgroundCheckTimeoutMs: 40,
    });
    server.start();
    t.after(() => server.close());
    await client.request('session/new', {});
    const active = client.request('session/prompt', prompt);
    await host.waitFor(frame => frame.method === 'session/send');
    host.push('session/event', { seq: 1, sessionId: 'new-1', turnId: 't1', type: 'turn.started', payload: {} });
    host.push('session/event', { seq: 2, sessionId: 'new-1', turnId: 't1', type: 'turn.completed', payload: { response: '完成了' } });
    await host.waitFor(frame => frame.method === 'session/read');
    await new Promise(resolve => setTimeout(resolve, 25));
    host.push('session/event', { seq: 3, sessionId: 'new-1', type: 'session.updated', payload: { title: '新标题' } });
    const outcome = await Promise.race([active, new Promise(resolve => setTimeout(() => resolve('hung'), 800))]);
    assert.deepEqual(outcome, { stopReason: 'end_turn' });
});

test('ACP eventually delivers the finished reply even if a background job never settles', async t => {
    const host = new FakeZcodeHost();
    host.defaultResponses['session/send'] = {};
    host.defaultResponses['session/read'] = { projection: { backgroundJobs: [{ taskId: 'task-1', status: 'running' }] } };
    const client = new AcpTestClient();
    const server = new ZcodeAcpServer({
        zcodeEntry: 'fake.cjs',
        cwd: '/tmp/demo',
        input: client.input,
        output: client.output,
        spawnImpl: fakeSpawnFactory(host) as never,
        log: () => {},
        requestTimeoutMs: 80,
        promptTimeoutMs: 40,
        backgroundWaitTimeoutMs: 90,
        backgroundSettleMs: 5,
        backgroundCheckTimeoutMs: 40,
    });
    server.start();
    t.after(() => server.close());
    await client.request('session/new', {});
    const active = client.request('session/prompt', prompt);
    await host.waitFor(frame => frame.method === 'session/send');
    host.push('session/event', { seq: 1, sessionId: 'new-1', turnId: 't1', type: 'turn.started', payload: {} });
    host.push('session/event', { seq: 2, sessionId: 'new-1', turnId: 't1', type: 'model.streaming', payload: { kind: 'text_delta', delta: '已交付' } });
    host.push('session/event', { seq: 3, sessionId: 'new-1', turnId: 't1', type: 'turn.completed', payload: { response: '已交付' } });
    const outcome = await Promise.race([active, new Promise(resolve => setTimeout(() => resolve('hung'), 700))]);
    assert.deepEqual(outcome, { stopReason: 'end_turn' });
});
