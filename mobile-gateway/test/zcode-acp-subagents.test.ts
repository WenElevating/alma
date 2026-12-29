/**
 * ZCode 子代理解析/折叠与 bridge 扩展方法测试（无真实子进程，内存桩 + 注入文件系统）。
 */
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { ZcodeProtocolError } from '../src/integrations/zcode/protocol.ts';
import { toolUpdateFromEvent } from '../src/zcode-acp/mapping.ts';
import { ZcodeAcpServer } from '../src/zcode-acp/server.ts';
import { ZcodeSubagentBridge, type SubagentFsPort } from '../src/zcode-acp/subagent-bridge.ts';
import {
    extractSubagentResultText,
    findAgentCallLinks,
    foldSubagentMessages,
    isSubagentLaunchReceipt,
    parseAgentLaunchInfo,
    parseRunMetadata,
} from '../src/zcode-acp/subagents.ts';
import { FakeZcodeHost, fakeSpawnFactory } from './zcode/fake-host.ts';

const metaCompleted = JSON.stringify({
    agentId: 'agent_1',
    childSessionId: 'sess_subagent_agent_1',
    parentSessionId: 'zc-parent',
    parentToolUseId: 'call_launch_1',
    profileId: 'Explore',
    description: '查找登录逻辑',
    prompt: '找出所有登录入口',
    status: 'completed',
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:01:00.000Z',
    completedAt: '2026-12-29T10:01:00.000Z',
    totalTokens: 12345,
});

function fakeFs(files: Record<string, string>, dirs: string[]): SubagentFsPort {
    const dirSet = new Set(dirs);
    return {
        async readFile(p: string) {
            const key = p.replace(/\\/gu, '/');
            if (!(key in files)) throw new Error(`ENOENT ${key}`);
            return files[key]!;
        },
        async readdir(p: string) {
            const prefix = p.replace(/\\/gu, '/') + '/';
            const names = new Set<string>();
            for (const f of [...Object.keys(files), ...dirSet]) {
                const norm = f.replace(/\\/gu, '/');
                if (norm.startsWith(prefix)) {
                    const rest = norm.slice(prefix.length).split('/')[0];
                    if (rest) names.add(rest);
                }
            }
            return [...names];
        },
        async isDirectory(p: string) {
            return dirSet.has(p.replace(/\\/gu, '/'));
        },
    };
}

test('foldSubagentMessages ignores user notifications, folds tool states and extracts final answer', () => {
    const messages = [
        { info: { role: 'user', time: { created: 1 } }, parts: [{ type: 'text', text: 'prompt' }] },
        {
            info: { role: 'assistant', time: { created: 2 } },
            parts: [
                { type: 'reasoning', id: 'r1', text: '先看目录' },
                { type: 'tool', callID: 'c1', tool: 'Read', state: { status: 'running', input: { file_path: 'a.ts' } } },
            ],
        },
        {
            info: { role: 'user', synthetic: true, visibility: 'model-only', time: { created: 3 } },
            parts: [{ type: 'text', text: '<task-notification>x</task-notification>' }],
        },
        {
            info: { role: 'assistant', time: { created: 4 } },
            parts: [
                { type: 'tool', callID: 'c1', tool: 'Read', state: { status: 'completed', input: { file_path: 'a.ts' }, output: 'x'.repeat(100) } },
                { type: 'text', id: 't1', text: '最终结论：有 3 处入口' },
            ],
        },
    ];
    const folded = foldSubagentMessages(messages, { maxOutputChars: 64 });
    assert.deepEqual(
        folded.steps.map(s => s.kind),
        ['reasoning', 'tool', 'text']
    );
    assert.equal(folded.steps[1]!.state, 'done');
    assert.equal(folded.steps[1]!.detail, 'a.ts');
    assert.equal(folded.steps[1]!.truncated, true);
    assert.equal(folded.steps[1]!.outputText!.length, 65);
    assert.equal(folded.result, '最终结论：有 3 处入口');
    assert.equal(folded.toolCallCount, 1);
    assert.equal(folded.error, '');
});

test('foldSubagentMessages reports failed tools and assistant error, ignores launch receipts as result', () => {
    const folded = foldSubagentMessages([
        {
            info: { role: 'assistant', time: { created: 1 } },
            parts: [
                { type: 'tool', callID: 'c1', tool: 'Bash', state: { status: 'error', input: { command: 'ls' }, error: 'denied' } },
                { type: 'text', text: 'Async agent launched successfully. agentId: a' },
            ],
        },
        { info: { role: 'assistant', time: { created: 2 }, error: { message: '模型超时' } }, parts: [] },
    ]);
    assert.equal(folded.steps[0]!.state, 'failed');
    assert.equal(folded.steps[0]!.outputText, 'denied');
    assert.equal(folded.result, '');
    assert.equal(folded.error, '模型超时');
});

test('launch receipt helpers cover both initial and resumed background agents', () => {
    assert.equal(isSubagentLaunchReceipt('Async agent launched successfully.\nagentId: a'), true);
    assert.equal(isSubagentLaunchReceipt('Agent "agent_1" was stopped (completed); resumed it in the background with your message.'), true);
    assert.equal(extractSubagentResultText('Async agent launched successfully.\nagentId: a'), '');
    assert.equal(extractSubagentResultText(JSON.stringify({ status: 'async_launched', agentId: 'a' })), '');
    assert.equal(extractSubagentResultText('真实结果'), '真实结果');
});

test('parseAgentLaunchInfo and findAgentCallLinks read part metadata and output', () => {
    const info = parseAgentLaunchInfo({
        type: 'tool',
        callID: 'call_1',
        tool: 'Agent',
        metadata: { agentId: 'agent_9' },
        state: { status: 'completed', input: { description: 'd', prompt: 'p', subagent_type: 'Explore' }, output: 'Async agent launched...' },
    });
    assert.equal(info.agentId, 'agent_9');
    assert.equal(info.childSessionId, 'sess_subagent_agent_9');
    const links = findAgentCallLinks([
        {
            info: { role: 'assistant' },
            parts: [
                {
                    type: 'tool',
                    callID: 'call_1',
                    tool: 'Agent',
                    state: { status: 'completed', input: { description: 'd', prompt: 'p', subagent_type: 'Explore' } },
                },
            ],
        },
    ]);
    assert.equal(links.length, 1);
    assert.equal(links[0]!.toolCallId, 'call_1');
    assert.equal(links[0]!.subagentType, 'Explore');
});

test('toolUpdateFromEvent remembers tool names on progress events that omit toolName', () => {
    const seen = new Set<string>();
    const names = new Map<string, string>();
    const first = toolUpdateFromEvent(
        { seq: 1, sessionId: 's', type: 'tool.updated', payload: { toolCallId: 'c1', toolName: 'Bash', kind: 'scheduled', input: { command: 'ls' } } } as never,
        seen,
        undefined,
        names
    );
    assert.equal(first!.title, 'Bash');
    const prog = toolUpdateFromEvent(
        { seq: 2, sessionId: 's', type: 'tool.updated', payload: { toolCallId: 'c1', kind: 'progress', stdoutTail: 'partial' } } as never,
        seen,
        undefined,
        names
    );
    assert.equal(prog!.toolCallId, 'c1');
    assert.equal(prog!.status, 'in_progress');
});

test('toolUpdateFromEvent attaches _meta.zcodeSubagent on mirrored child events and marks resume async', () => {
    const seen = new Set<string>();
    const names = new Map<string, string>();
    toolUpdateFromEvent(
        { seq: 1, sessionId: 's', type: 'tool.updated', payload: { toolCallId: 'c1', toolName: 'Bash', kind: 'scheduled', input: {} } } as never,
        seen,
        undefined,
        names
    );
    const prog = toolUpdateFromEvent(
        {
            seq: 2,
            sessionId: 's',
            type: 'tool.updated',
            payload: {
                toolCallId: 'tool_subagent_a1_call_c9',
                toolName: 'Bash',
                kind: 'progress',
                stdoutTail: 'out',
                parentToolCallId: 'call_parent',
                agentId: 'a1',
                childSessionId: 'sess_subagent_a1',
                source: 'subagent',
                background: true,
            },
        } as never,
        seen,
        undefined,
        names
    );
    assert.equal(prog!.toolCallId, 'tool_subagent_a1_call_c9');
    assert.deepEqual(prog!._meta, {
        claudeCode: { parentToolUseId: 'call_parent' },
        zcodeSubagent: { agentId: 'a1', childSessionId: 'sess_subagent_a1', source: 'subagent', background: true },
    });
    assert.equal(prog!.status, 'in_progress');

    const resume = toolUpdateFromEvent(
        {
            seq: 3,
            sessionId: 's',
            type: 'tool.updated',
            payload: {
                toolCallId: 'call_resume',
                toolName: 'Agent',
                kind: 'result',
                result: { success: true, content: 'Agent "agent_1" was stopped (completed); resumed it in the background with your message.' },
            },
        } as never,
        seen,
        undefined,
        names
    );
    assert.deepEqual((resume!._meta as Record<string, unknown>).claudeCode, { toolResponse: { isAsync: true, status: 'async_launched' } });
});

function bridgeDeps(overrides: Partial<ConstructorParameters<typeof ZcodeSubagentBridge>[0]> = {}) {
    const requests: { method: string; params: unknown }[] = [];
    const handlers = new Map<string, (params: Record<string, unknown>) => unknown>();
    const files: Record<string, string> = {
        '/agents/zc-parent/agent_1/metadata.json': metaCompleted,
    };
    const dirs = ['/agents', '/agents/zc-parent', '/agents/zc-parent/agent_1'];
    const fsp = fakeFs(files, dirs);
    const deps: ConstructorParameters<typeof ZcodeSubagentBridge>[0] = {
        appServer: async () => ({
            request: async (method: string, params: unknown) => {
                requests.push({ method, params });
                const h = handlers.get(method);
                if (!h) throw new ZcodeProtocolError('-32601', `Method not found: ${method}`);
                return h(params as Record<string, unknown>);
            },
        }),
        resolveZcodeSessionId: id => (id === 'acp-1' ? 'zc-parent' : id),
        isKnownSession: id => id === 'acp-1',
        agentsRootDir: '/agents',
        fs: fsp,
        now: () => 1730000000000,
        ...overrides,
    };
    return { bridge: new ZcodeSubagentBridge(deps), requests, handlers, files, dirs };
}

test('_alma/zcode/subagents merges paginated catalog with metadata prompt and token counts', async () => {
    const { bridge, handlers } = bridgeDeps();
    let page = 0;
    handlers.set('session/subagents', () => {
        page += 1;
        if (page === 1) {
            return {
                revision: 7,
                childSessionIds: ['sess_subagent_agent_1', 'sess_subagent_agent_2'],
                running: [
                    {
                        childSessionId: 'sess_subagent_agent_2',
                        agentId: 'agent_2',
                        toolCallId: 'call_running',
                        subagentType: 'general-purpose',
                        title: '正在改代码',
                        startedAt: 1730000001000,
                        status: 'running',
                    },
                ],
                ended: {
                    total: 2,
                    items: [
                        {
                            childSessionId: 'sess_subagent_agent_1',
                            toolCallId: 'call_launch_1',
                            subagentType: 'Explore',
                            title: '查找登录逻辑',
                            status: 'success',
                            summary: '3 处入口',
                            startedAt: 1798500000000,
                            endedAt: 1798500060000,
                        },
                    ],
                    nextCursor: 'c2',
                },
            };
        }
        return {
            revision: 7,
            childSessionIds: ['sess_subagent_agent_3'],
            running: [],
            ended: {
                total: 2,
                items: [{ childSessionId: 'sess_subagent_agent_3', subagentType: 'Explore', title: '查测试', status: 'failed', summary: 'boom' }],
            },
        };
    });
    handlers.set('session/messages', () => ({ messages: [] }));

    const result = (await bridge.handle('_alma/zcode/subagents', { sessionId: 'acp-1' })) as Record<string, unknown>;
    assert.equal(result.counted, true);
    assert.equal(page, 2);
    const nodes = result.nodes as Record<string, unknown>[];
    assert.equal(nodes.length, 3);
    assert.deepEqual(nodes[1], {
        session_id: 'sess_subagent_agent_1',
        parent_session_id: 'acp-1',
        label: '查找登录逻辑',
        mode: 'one-shot',
        agent_type: 'explore',
        running: false,
        settled: true,
        created_at: 1798500000000,
        settled_ms: 60000,
        tokens: 12345,
        has_children: false,
        depth: 1,
        tool_call_id: 'call_launch_1',
        can_prompt: false,
        can_interrupt: false,
        outcome: 'success',
        prompt_summary: '找出所有登录入口',
        result_summary: '3 处入口',
        agent_id: 'agent_1',
        subagent_type: 'Explore',
        child_session_id: 'sess_subagent_agent_1',
    });
    assert.equal(nodes[0]!.running, true);
    assert.equal(nodes[0]!.can_interrupt, true);
    assert.equal(nodes[2]!.outcome, 'failed');
});

test('_alma/zcode/subagents resumes an inactive parent session without ever calling session/create', async () => {
    const { bridge, requests, handlers } = bridgeDeps();
    let resumed = false;
    handlers.set('session/resume', params => {
        assert.deepEqual(params, { sessionId: 'zc-parent' });
        resumed = true;
        return {};
    });
    handlers.set('session/subagents', () => {
        if (!resumed) throw new ZcodeProtocolError('-32004', 'Session is not active: zc-parent');
        return { revision: 1, childSessionIds: [], running: [], ended: { total: 0, items: [] } };
    });
    handlers.set('session/messages', () => ({ messages: [] }));

    const result = (await bridge.handle('_alma/zcode/subagents', { sessionId: 'acp-1' })) as Record<string, unknown>;
    assert.equal(resumed, true);
    assert.equal(result.counted, true);
    assert.equal(
        requests.some(r => r.method === 'session/create'),
        false
    );
});

test('_alma/zcode/subagents falls back to metadata.json when catalog RPC is unavailable', async () => {
    const { bridge, handlers } = bridgeDeps();
    handlers.set('session/subagents', () => {
        throw new Error('disk locked');
    });
    handlers.set('session/messages', () => {
        throw new Error('session is not active');
    });
    const result = (await bridge.handle('_alma/zcode/subagents', { sessionId: 'acp-1' })) as Record<string, unknown>;
    assert.equal(result.counted, true);
    const nodes = result.nodes as Record<string, unknown>[];
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0]!.tool_call_id, 'call_launch_1');
});

test('_alma/zcode/subagentTranscript rejects a child of another session and returns steps for its own', async () => {
    const foreign = { ...JSON.parse(metaCompleted), agentId: 'agent_foreign', childSessionId: 'sess_subagent_agent_foreign', parentSessionId: 'zc-OTHER' };
    const { bridge, handlers, files, dirs } = bridgeDeps();
    files['/agents/zc-parent/agent_foreign/metadata.json'] = JSON.stringify(foreign);
    dirs.push('/agents/zc-parent/agent_foreign');
    handlers.set('session/messages', params => {
        const sid = (params as { sessionId: string }).sessionId;
        if (sid === 'sess_subagent_agent_1') {
            return {
                messages: [
                    {
                        info: { role: 'assistant', time: { created: 1 } },
                        parts: [
                            { type: 'tool', callID: 't1', tool: 'Grep', state: { status: 'completed', input: { pattern: 'login' }, output: '3 hits' } },
                            { type: 'text', text: '共 3 处登录' },
                        ],
                    },
                ],
            };
        }
        return { messages: [] };
    });

    await assert.rejects(
        bridge.handle('_alma/zcode/subagentTranscript', { sessionId: 'acp-1', childSessionId: 'sess_subagent_agent_foreign' }),
        /does not belong/
    );

    const detail = (await bridge.handle('_alma/zcode/subagentTranscript', { sessionId: 'acp-1', childSessionId: 'sess_subagent_agent_1' })) as Record<
        string,
        unknown
    >;
    assert.equal(detail.result, '共 3 处登录');
    assert.equal(detail.prompt, '找出所有登录入口');
    assert.equal((detail.steps as unknown[]).length, 2);
    assert.equal((detail.node as Record<string, unknown>).outcome, 'success');
});

test('_alma/zcode/cancelSubagent resolves underlying zcode session id and handles unsupported method', async () => {
    const { bridge, requests, handlers } = bridgeDeps();
    handlers.set('session/cancelBackgroundTask', () => ({ cancelled: true, status: 'cancelled', taskId: 'agent_1' }));
    const res = (await bridge.handle('_alma/zcode/cancelSubagent', { sessionId: 'acp-1', taskId: 'agent_1' })) as Record<string, unknown>;
    assert.deepEqual(res, { supported: true, cancelled: true, status: 'cancelled' });
    const cancelCall = requests.find(r => r.method === 'session/cancelBackgroundTask')!;
    assert.deepEqual(cancelCall.params, { sessionId: 'zc-parent', taskId: 'agent_1' });

    const unsupported = new ZcodeSubagentBridge({
        appServer: async () => ({
            request: async () => {
                throw new ZcodeProtocolError('-32601', 'Method not found');
            },
        }),
        resolveZcodeSessionId: id => id,
    });
    assert.deepEqual(await unsupported.handle('_alma/zcode/cancelSubagent', { sessionId: 's', taskId: 'a' }), { supported: false });
});

test('ZcodeAcpServer dispatches _alma/zcode/* extension requests end-to-end over ACP JSON-RPC', async t => {
    const host = new FakeZcodeHost();
    host.defaultResponses['session/send'] = {};
    const input = new PassThrough();
    const output = new PassThrough();
    const server = new ZcodeAcpServer({
        zcodeEntry: 'fake.cjs',
        cwd: '/tmp/demo',
        input,
        output,
        spawnImpl: fakeSpawnFactory(host) as never,
        log: () => {},
        subagentAgentsRootDir: '/nonexistent-agents',
        subagentFs: fakeFs({}, []),
    });
    server.start();
    t.after(() => server.close());

    const rl = createInterface({ input: output });
    let nextId = 1;
    const pending = new Map<number, (v: unknown) => void>();
    rl.on('line', line => {
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
        if (msg.id !== undefined && pending.has(msg.id)) {
            const resolve = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) throw new Error(msg.error.message);
            resolve(msg.result);
        }
    });
    const call = (method: string, params: unknown) =>
        new Promise<unknown>(resolve => {
            const id = nextId++;
            pending.set(id, resolve);
            input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });

    await call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const session = (await call('session/new', { cwd: '/tmp/demo', mcpServers: [] })) as { sessionId: string };
    host.responder = frame => {
        if (frame.method === 'session/subagents') return { revision: 2, childSessionIds: [], running: [], ended: { total: 0, items: [] } };
        if (frame.method === 'session/messages') return { messages: [] };
        return undefined;
    };
    const listed = (await call('_alma/zcode/subagents', { sessionId: session.sessionId })) as Record<string, unknown>;
    assert.equal(listed.counted, true);
    assert.deepEqual(listed.nodes, []);
    const initResult = (await call('initialize', { protocolVersion: 1, clientCapabilities: {} })) as Record<string, unknown>;
    assert.deepEqual((initResult.agentCapabilities as Record<string, unknown>)._meta, { zcodeSubagents: true });
});

test('parseRunMetadata tolerates malformed JSON and missing agentId', () => {
    assert.equal(parseRunMetadata('{bad json'), null);
    assert.equal(parseRunMetadata('{"status":"running"}'), null);
    assert.equal(parseRunMetadata(metaCompleted)?.profileId, 'Explore');
});
