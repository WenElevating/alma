/**
 * Alma mobile host 端到端测试：真实 loopback HTTP/WS + 假 Alma 服务器。
 *
 * 覆盖 owner 开窗 → 手机配对 → hello 能力位 → 会话/工作区 → follow 基线/事件 →
 * 审批/提问 → prompt/interrupt → 关闭清理；不依赖真实 Alma、ZCode 或手机。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startAlmaHost } from '../src/alma-host.ts';
import type { RemoteConfig } from '../src/core/application.ts';
import { WIRE_MINOR } from '../protocol/src/index.ts';
import { startFakeAlma, type FakeAlma } from './alma/fake-alma.ts';

/**
 * 构造测试用核心配置。
 *
 * @param databasePath - 临时数据库路径。
 * @returns RemoteConfig。
 */
function baseConfig(databasePath: string): RemoteConfig {
    return {
        databasePath,
        pairingTtlMs: 120_000,
        accessTtlMs: 900_000,
        refreshTtlMs: 30 * 86400_000,
        maxQueueBytes: 1024 * 1024,
        maxFrameBytes: 64 * 1024,
        lanEnabled: false,
        lanTlsEnabled: false,
        updateFeedEnabled: false,
    };
}

/**
 * 调用一次 mobile.v1 非流 RPC。
 *
 * @param base - host 基地址。
 * @param method - 方法名。
 * @param token - 设备或 owner 令牌。
 * @param request - 请求体（可省略）。
 * @returns HTTP 状态与 result。
 */
async function rpc<T = unknown>(
    base: string,
    method: string,
    token: string,
    request?: unknown
): Promise<{ status: number; ok?: boolean; value?: T; error?: { code?: string; details?: { code?: string } } }> {
    const response = await fetch(`${base}/dsh-remote/api/mobile.v1/${method}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-dsh-trace': 'phone-' + method },
        body: JSON.stringify({
            type: 'client-request',
            rpcId: 't1',
            method: `mobile.v1/${method}`,
            payload: { args: request === undefined ? {} : { request } },
        }),
    });
    const body = (await response.json()) as { result?: { ok?: boolean; value?: T; error?: { code?: string; details?: { code?: string } } } };
    return { status: response.status, ...body.result };
}

/**
 * 轮询直到条件成立。
 *
 * @param read - 条件读取器；返回 null 表示继续等待。
 * @param timeoutMs - 超时毫秒。
 * @returns 成立时的值。
 */
async function eventually<T>(read: () => Promise<T | null>, timeoutMs = 3_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await read();
        if (value !== null) return value;
        if (Date.now() > deadline) throw new Error('condition timeout');
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

/**
 * 启动假 Alma 与 host，并完成一次 owner 配对。
 *
 * @returns 句柄与设备令牌。
 */
async function startPairedHost(
    scope: 'selected' | 'all' = 'selected',
    preset: 'full' | 'read' | 'chat' = 'full'
): Promise<{
    fake: FakeAlma;
    instance: Awaited<ReturnType<typeof startAlmaHost>>;
    base: string;
    ownerToken: string;
    deviceToken: string;
    workspaceId: string;
}> {
    const fake = await startFakeAlma();
    const dir = await mkdtemp(join(tmpdir(), 'alma-host-test-'));
    const instance = await startAlmaHost({
        config: baseConfig(join(dir, 'host.db')),
        baseUrl: fake.baseUrl,
        pollIntervalMs: 0,
        log: () => {},
    });
    try {
        const base = `http://127.0.0.1:${instance.port}`;
        const ownerToken = (await readFile(join(dir, 'owner-token'), 'utf8')).trim();
        const opened = (await rpc(base, 'openPairing', ownerToken, {})) as { ok?: boolean; value?: { pairing_id?: string; challenge?: string } };
        assert.equal(opened.ok, true, `owner 开窗失败: ${JSON.stringify(opened)}`);
        const pairingId = opened.value!.pairing_id!;
        const challenge = opened.value!.challenge!;
        const pairResponse = await fetch(`${base}/dsh-remote/pair/request`, {
            method: 'POST',
            body: JSON.stringify({ pairing_id: pairingId, challenge, name: 'test-device', fingerprint: 'fp' }),
        });
        const pair = (await pairResponse.json()) as { ok?: boolean; value?: { request_id: string; claim_secret: string } };
        assert.equal(pair.ok, true, `pair/request 失败: ${JSON.stringify(pair)}`);
        const workspaces = (await rpc(base, 'ownerWorkspaces', ownerToken)) as { ok?: boolean; value?: { items: { workspace_id: string; title: string }[] } };
        assert.equal(workspaces.ok, true);
        const workspaceId = workspaces.value!.items.find(item => item.title === 'Demo')!.workspace_id;
        const approved = (await rpc(base, 'approvePairing', ownerToken, {
            request_id: pair.value!.request_id,
            preset,
            workspace_scope: scope,
            workspace_ids: [workspaceId],
        })) as { ok?: boolean };
        assert.equal(approved.ok, true, `approvePairing 失败: ${JSON.stringify(approved)}`);
        const claimResponse = await fetch(`${base}/dsh-remote/pair/claim`, {
            method: 'POST',
            body: JSON.stringify({ request_id: pair.value!.request_id, claim_secret: pair.value!.claim_secret }),
        });
        const claim = (await claimResponse.json()) as { ok?: boolean; value?: { access_token: string } };
        assert.equal(claim.ok, true, `pair/claim 失败: ${JSON.stringify(claim)}`);
        return { fake, instance, base, ownerToken, deviceToken: claim.value!.access_token, workspaceId };
    } catch (error) {
        await instance.close().catch(() => {});
        await fake.close().catch(() => {});
        throw error;
    }
}

/**
 * 从 fetch 响应读取 NDJSON 行。
 *
 * @param response - fetch 响应。
 * @returns 行读取器。
 */
type FollowItem = { type: string; value: { type: string; cursor: number; event_type: string } };
function lineReader(response: Response): { next(): Promise<FollowItem> } {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    return {
        async next() {
            for (;;) {
                const index = buffer.indexOf('\n');
                if (index >= 0) {
                    const line = buffer.slice(0, index);
                    buffer = buffer.slice(index + 1);
                    if (line.trim() !== '') return JSON.parse(line) as FollowItem;
                    continue;
                }
                const chunk = await reader.read();
                if (chunk.done) throw new Error('stream ended');
                buffer += decoder.decode(chunk.value, { stream: true });
            }
        },
    };
}

test('a cold hello can show the directory while the first conversation still gets the configured profile', async t => {
    const { fake, instance, base, deviceToken } = await startPairedHost();
    t.after(async () => {
        await instance.close();
        await fake.close();
    });
    fake.state.defaultsDelayMs = 5300;
    fake.state.defaultPermission = 'read-only';
    const hello = await rpc<{ new_session?: { permission_preset?: string; catalog: { agents: { providerId: string }[] } } }>(base, 'hello', deviceToken, {
        supported_protocols: [{ major: 1, minor: WIRE_MINOR }],
    });
    assert.equal(hello.value?.new_session?.catalog.agents[0]?.providerId, 'p1');
    assert.equal(hello.value?.new_session?.permission_preset, undefined);
    const created = await rpc<{ result: { initial_permissions: { permission_preset: string } } }>(base, 'create', deviceToken, {
        command_id: 'cold-profile',
        workspace_id: 'ws-1',
    });
    assert.equal(created.value?.result.initial_permissions.permission_preset, 'read-only');
});

test('hello offers native DSH defaults without creating threads or exposing unrelated providers', async t => {
    for (const preset of ['full', 'read'] as const) {
        const { fake, instance, base, deviceToken } = await startPairedHost('selected', preset);
        t.after(async () => {
            await instance.close();
            await fake.close();
        });
        const hello = () =>
            rpc<{
                new_session?: {
                    models?: { default: unknown; groups: { id: string }[] };
                    permission_preset?: string;
                    permissions?: { options: { value: string }[] };
                    catalog?: { agents: { providerId: string; model: string }[] };
                };
            }>(base, 'hello', deviceToken, { supported_protocols: [{ major: 1, minor: WIRE_MINOR }] });
        fake.state.defaultPermission = 'read-only';
        fake.state.permissionOptions = ['read-only'];
        const count = fake.state.threads.length;
        const defaults = (await hello()).value!.new_session;
        if (preset === 'read') {
            assert.equal(defaults, undefined);
        } else {
            assert.deepEqual(defaults?.models?.default, { provider: 'p1', model: 'm1' });
            assert.deepEqual(
                defaults?.models?.groups.map(group => group.id),
                ['p1']
            );
            assert.equal(defaults?.permission_preset, 'read-only');
            assert.deepEqual(
                defaults?.permissions?.options.map(option => option.value),
                ['read-only']
            );
            fake.state.defaultsUnavailable = true;
            const unavailable = await hello();
            assert.equal(unavailable.ok, true);
            assert.equal(unavailable.value!.new_session?.permission_preset, undefined);
            assert.equal(unavailable.value!.new_session?.catalog?.agents[0]?.providerId, 'p1');
        }
        fake.state.models = fake.state.models.filter(row => row.providerType !== 'acp');
        assert.equal((await hello()).value!.new_session, undefined);
        assert.equal(fake.state.threads.length, count);
    }
});

test('Alma host 核心闭环：配对 → hello → follow → 审批/提问 → prompt/interrupt', async () => {
    const { fake, instance, base, deviceToken } = await startPairedHost();
    try {
        const hello = (await rpc(base, 'hello', deviceToken, { supported_protocols: [{ major: 1, minor: WIRE_MINOR }] })) as {
            ok?: boolean;
            value?: { major: number; minor: number; capabilities: string[] };
        };
        assert.equal(hello.ok, true, `hello 失败: ${JSON.stringify(hello)}`);
        assert.equal(hello.value!.major, 1);
        const caps = new Set(hello.value!.capabilities);
        for (const absent of [
            'attachment-images',
            'session-directory-stream',
            'session-directory-v2',
            'workspace-browse',
            'workspace-create',
            'workspace-pick',
            'plan-mode',
            'plan-mode-write',
            'provider-catalog',
            'usage-overview',
            'workspace-changes',
            'session-timeline-v1',
            'session-team-mode',
            'session-goal',
            'session-turn-outcome',
        ]) {
            assert.equal(caps.has(absent), false, `不应宣告 ${absent}`);
        }
        for (const present of [
            'permission-presets',
            'session-sync',
            'cursor-ack',
            'approval-count',
            'prompt-queue',
            'prompt-attachments',
            'session-attachment-images',
            'user-question-answer',
            'session-compact',
            'session-stats',
            'session-todos',
            'log-report',
            'subagent-tree',
            'subagent-control',
        ]) {
            assert.equal(caps.has(present), true, `应宣告 ${present}`);
        }

        const sessions = (await rpc(base, 'sessions', deviceToken, {})) as {
            ok?: boolean;
            value?: { items: { session_id: string; workspace_id: string; title: string }[] };
        };
        assert.equal(sessions.ok, true);
        assert.equal(sessions.value!.items[0]!.session_id, 't-1');
        assert.equal(sessions.value!.items[0]!.workspace_id, 'ws-1');

        const workspaces = (await rpc(base, 'workspaces', deviceToken, {})) as { ok?: boolean; value?: { items: { workspace_id: string; title: string }[] } };
        assert.equal(workspaces.value!.items[0]!.workspace_id, 'ws-1');

        const created = (await rpc(base, 'create', deviceToken, { command_id: 'create-1', workspace_id: 'ws-1' })) as {
            ok?: boolean;
            value?: { result?: { session_id: string } };
        };
        assert.equal(created.ok, true);
        assert.match(created.value!.result!.session_id, /^t-new-/);

        await eventually(async () => (fake.clientCount('/ws/threads') > 0 ? true : null));

        // follow 基线 + 实时事件。
        const controller = new AbortController();
        const followResponse = await fetch(`${base}/dsh-remote/api/mobile.v1/follow`, {
            method: 'POST',
            headers: { authorization: `Bearer ${deviceToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'client-request', rpcId: 'f1', method: 'mobile.v1/follow', payload: { args: { request: { session_id: 't-1' } } } }),
            signal: controller.signal,
        });
        assert.equal(followResponse.status, 200);
        const lines = lineReader(followResponse);
        const first = await lines.next();
        assert.equal(first.type, 'item');
        assert.equal(first.value.type, 'session.baseline');
        assert.equal(first.value.cursor, 4);

        const time = '2026-01-01T00:02:00.000Z';
        fake.broadcastThread({ type: 'thread_generating', data: { id: 't-1', isGenerating: true }, timestamp: time });
        fake.broadcastThread({
            type: 'message_added',
            data: {
                id: 'row-u2',
                threadId: 't-1',
                message: { id: 'm-u2', role: 'user', parts: [{ type: 'text', text: '继续' }] },
                metadata: {},
                timestamp: time,
                createdAt: time,
                updatedAt: time,
            },
            timestamp: time,
        });
        fake.broadcastThread({
            type: 'message_delta',
            data: { messageId: 'm-a2', threadId: 't-1', deltas: [{ type: 'text_append', partIndex: 0, partType: 'text', text: '流式' }] },
            timestamp: time,
        });
        fake.broadcastThread({
            type: 'message_added',
            data: {
                id: 'row-a2',
                threadId: 't-1',
                message: { id: 'm-a2', role: 'assistant', parts: [{ type: 'text', text: '流式回答' }] },
                metadata: {},
                timestamp: time,
                createdAt: time,
                updatedAt: time,
            },
            timestamp: time,
        });
        fake.broadcastThread({ type: 'generation_completed', data: { threadId: 't-1', model: 'p1:m1', providerId: 'p1' }, timestamp: time });

        const seen = new Set<string>();
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
            const frame = await Promise.race([lines.next(), new Promise<null>(resolve => setTimeout(() => resolve(null), 200))]);
            if (frame === null) continue;
            if (frame.type === 'item') {
                if (frame.value.type === 'session.event') seen.add(frame.value.event_type);
                if (frame.value.type === 'assistant.stream') seen.add('assistant.stream');
            }
            if (seen.has('user/message') && seen.has('assistant/message') && seen.has('turn/end') && seen.has('assistant.stream')) break;
        }
        controller.abort();
        assert.ok(seen.has('user/message'), `缺少 user/message: ${[...seen].join(',')}`);
        assert.ok(seen.has('assistant/message'), `缺少 assistant/message: ${[...seen].join(',')}`);
        assert.ok(seen.has('turn/end'), `缺少 turn/end: ${[...seen].join(',')}`);
        assert.ok(seen.has('assistant.stream'), `缺少 assistant.stream: ${[...seen].join(',')}`);

        // 审批：通过 handoff WS 下发 show。
        await eventually(async () => (fake.clientCount('/ws/handoff/tool-approvals') > 0 ? true : null));
        const approval = {
            requestId: 'ap-ws-1',
            source: 'acp',
            title: 'Allow Bash?',
            message: '执行 ls',
            threadId: 't-1',
            metadata: { toolCallId: 'call-ws', toolName: 'Bash', command: 'ls' },
        };
        fake.state.approvals.push(approval);
        fake.broadcastHandoff('/ws/handoff/tool-approvals', { type: 'show', request: approval });
        const cards = await eventually(async () => {
            const result = (await rpc(base, 'approvals', deviceToken, { session_id: 't-1' })) as {
                ok?: boolean;
                value?: { items: { approval_id: string; version: string; action_hash: string | null }[] };
            };
            return result.ok === true && (result.value?.items.length ?? 0) > 0 ? result.value!.items : null;
        });
        assert.equal(cards[0]!.approval_id, 'ap-ws-1');
        const decided = (await rpc(base, 'decide', deviceToken, {
            command_id: 'dec-1',
            session_id: 't-1',
            approval_id: 'ap-ws-1',
            version: cards[0]!.version,
            action_hash: cards[0]!.action_hash,
            decision: 'allow_once',
        })) as { ok?: boolean; value?: { state?: string; result?: { status?: string } } };
        assert.equal(decided.ok, true, `decide 失败: ${JSON.stringify(decided)}`);
        assert.equal(decided.value!.state, 'applied');
        assert.equal(decided.value!.result!.status, 'applied');
        assert.deepEqual(fake.approvalResponses, [{ requestId: 'ap-ws-1', action: 'allow_once' }]);

        // 提问：handoff WS show → userQuestions → answerQuestion。
        await eventually(async () => (fake.clientCount('/ws/handoff/user-questions') > 0 ? true : null));
        const question = {
            requestId: 'q-ws-1',
            source: 'claude',
            threadId: 't-1',
            metadata: { toolCallId: 'tool-q' },
            questions: [{ header: '选择', question: '选哪个？', multiSelect: false, allowCustomAnswer: true, options: [{ label: 'A' }] }],
        };
        fake.state.questions.push(question);
        fake.broadcastHandoff('/ws/handoff/user-questions', { type: 'show', request: question });
        const questionCards = await eventually(async () => {
            const result = (await rpc(base, 'userQuestions', deviceToken, { session_id: 't-1' })) as {
                ok?: boolean;
                value?: { items: { question_id: string; version: string; questions: { id: string }[] }[] };
            };
            return result.ok === true && (result.value?.items.length ?? 0) > 0 ? result.value!.items : null;
        });
        assert.equal(questionCards[0]!.question_id, 'q-ws-1');
        const answered = (await rpc(base, 'answerQuestion', deviceToken, {
            command_id: 'ans-1',
            session_id: 't-1',
            question_id: 'q-ws-1',
            version: questionCards[0]!.version,
            answers: [{ id: questionCards[0]!.questions[0]!.id, selected: ['A'] }],
        })) as { ok?: boolean; value?: { state?: string; result?: { status?: string } } };
        assert.equal(answered.ok, true, `answerQuestion 失败: ${JSON.stringify(answered)}`);
        assert.equal(answered.value!.state, 'applied');
        assert.equal(fake.questionResponses[0]!.requestId, 'q-ws-1');
        assert.deepEqual(fake.questionResponses[0]!.answers, [{ selected: ['A'] }]);

        // prompt 与 interrupt。
        const prompted = (await rpc(base, 'prompt', deviceToken, { command_id: 'p-1', session_id: 't-1', text: '你好', mode: 'queue' })) as {
            ok?: boolean;
            value?: { state?: string };
        };
        assert.equal(prompted.ok, true, `prompt 失败: ${JSON.stringify(prompted)}`);
        assert.equal(prompted.value!.state, 'accepted');
        await eventually(async () => (fake.threadReceived.some(frame => (frame as { type?: string }).type === 'generate_response') ? true : null));
        const sent = fake.threadReceived.find(frame => (frame as { type?: string }).type === 'generate_response');
        assert.equal((sent as { data: { traceId: string } }).data.traceId, 'phone-prompt');

        fake.state.threads[0]!.isGenerating = true;
        const detail = (await rpc(base, 'detail', deviceToken, { session_id: 't-1' })) as { ok?: boolean; value?: { run_token?: string | null } };
        assert.ok(typeof detail.value!.run_token === 'string' && detail.value!.run_token !== '');
        const interrupted = (await rpc(base, 'interrupt', deviceToken, { command_id: 'i-1', session_id: 't-1', run_token: detail.value!.run_token })) as {
            ok?: boolean;
            value?: { state?: string };
        };
        assert.equal(interrupted.ok, true, `interrupt 失败: ${JSON.stringify(interrupted)}`);
        assert.equal(interrupted.value!.state, 'applied');
        await eventually(async () => (fake.threadReceived.some(frame => (frame as { type?: string }).type === 'stop_generation') ? true : null));
    } finally {
        await instance.close();
        await fake.close();
    }
});

/** Only the desktop can issue a ticket. A redeemed ticket cannot bootstrap a second session. */
test('Alma panel uses a one-use ticket and never returns the desktop credential', async t => {
    const fake = await startFakeAlma();
    t.after(() => fake.close());
    const dir = await mkdtemp(join(tmpdir(), 'alma-ticket-'));
    const instance = await startAlmaHost({
        config: baseConfig(join(dir, 'host.db')),
        baseUrl: fake.baseUrl,
        pollIntervalMs: 0,
    });
    t.after(() => instance.close());
    const base = 'http://127.0.0.1:' + instance.port;
    const token = (await readFile(join(dir, 'owner-token'), 'utf8')).trim();
    const headers = { authorization: 'Bearer ' + token };
    assert.equal((await fetch(base + '/panel/session')).status, 403);
    assert.equal((await fetch(base + '/panel/ticket', { method: 'POST' })).status, 403);
    assert.equal((await fetch(base + '/shutdown', { method: 'POST' })).status, 403);
    const health = (await (await fetch(base + '/health')).json()) as Record<string, unknown>;
    assert.equal(health.status, 'ok');
    assert.equal(health.deviceId, 'fake-device');
    const session = (await (await fetch(base + '/panel/session', { headers })).json()) as Record<string, unknown>;
    assert.equal(session.token, undefined);
    const result = await fetch(base + '/panel/ticket', { method: 'POST', headers });
    assert.equal(result.status, 200);
    const { ticket } = (await result.json()) as { ticket: string };
    const redeem = () => fetch(base + '/panel/session', { method: 'POST', headers: { authorization: 'Bearer ' + ticket } });
    const response = await redeem();
    const page = (await response.json()) as { token: string };
    assert.notEqual(page.token, token);
    assert.equal((await rpc(base, 'devices', page.token)).ok, true);
    assert.equal((await redeem()).status, 403);
    assert.equal((await fetch(base + '/panel/ticket', { method: 'POST', headers: { ...headers, origin: 'https://example.invalid' } })).status, 403);
});

/** Full grants apply offline. Owner overrides and device revocation fence later requests. */
test('Alma full grant, explicit ask, master switch and revocation', async t => {
    const { fake, base, instance, ownerToken, deviceToken } = await startPairedHost();
    t.after(async () => {
        await instance.close();
        await fake.close();
    });
    const settings = () => rpc<{ approval_policy: string }>(base, 'settings', deviceToken, { session_id: 't-1' });
    const master = (enabled: boolean) => rpc<{ active: boolean }>(base, 'ownerSetApprovalPolicy', ownerToken, { enabled });
    const status = () => rpc<{ active: boolean }>(base, 'ownerApprovalPolicy', ownerToken);
    assert.equal((await status()).value!.active, true);
    assert.equal((await settings()).value!.approval_policy, 'never');
    assert.equal((await master(false)).value!.active, false);
    assert.equal((await settings()).value!.approval_policy, 'ask');
    await master(true);
    await eventually(async () => (fake.clientCount('/ws/handoff/tool-approvals') ? true : null));
    const send = (id: string, supportsAllowOnce: boolean) => {
        const request = {
            requestId: id,
            threadId: 't-1',
            source: 'acp',
            title: 'Tool',
            message: 'test',
            metadata: { toolName: 'Bash', supportsAllowOnce },
        };
        fake.state.approvals.push(request);
        fake.broadcastHandoff('/ws/handoff/tool-approvals', { type: 'show', request });
    };
    send('permanent', false);
    send('once', true);
    await eventually(async () => (fake.approvalResponses.length ? true : null));
    assert.deepEqual(fake.approvalResponses, [{ requestId: 'once', action: 'allow_once' }]);
    const set = await rpc<{ state: string }>(base, 'setApprovalPolicy', deviceToken, { session_id: 't-1', command_id: 'ask-1', policy: 'ask' });
    assert.equal(set.value!.state, 'applied');
    assert.equal((await settings()).value!.approval_policy, 'ask');
    const devices = await rpc<{ items: { device_id: string }[] }>(base, 'devices', ownerToken);
    await rpc(base, 'revokeDevice', ownerToken, { device_id: devices.value!.items[0].device_id });
    assert.equal((await status()).value!.active, false);
});

test('Alma host uploads an image and carries it into prompt parts', async t => {
    const { fake, base, instance, deviceToken } = await startPairedHost();
    t.after(async () => {
        await instance.close();
        await fake.close();
    });
    const hello = await rpc<{ capabilities: string[]; attachments?: { max_image_bytes: number; media_types: string[] } }>(base, 'hello', deviceToken, {
        supported_protocols: [{ major: 1, minor: WIRE_MINOR }],
    });
    assert.equal(hello.value?.attachments?.max_image_bytes, 8 * 1024 * 1024);
    assert.equal(hello.value?.attachments?.media_types.includes('image/png'), true);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZVZsAAAAASUVORK5CYII=', 'base64');
    const upload = await fetch(`${base}/dsh-remote/uploads/v1/images?session_id=t-1&media_type=image%2Fpng&name=shot.png`, {
        method: 'POST',
        headers: { authorization: `Bearer ${deviceToken}`, 'content-type': 'image/png', 'content-length': String(png.length) },
        body: png,
    });
    const uploaded = (await upload.json()) as {
        ok?: boolean;
        receipt_id?: string;
        image?: { attachment_id: string; media_type: string; bytes: number; width: number; height: number; name?: string };
    };
    assert.equal(upload.status, 200, JSON.stringify(uploaded));
    assert.equal(uploaded.ok, true);
    assert.equal(uploaded.image?.media_type, 'image/png');
    assert.equal(uploaded.image?.bytes, png.length);
    assert.equal(uploaded.image?.width, 640);
    assert.equal(uploaded.image?.name, 'shot.png');
    assert.equal(fake.state.uploads.length, 1);

    const prompt = await rpc<{ state?: string }>(base, 'prompt', deviceToken, {
        command_id: 'att-1',
        session_id: 't-1',
        text: '看图',
        mode: 'queue',
        attachments: [{ receipt_id: uploaded.receipt_id }],
    });
    assert.equal(prompt.ok, true, JSON.stringify(prompt));
    assert.equal(prompt.value?.state, 'accepted');
    const frame = await eventually(async () => {
        const found = fake.threadReceived.find(
            item =>
                (item as { type?: string }).type === 'generate_response' &&
                (item as { data?: { userMessage?: { parts?: unknown[] } } }).data?.userMessage?.parts?.length === 2
        );
        return found ?? null;
    });
    const parts = (frame as { data: { userMessage: { parts: Record<string, unknown>[] } } }).data.userMessage.parts;
    assert.equal(parts[0]!.type, 'text');
    assert.equal(parts[1]!.type, 'file');
    assert.equal(parts[1]!.mediaType, 'image/png');
    assert.match(String(parts[1]!.attachmentId), /^sha256:[0-9a-f]{64}$/);
    assert.equal(parts[1]!.bytes, png.length);
    assert.equal(parts[1]!.width, 640);
    assert.equal(parts[1]!.height, 480);
    assert.match(String(parts[1]!.url), /\/api\/gallery\/cache\/upload-/);

    const reused = await rpc(base, 'prompt', deviceToken, {
        command_id: 'att-2',
        session_id: 't-1',
        text: '再看',
        mode: 'queue',
        attachments: [{ receipt_id: uploaded.receipt_id }],
    });
    assert.equal((reused.value as { state?: string } | undefined)?.state, 'rejected', JSON.stringify(reused));
});

test('Only full control over all workspaces can discover or invoke local folder management', async t => {
    for (const [scope, preset] of [
        ['selected', 'full'],
        ['all', 'chat'],
        ['all', 'read'],
        ['all', 'full'],
    ] as const) {
        const { base, deviceToken, instance, fake } = await startPairedHost(scope, preset);
        t.after(async () => {
            await instance.close();
            await fake.close();
        });
        const hello = await rpc<{ capabilities: string[] }>(base, 'hello', deviceToken, { supported_protocols: [{ major: 1, minor: 37 }] });
        const authorized = scope === 'all' && preset === 'full';
        const allowed = authorized && process.platform === 'win32';
        assert.equal(hello.value!.capabilities.includes('workspace-browse'), allowed);
        assert.equal(hello.value!.capabilities.includes('workspace-create'), allowed);
        assert(!hello.value!.capabilities.includes('workspace-pick'));
        if (!authorized) {
            for (const name of ['workspaceRoots', 'workspaceBrowse', 'workspaceMkdir', 'workspaceRegister', 'workspaceCreate']) {
                const result = await rpc(base, name, deviceToken, { path: tmpdir(), parent_path: tmpdir(), name: 'denied' });
                assert.equal(result.error?.details?.code ?? result.error?.code, 'FORBIDDEN', name);
            }
        }
    }
});
