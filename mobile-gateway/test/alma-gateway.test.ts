/**
 * Alma 网关单元测试：用假 Alma HTTP 服务器与假 socket 覆盖列表/详情/创建/prompt/
 * 队列/中断/审批/提问/压缩/模型/历史与对账，不启动真实 Alma 或手机。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ProtocolError } from '../protocol/src/index.ts';
import { createAlmaGateways, type AlmaGateways } from '../src/integrations/alma/index.ts';
import { FakeAlmaSocket, startFakeAlma, type FakeAlma } from './alma/fake-alma.ts';

/**
 * 在假 Alma 上启动一套 Alma 网关。
 *
 * @param fake - 假 Alma 服务器。
 * @returns 网关集合与线程/审批/提问假 socket。
 */
function makeGateways(fake: FakeAlma): {
    gateways: AlmaGateways;
    threadSocket: FakeAlmaSocket;
    approvalSocket: FakeAlmaSocket;
    questionSocket: FakeAlmaSocket;
} {
    const threadSocket = new FakeAlmaSocket();
    const approvalSocket = new FakeAlmaSocket();
    const questionSocket = new FakeAlmaSocket();
    const gateways = createAlmaGateways({
        config: { baseUrl: fake.baseUrl, liveEvents: false },
        threadSocket,
        approvalSocket,
        questionSocket,
        ackTimeoutMs: 20,
        pollIntervalMs: 0,
        log: () => {},
    });
    return { gateways, threadSocket, approvalSocket, questionSocket };
}

test('列表、工作区、详情与模型目录映射', async () => {
    const fake = await startFakeAlma();
    fake.state.todos['t-1'] = [{ content: '写单测', status: 'in_progress' }];
    // ACP 聚合 Agent 的模型描述带着来源供应商名，手机按它分组。
    fake.state.models[0]!.description = 'Provider One Source';
    const { gateways } = makeGateways(fake);
    try {
        const sessions = await gateways.session.list();
        assert.equal(sessions.length, 1);
        assert.deepEqual(sessions[0], {
            session_id: 't-1',
            workspace_id: 'ws-1',
            title: '已有会话',
            updated_at: Date.parse('2026-01-01T00:01:00.000Z'),
            address: { kind: 'session', session_id: 't-1' },
            run_state: 'idle',
        });

        const workspaces = await gateways.session.workspaces();
        assert.deepEqual(workspaces, [{ workspace_id: 'ws-1', title: 'Demo', path: '/tmp/demo' }]);

        const detail = await gateways.session.detail('t-1');
        assert.equal(detail.title, '已有会话');
        assert.equal(detail.run_state, 'idle');
        assert.equal(detail.run_token, null);
        assert.deepEqual(detail.todos, [{ content: '写单测', status: 'in_progress' }]);
        assert.deepEqual(detail.stats?.context, { used: 16000, window: 128000, percent: 12.5 });

        const settings = await gateways.session.settings('t-1');
        assert.deepEqual(settings, { model: { provider: 'p1', model: 'm1', reasoning_effort: 'medium' }, approval_policy: 'ask' });

        const catalog = await gateways.session.modelCatalog();
        assert.deepEqual(catalog.default, { provider: 'p1', model: 'm1' });
        assert.equal(catalog.groups.length, 2);
        assert.equal(catalog.groups[0]!.models[0]!.description, 'Provider One Source');
        assert.deepEqual(
            catalog.groups[0]!.models[0]!.reasoning?.efforts.map(effort => effort.id),
            ['low', 'medium', 'high']
        );
        assert.equal(catalog.groups[1]!.models[0]!.reasoning, undefined);
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('无项目线程归入合成工作区，并在工作区列表出现', async () => {
    const fake = await startFakeAlma();
    fake.state.threads.push({
        id: 't-none',
        title: '无项目',
        model: null,
        workspaceId: null,
        isGenerating: false,
        reasoningEffort: null,
        metadata: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        messages: [],
    });
    const { gateways } = makeGateways(fake);
    try {
        const sessions = await gateways.session.list();
        assert.equal(sessions.find(session => session.session_id === 't-none')!.workspace_id, '__alma_unassigned__');
        const workspaces = await gateways.session.workspaces();
        assert.ok(workspaces.some(workspace => workspace.workspace_id === '__alma_unassigned__'));
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('新建会话与复用已有会话', async () => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    try {
        const created = await gateways.session.create({ workspace_id: 'ws-1' });
        assert.match(created.session_id, /^t-new-/);
        const createdThread = fake.state.threads.find(thread => thread.id === created.session_id);
        assert.equal(createdThread?.workspaceId, 'ws-1');
        assert.equal(createdThread?.title, 'New Chat');
        assert.equal((await gateways.session.detail(created.session_id)).title, '新会话');

        // The empty session is blank on the wire; one with messages is not.
        const listed = await gateways.session.list();
        assert.equal(listed.find(session => session.session_id === created.session_id)?.blank, true);
        assert.equal(listed.find(session => session.session_id === 't-1')?.blank, undefined);

        // A blank session is reused, without creating another thread.
        const before = fake.state.threads.length;
        const reused = await gateways.session.create({ workspace_id: 'ws-1', session_id: created.session_id });
        assert.equal(reused.session_id, created.session_id);
        assert.equal(fake.state.threads.length, before);

        // A session that already has messages is not reused as the new-session placeholder.
        const fresh = await gateways.session.create({ workspace_id: 'ws-1', session_id: 't-1' });
        assert.notEqual(fresh.session_id, 't-1');
        assert.equal(fake.state.threads.length, before + 1);
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('空闲 prompt 通过 /ws/threads 发送 generate_response', async () => {
    const fake = await startFakeAlma();
    const { gateways, threadSocket } = makeGateways(fake);
    try {
        const diagnostic: string[] = [];
        gateways.session.bindDiagnostics((phase, context) => {
            assert.equal(context.session_id, 't-1');
            assert.equal(context.trace_id, 'cmd-1');
            diagnostic.push(phase);
        });
        fake.state.threads[0]!.messages[0]!.metadata = { optimisticId: 'cmd-1' };
        const result = await gateways.session.prompt({ session_id: 't-1', request_id: 'cmd-1', text: '写一个测试', mode: 'queue' });
        assert.deepEqual(result, { accepted: true, delivery: 'confirmed' });
        assert.deepEqual(diagnostic, ['submit', 'echo']);
        assert.equal(threadSocket.sent.length, 1);
        assert.deepEqual(threadSocket.sent[0], {
            type: 'generate_response',
            data: {
                threadId: 't-1',
                traceId: 'cmd-1',
                model: 'p1:m1',
                userMessage: { role: 'user', parts: [{ type: 'text', text: '写一个测试' }] },
                userMessageMetadata: { optimisticId: 'cmd-1' },
                reasoningEffort: 'medium',
            },
        });
        assert.equal(await gateways.session.promptDelivery('cmd-1', 't-1'), 'confirmed');
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('运行中 prompt 入队，队列支持编辑/删除/steer，detail 暴露队列', async () => {
    const fake = await startFakeAlma();
    fake.state.threads[0]!.isGenerating = true;
    const { gateways, threadSocket } = makeGateways(fake);
    try {
        await gateways.session.prompt({ session_id: 't-1', request_id: 'cmd-q1', text: '第一条', mode: 'queue' });
        await gateways.session.prompt({ session_id: 't-1', request_id: 'cmd-q2', text: '第二条', mode: 'queue' });
        assert.equal(threadSocket.sent.length, 0);
        let detail = await gateways.session.detail('t-1');
        assert.deepEqual(
            detail.queue?.map(item => item.item_id),
            ['cmd-q1', 'cmd-q2']
        );
        assert.equal(detail.run_state, 'running');
        assert.ok(typeof detail.run_token === 'string' && detail.run_token !== '');

        await gateways.session.queueUpdate({
            command_id: 'c-edit',
            session_id: 't-1',
            item_id: 'cmd-q2',
            action: { kind: 'edit', text: '第二条改' },
        });
        detail = await gateways.session.detail('t-1');
        assert.equal(detail.queue?.[1]?.text, '第二条改');

        fake.state.threads[0]!.messages[0]!.metadata = { optimisticId: 'cmd-q1' };
        await gateways.session.queueUpdate({
            command_id: 'c-steer',
            session_id: 't-1',
            item_id: 'cmd-q1',
            action: { kind: 'steer' },
        });
        assert.equal(threadSocket.sent.length, 1);
        assert.equal((threadSocket.sent[0] as { type: string }).type, 'steer_generation');
        detail = await gateways.session.detail('t-1');
        assert.deepEqual(
            detail.queue?.map(item => item.item_id),
            ['cmd-q2']
        );

        await gateways.session.queueUpdate({
            command_id: 'c-remove',
            session_id: 't-1',
            item_id: 'cmd-q2',
            action: { kind: 'remove' },
        });
        detail = await gateways.session.detail('t-1');
        assert.equal(detail.queue, undefined);
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('interrupt 校验 run_token，错误令牌返回 STALE_RUN', async () => {
    const fake = await startFakeAlma();
    fake.state.threads[0]!.isGenerating = true;
    const { gateways, threadSocket } = makeGateways(fake);
    try {
        const detail = await gateways.session.detail('t-1');
        const token = detail.run_token;
        assert.ok(typeof token === 'string' && token !== '');
        await assert.rejects(
            gateways.session.interrupt({ session_id: 't-1', run_token: 'wrong' }),
            (error: unknown) => error instanceof ProtocolError && error.code === 'STALE_RUN'
        );
        const stop = { session_id: 't-1', run_token: token! };
        await assert.rejects(gateways.session.interrupt(stop), /OUTCOME_UNKNOWN/);
        const stopped = gateways.session.interrupt(stop);
        fake.state.threads[0]!.isGenerating = false;
        assert.deepEqual(await stopped, { accepted: true });
        assert.deepEqual(threadSocket.sent.at(-1), { type: 'stop_generation', data: { threadId: 't-1' } });
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('审批：刷新、卡片哈希、决策提交与重复决策', async () => {
    const fake = await startFakeAlma();
    fake.state.approvals.push({
        requestId: 'ap-1',
        source: 'acp',
        title: 'Allow Bash?',
        message: '执行命令',
        threadId: 't-1',
        metadata: { toolCallId: 'call-1', toolName: 'Bash', command: 'rm -rf build' },
    });
    const { gateways } = makeGateways(fake);
    try {
        await gateways.approvals.refresh();
        const cards = gateways.approvals.list('t-1');
        assert.equal(cards.length, 1);
        const card = cards[0]!;
        assert.equal(card.approval_id, 'ap-1');
        assert.equal(card.session_id, 't-1');
        assert.equal(card.tool_name, 'Bash');
        assert.equal(card.call_id, 'call-1');
        assert.equal(card.summary, 'rm -rf build');
        assert.equal(card.can_allow, true);
        assert.ok(card.action_hash !== null);
        assert.equal(gateways.approvals.counts().get('t-1'), 1);

        const bad = await gateways.approvals.decide({
            command_id: 'd-0',
            session_id: 't-1',
            approval_id: 'ap-1',
            version: card.version,
            action_hash: 'bad',
            decision: 'allow_once',
        });
        assert.equal(bad.status, 'scope_mismatch');

        const applying = gateways.approvals.decide({
            command_id: 'd-1',
            session_id: 't-1',
            approval_id: 'ap-1',
            version: card.version,
            action_hash: card.action_hash,
            decision: 'allow_once',
        });
        await assert.rejects(
            gateways.approvals.decide({
                command_id: 'concurrent',
                session_id: 't-1',
                approval_id: 'ap-1',
                version: card.version,
                action_hash: card.action_hash,
                decision: 'deny',
            }),
            (error: unknown) => error instanceof ProtocolError && error.code === 'UNAVAILABLE'
        );
        const applied = await applying;
        assert.deepEqual(applied, { status: 'applied', outcome: 'allowed' });
        assert.deepEqual(fake.approvalResponses, [{ requestId: 'ap-1', action: 'allow_once' }]);
        assert.equal(gateways.approvals.list('t-1').length, 0);

        const again = await gateways.approvals.decide({
            command_id: 'd-2',
            session_id: 't-1',
            approval_id: 'ap-1',
            version: card.version,
            action_hash: card.action_hash,
            decision: 'deny',
        });
        assert.equal(again.status, 'already_decided');
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('未绑定授权库时不得自动批准待决审批', async () => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    try {
        await assert.rejects(gateways.session.setApprovalPolicy({ command_id: 'p-1', session_id: 't-1', policy: 'never' }), /FORBIDDEN/);
        fake.state.approvals.push({
            requestId: 'ap-auto',
            source: 'acp',
            title: 'Allow?',
            message: 'ls',
            threadId: 't-1',
            metadata: { toolName: 'Bash', command: 'ls' },
        });
        await gateways.approvals.refresh();
        assert.equal(gateways.approvals.list('t-1').length, 1);
        assert.deepEqual(fake.approvalResponses, []);
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('提问：卡片映射、按问题顺序提交答案与取消', async () => {
    const fake = await startFakeAlma();
    fake.state.questions.push({
        requestId: 'q-1',
        source: 'claude',
        threadId: 't-1',
        metadata: { toolCallId: 'tool-q1' },
        questions: [
            {
                header: '选择',
                question: '用哪个方案？',
                multiSelect: false,
                allowCustomAnswer: true,
                options: [{ label: 'A', description: '方案 A' }, { label: 'B' }],
            },
            { header: '确认', question: '还有吗？', multiSelect: true, allowCustomAnswer: false, options: [] },
        ],
    });
    const { gateways } = makeGateways(fake);
    try {
        await gateways.questions.refresh();
        const cards = gateways.questions.listQuestions('t-1');
        assert.equal(cards.length, 1);
        const card = cards[0]!;
        assert.equal(card.question_id, 'q-1');
        assert.equal(card.header, '选择');
        assert.equal(card.call_id, 'tool-q1');
        assert.deepEqual(
            card.questions.map(question => question.id),
            ['q-1:0', 'q-1:1']
        );

        const applied = await gateways.questions.answerQuestions({
            command_id: 'a-1',
            session_id: 't-1',
            question_id: 'q-1',
            version: card.version,
            answers: [
                { id: 'q-1:0', selected: ['A'] },
                { id: 'q-1:1', selected: ['x', 'y'], custom: '补充' },
            ],
        });
        assert.deepEqual(applied, { status: 'applied', outcome: 'answered' });
        assert.deepEqual(fake.questionResponses[0], {
            requestId: 'q-1',
            action: 'accept',
            answers: [{ selected: ['A'] }, { selected: ['x', 'y'], custom: '补充' }],
        });
        assert.equal(gateways.questions.listQuestions('t-1').length, 0);
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('压缩与上下文读数', async () => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    try {
        assert.deepEqual(await gateways.compaction.compact('t-1', new AbortController().signal), { kind: 'compacted', items: 3, tokens: 1200 });
        fake.state.compact = { success: false, compactedCount: 0, savedTokens: 0, code: 'nothing_to_compact' };
        assert.deepEqual(await gateways.compaction.compact('t-1', new AbortController().signal), { kind: 'nothing' });
        fake.state.compact = { success: false, compactedCount: 0, savedTokens: 0, code: 'already_compacting' };
        assert.deepEqual(await gateways.compaction.compact('t-1', new AbortController().signal), { kind: 'busy' });
        // An agent still working its turn answers busy too, not a failure.
        fake.state.compact = { success: false, compactedCount: 0, savedTokens: 0, code: 'busy', error: 'Session is busy' };
        assert.deepEqual(await gateways.compaction.compact('t-1', new AbortController().signal), { kind: 'busy' });
        assert.deepEqual(await gateways.compaction.context('t-1'), { used: 16000, window: 128000, percent: 12.5 });
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('模型切换更新线程并回读', async () => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    try {
        const selected = await gateways.session.selectModel({
            command_id: 's-1',
            session_id: 't-1',
            provider: 'p2',
            model: 'm2',
            reasoning_effort: 'high',
        });
        assert.deepEqual(selected, { selected: { provider: 'p2', model: 'm2', reasoning_effort: 'high' } });
        assert.equal(fake.state.threads[0]!.model, 'p2:m2');
        assert.equal(fake.state.threads[0]!.reasoningEffort, 'high');
        const settings = await gateways.session.settings('t-1');
        assert.deepEqual(settings.model, { provider: 'p2', model: 'm2', reasoning_effort: 'high' });
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('历史分页与 follow 快照', async () => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    try {
        const page = await gateways.session.history({ kind: 'session', session_id: 't-1' }, { max_messages: 2 });
        assert.deepEqual(
            page.records.map(record => record.event.type),
            ['assistant/message', 'turn/end']
        );
        assert.equal(page.hasMore, true);

        const controller = new AbortController();
        const iterator = gateways.session.follow({ kind: 'session', session_id: 't-1' }, controller.signal)[Symbol.asyncIterator]();
        const first = await iterator.next();
        assert.equal(first.value!.type, 'snapshot');
        if (first.value!.type === 'snapshot') {
            assert.equal(first.value!.cursor, 4);
            assert.equal(first.value!.records.length, 4);
        }
        controller.abort();
        await iterator.return?.();
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('写出不等于确认，同文消息、错误线程或 assistant 消息不能误认作回执', async () => {
    const fake = await startFakeAlma();
    const { gateways, threadSocket } = makeGateways(fake);
    try {
        const [user, assistant] = fake.state.threads[0]!.messages;
        assistant!.metadata = { optimisticId: 'cmd-r1' };
        const request = { session_id: 't-1', request_id: 'cmd-r1', text: '你好', mode: 'queue' as const };
        await assert.rejects(gateways.session.prompt(request), /OUTCOME_UNKNOWN/);
        await assert.rejects(gateways.session.prompt(request), /OUTCOME_UNKNOWN/);
        assert.equal(threadSocket.sent.length, 1);
        user!.metadata = { optimisticId: 'cmd-r1' };
        for (let index = 0; index < 105; index++) {
            fake.state.threads[0]!.messages.push({ ...assistant!, id: 'later-' + index });
        }
        assert.equal(await gateways.session.reconcilePrompt('cmd-r1', 'other-thread'), false);
        assert.equal(await gateways.session.reconcilePrompt('cmd-r1', 't-1'), true);
        assert.deepEqual(await gateways.session.prompt(request), { accepted: true, delivery: 'confirmed' });
        assert.equal(threadSocket.sent.length, 1);
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('SQLite 跨重启保留编辑、移除及在途状态，确认丢失时禁止重发或继续冲刷', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alma-delivery-'));
    const fake = await startFakeAlma();
    const thread = fake.state.threads[0]!;
    thread.isGenerating = true;
    const open = () => {
        const socket = new FakeAlmaSocket();
        return {
            socket,
            gateways: createAlmaGateways({
                config: { baseUrl: fake.baseUrl, liveEvents: false },
                threadSocket: socket,
                pollIntervalMs: 0,
                ackTimeoutMs: 20,
                deliveryPath: join(dir, 'queue.sqlite'),
            }),
        };
    };
    let current = open();
    try {
        for (const request_id of ['first', 'second', 'third']) {
            await current.gateways.session.prompt({ request_id, session_id: thread.id, text: 'same', mode: 'queue' });
        }
        await current.gateways.session.queueUpdate({ command_id: 'change', session_id: thread.id, item_id: 'first', action: { kind: 'edit', text: 'new' } });
        await current.gateways.session.queueUpdate({ command_id: 'drop', session_id: thread.id, item_id: 'second', action: { kind: 'remove' } });
        await current.gateways.close();
        current = open();
        assert.deepEqual(
            (await current.gateways.session.detail(thread.id)).queue?.map(item => item.text),
            ['new', 'same']
        );
        thread.isGenerating = false;
        await current.gateways.session.restoreQueued();
        assert.equal(current.socket.sent.length, 1);
        assert.equal(await current.gateways.session.promptDelivery('first', thread.id), 'outcome_unknown');
        assert.equal(await current.gateways.session.promptDelivery('second', thread.id), 'removed');
        assert.equal(await current.gateways.session.promptDelivery('third', thread.id), 'queued');
        await current.gateways.close();
        current = open();
        await current.gateways.session.restoreQueued();
        assert.equal(current.socket.sent.length, 0);
        thread.messages[0]!.metadata = { optimisticId: 'first' };
        await current.gateways.session.restoreQueued();
        assert.equal(current.socket.sent.length, 1);
        assert.equal((current.socket.sent[0] as { data: { userMessageMetadata: { optimisticId: string } } }).data.userMessageMetadata.optimisticId, 'third');
    } finally {
        await current.gateways.close();
        await fake.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test('真实 WebSocket 对冷会话的 message_added 立即确认，相同正文不同请求各写一条', async () => {
    const fake = await startFakeAlma();
    const gateways = createAlmaGateways({ config: { baseUrl: fake.baseUrl }, ackTimeoutMs: 5_000, pollIntervalMs: 0 });
    try {
        for (let n = 0; n < 100 && !gateways.runtime.connected; n++) await delay(10);
        for (const request_id of ['one', 'two']) {
            const receipt = await gateways.session.prompt({ request_id, session_id: 't-1', text: 'same', mode: 'steer' });
            assert.equal(receipt.delivery, 'confirmed');
        }
        assert.deepEqual(
            fake.state.threads[0]!.messages.slice(-2).map(row => row.metadata.optimisticId),
            ['one', 'two']
        );
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('live DSH text reaches late and active readers once before committed ACP output', async t => {
    const fake = await startFakeAlma();
    const gateways = createAlmaGateways({ config: { baseUrl: fake.baseUrl }, pollIntervalMs: 0 });
    const controller = new AbortController();
    t.after(async () => {
        controller.abort();
        await gateways.close();
        await fake.close();
    });
    for (let n = 0; n < 100 && !gateways.runtime.connected; n++) await delay(10);
    const phases: string[] = [];
    gateways.session.bindDiagnostics(phase => phases.push(phase));
    const open = () => gateways.session.follow({ kind: 'session', session_id: 't-1' }, controller.signal)[Symbol.asyncIterator]();
    const reader = open();
    await reader.next();
    await gateways.session.prompt({ session_id: 't-1', request_id: 'one', text: 'test', mode: 'queue' });
    const send = (type: string, data: Record<string, unknown>) => fake.broadcastThread({ type, data: { threadId: 't-1', ...data } });
    send('agent_preview', { attemptId: 'a', kind: 'text-delta', text: '首字', index: 0 });
    send('agent_preview', { attemptId: 'a', kind: 'tool-call-delta', text: 'hidden', index: 1 });
    send('title_generated', { id: 't-1', title: 'Title' });
    const next = async () => Promise.race([reader.next().then(x => x.value), delay(900).then(() => null)]);
    const incoming = [];
    for (let i = 0; i < 5; i++) {
        const frame = await next();
        if (!frame) break;
        if (frame.type === 'assistant-stream') incoming.push(frame.frame.chunk);
        if (frame.type === 'event' && frame.event.type === 'session/title') break;
    }
    assert.deepEqual(incoming, [{ type: 'text-delta', index: 0, text: '首字' }]);
    const late = open();
    const snap = (await late.next()).value;
    assert.equal(snap.assistantStream.activeAttempt.stream[0].texts.join(''), '首字');
    await late.return?.();
    send('agent_preview', { attemptId: 'a', kind: 'text-delta', text: '后续', index: 0 });
    send('message_delta', { messageId: 'm', deltas: [{ type: 'part_add', part: { type: 'text', text: '首字后续' } }] });
    send('message_added', { id: 'm', message: { id: 'm', role: 'assistant', parts: [{ type: 'text', text: '首字后续' }] } });
    send('generation_completed', {});
    for (let i = 0; i < 5; i++) {
        const frame = await next();
        if (!frame) break;
        if (frame.type === 'assistant-stream') incoming.push(frame.frame.chunk);
        if (frame.type === 'event' && frame.event.type === 'turn/end') break;
    }
    assert.deepEqual(incoming.map(item => (item as { text: string }).text).join(''), '首字后续');
    assert.deepEqual(phases, ['submit', 'echo', 'first_text', 'completed']);
    const settled = open();
    assert.equal((await settled.next()).value.assistantStream, undefined);
    await settled.return?.();
    await reader.return?.();
});

test('DSH defaults come from the configured profile before creation and track changes independently of live sessions', async t => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    t.after(async () => {
        await gateways.close();
        await fake.close();
    });
    fake.state.defaultPermission = 'read-only';
    fake.state.permissionOptions = ['read-only', 'workspace-write', 'project-review'];
    fake.state.models.push({ ...fake.state.models[0]!, id: 'second' });
    fake.state.defaultAgentModel = 'second';
    const draft = () => gateways.session.newSessionDefaults(AbortSignal.timeout(1000));
    const count = fake.state.threads.length;
    const initial = await draft();
    assert.equal(initial?.permission_preset, 'read-only');
    assert.deepEqual(
        initial.permissions.options.map(item => item.value),
        fake.state.permissionOptions
    );
    assert.deepEqual(initial.models.default, { provider: 'p1', model: 'second' });
    assert.equal(fake.state.threads.length, count);
    const created = await gateways.session.create({ workspace_id: 'ws-1' });
    assert.equal(fake.state.threads.find(row => row.id === created.session_id)?.model, 'p1:second');
    await gateways.session.setPermissionPreset({ session_id: created.session_id, command_id: 'perm', preset: 'workspace-write' });
    await gateways.session.create({ workspace_id: 'ws-1', session_id: created.session_id });
    assert.equal((await draft())?.permission_preset, 'read-only');
    fake.state.defaultPermission = 'workspace-write';
    assert.equal((await draft())?.permission_preset, 'workspace-write');
    fake.state.permissionOptions = ['read-only'];
    const badPreset = await draft();
    assert.equal(badPreset?.permission_preset, undefined);
    assert.ok(badPreset?.catalog?.agents.length, '默认权限不可用时仍要下发 Agent 目录');
    fake.state.defaultsUnavailable = true;
    const noDefaults = await draft();
    assert.equal(noDefaults?.permission_preset, undefined);
    assert.ok(noDefaults?.catalog?.agents.length, '默认预选不可用时仍要下发 Agent 目录');
    await assert.rejects(gateways.session.create({ workspace_id: 'ws-1' }), { code: 'MODEL_UNAVAILABLE' });
    assert.equal(fake.state.threads.length, count + 1);
});

test('the hello directory never waits for an authoritative launch probe', async t => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    t.after(async () => {
        await gateways.close();
        await fake.close();
    });
    fake.state.defaultsDelayMs = 500;
    const draft = await gateways.session.newSessionDefaults(AbortSignal.timeout(2000));
    assert.ok(draft?.catalog?.agents.length);
    assert.equal(draft?.permission_preset, undefined);
    assert.equal(fake.state.threads.length, 1);
});

test('slow DSH defaults timeout still delivers the Agent catalog', async t => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    t.after(async () => {
        await gateways.close();
        await fake.close();
    });
    fake.state.defaultsDelayMs = 500;
    const draft = (await gateways.session.newSessionDefaults(AbortSignal.timeout(80))) as {
        permission_preset?: string;
        catalog?: { agents: { providerId: string; model: string }[] };
    };
    assert.equal(draft.permission_preset, undefined);
    assert.ok(draft.catalog?.agents.some(agent => agent.providerId === 'p1' && agent.model === 'm1'));
});

test('gateway binds a model and live DSH permissions on create, keeps ordinary threads separate', async () => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    try {
        const { session_id: id } = await gateways.session.create({ workspace_id: 'ws-1' });
        const thread = fake.state.threads.find(row => row.id === id)!;
        assert.equal(thread.model, 'p1:m1');
        assert.equal(thread.metadata.agentContextMode, 'native');
        assert.equal((await gateways.session.settings(id)).permission_preset, 'workspace-write');
        assert.deepEqual(
            (await gateways.session.permissionCatalog(id)).options.map(o => o.value),
            ['read-only', 'workspace-write']
        );
        assert.equal((await gateways.session.setPermissionPreset({ session_id: id, command_id: 'perm', preset: 'read-only' })).permission_preset, 'read-only');
        assert.equal((await gateways.session.settings(id)).permission_preset, 'read-only');
        assert.deepEqual((await gateways.session.permissionCatalog('t-1')).options, []);
        const catalog = await gateways.session.modelCatalog(id);
        assert.deepEqual(
            catalog.groups.map(g => g.id),
            ['p1']
        );
        assert.deepEqual(
            catalog.groups[0]?.models[0]?.reasoning?.efforts.map(e => e.id),
            ['low', 'high']
        );
        // A newly configured Agent can report no current effort even though the ordinary chat default is medium.
        thread.metadata.agentEffort = null;
        thread.reasoningEffort = 'medium';
        assert.equal((await gateways.session.settings(id)).model?.reasoning_effort, undefined);
        fake.state.models.shift();
        const regular = await gateways.session.create({ workspace_id: 'ws-1' });
        assert.equal(fake.state.threads.find(row => row.id === regular.session_id)?.model, 'p2:m2');
        fake.state.models.length = 0;
        await assert.rejects(gateways.session.create({ workspace_id: 'ws-1' }), { code: 'MODEL_UNAVAILABLE' });
    } finally {
        await gateways.close();
        await fake.close();
    }
});

test('Only the first confirmed mobile prompt previews a title until Alma names the thread', async t => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    t.after(async () => {
        await gateways.close();
        await fake.close();
    });
    const thread = fake.state.threads[0]!;
    thread.title = 'New Chat';
    thread.messages[0]!.metadata = { optimisticId: 'cmd-title' };
    await gateways.session.prompt({ session_id: thread.id, request_id: 'cmd-title', mode: 'queue', text: '   修复   工作区\n选择器  ' });
    assert.equal((await gateways.session.list())[0]!.title, '修复 工作区 选择器');
    assert.equal((await gateways.session.detail(thread.id)).title, '修复 工作区 选择器');
    thread.title = '手动命名';
    assert.equal((await gateways.session.list())[0]!.title, '手动命名');
    assert.equal((await gateways.session.detail(thread.id)).title, '手动命名');
    thread.title = 'New Chat';
    thread.metadata.titleByUser = true;
    assert.equal((await gateways.session.detail(thread.id)).title, 'New Chat');
});
for (const placeholder of ['新会话', '新对话']) {
    test(`an old mobile draft (${placeholder}) requests a title only for its first confirmed prompt`, async t => {
        const fake = await startFakeAlma();
        const { gateways } = makeGateways(fake);
        t.after(async () => {
            await gateways.close();
            await fake.close();
        });
        const thread = fake.state.threads[0]!;
        thread.title = placeholder;
        thread.messages[0]!.metadata = { optimisticId: 'cmd-legacy' };
        assert.equal((await gateways.session.list())[0]!.title, '新会话');
        await gateways.session.prompt({ session_id: thread.id, request_id: 'cmd-legacy', mode: 'queue', text: '旧会话第一条消息' });
        for (let i = 0; i < 50 && thread.title === placeholder; i++) await delay(10);
        assert.equal(thread.title, '自动生成的标题');
        assert.equal((await gateways.session.detail(thread.id)).title, '自动生成的标题');
    });
}
test('a blank from a different workspace cannot override the selection', async t => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    t.after(async () => {
        await gateways.close();
        await fake.close();
    });
    fake.state.workspaces.push({ id: 'other', name: 'Other', path: '/tmp/other' });
    const blank = await gateways.session.create({ workspace_id: 'ws-1' });
    const result = await gateways.session.create({ workspace_id: 'other', session_id: blank.session_id });
    assert.notEqual(result.session_id, blank.session_id);
    assert.equal(fake.state.threads.find(v => v.id === result.session_id)?.workspaceId, 'other');
});

test('hello catalog and explicit Agent/ordinary selection reach Alma with the requested model', async () => {
    const fake = await startFakeAlma();
    const { gateways } = makeGateways(fake);
    try {
        fake.state.models.push({
            providerId: 'p3',
            providerName: 'Claude',
            providerType: 'acp',
            id: 'sonnet',
            name: 'Sonnet',
            capabilities: {},
        });
        const draft = (await gateways.session.newSessionDefaults(AbortSignal.timeout(1000))) as {
            catalog?: { agents: { providerId: string; model: string }[] };
        };
        assert.ok(draft.catalog?.agents.some(a => a.providerId === 'p3' && a.model === 'sonnet'));

        const { session_id: claudeId } = await gateways.session.create({
            workspace_id: 'ws-1',
            agent_provider_id: 'p3',
            agent_model: 'sonnet',
        });
        const claude = fake.state.threads.find(row => row.id === claudeId)!;
        assert.equal(claude.model, 'p3:sonnet');
        assert.equal(claude.metadata.agentContextMode, 'native');

        const reused = await gateways.session.create({
            workspace_id: 'ws-1',
            session_id: claudeId,
            agent_provider_id: 'p3',
            agent_model: 'sonnet',
        });
        assert.equal(reused.session_id, claudeId);

        const switched = await gateways.session.create({
            workspace_id: 'ws-1',
            session_id: claudeId,
            agent_provider_id: 'p1',
            agent_model: 'm1',
        });
        assert.notEqual(switched.session_id, claudeId);
        assert.equal(fake.state.threads.find(row => row.id === switched.session_id)?.model, 'p1:m1');

        const ordinary = await gateways.session.create({ workspace_id: 'ws-1', ordinary: true });
        const plain = fake.state.threads.find(row => row.id === ordinary.session_id)!;
        assert.equal(plain.model, 'p2:m2');
        assert.equal(plain.metadata.agentContextMode, undefined);

        await assert.rejects(gateways.session.create({ workspace_id: 'ws-1', agent_provider_id: 'missing', agent_model: 'none' }), {
            code: 'MODEL_UNAVAILABLE',
        });
    } finally {
        await gateways.close();
        await fake.close();
    }
});
