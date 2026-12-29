import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSubagentDetailRequest, ProtocolError, type SubagentRunDetail, type SubagentTree } from '../protocol/src/index.ts';
import { projectEvent } from '../src/events/event-projector.ts';
import { AlmaHttpError } from '../src/integrations/alma/client/http.ts';
import { parseMessageRow } from '../src/integrations/alma/client/types.ts';
import { projectMessage } from '../src/integrations/alma/projection/parts.ts';
import { SessionLog } from '../src/integrations/alma/projection/log.ts';
import { AlmaSubagentGateway } from '../src/integrations/alma/gateway/subagents.ts';
import { ALMA_UNAVAILABLE_CAPABILITIES } from '../src/integrations/alma/gateway/capabilities.ts';
import { SubagentService } from '../src/subagents/subagent-service.ts';

test('parseSubagentDetailRequest validates fields and blocks path traversal', () => {
    assert.deepEqual(parseSubagentDetailRequest({ session_id: 't1', subagent_id: 'sess_subagent_agent_1' }), {
        session_id: 't1',
        subagent_id: 'sess_subagent_agent_1',
    });
    assert.throws(() => parseSubagentDetailRequest({ session_id: 't1', subagent_id: '../other' }), ProtocolError);
    assert.throws(() => parseSubagentDetailRequest({ session_id: 't1', subagent_id: '' }), ProtocolError);
});

test('ALMA_UNAVAILABLE_CAPABILITIES no longer blocks subagent capabilities', () => {
    assert.equal(ALMA_UNAVAILABLE_CAPABILITIES.includes('subagent-tree'), false);
    assert.equal(ALMA_UNAVAILABLE_CAPABILITIES.includes('subagent-control'), false);
});

test('AlmaSubagentGateway maps tree and detail, reports counted:false on old desktop 404, and surfaces control results', async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const request = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
        calls.push({ method, path, body });
        if (path.endsWith('/subagent-runs')) {
            return {
                counted: true,
                nodes: [
                    {
                        session_id: 'sess_subagent_a1',
                        parent_session_id: 't1',
                        label: '查代码',
                        mode: 'one-shot',
                        running: false,
                        settled: true,
                        created_at: 1000,
                        has_children: false,
                        depth: 1,
                        can_prompt: false,
                        can_interrupt: false,
                        outcome: 'success',
                        tool_call_id: 'call_1',
                    },
                ],
                read_at: 2000,
            };
        }
        if (path.includes('/subagent-runs/missing/')) throw new AlmaHttpError('read only', 409, 'SUBAGENT_READ_ONLY');
        if (method === 'POST') return { accepted: true };
        if (path.includes('/subagent-runs/')) {
            return { node: { session_id: 'sess_subagent_a1' }, prompt: 'prompt', result: 'done', steps: [], truncated: false, revision: 1, read_at: 2000 };
        }
        return { accepted: true };
    };
    const gw = new AlmaSubagentGateway(null as never, { request });

    const tree = await gw.tree('t1', new AbortController().signal);
    assert.equal(tree.counted, true);
    assert.equal(tree.nodes[0]!.can_prompt, false);
    assert.equal(tree.nodes[0]!.tool_call_id, 'call_1');

    const detail = await gw.detail('t1', 'sess_subagent_a1', new AbortController().signal);
    assert.equal(detail.result, 'done');
    assert.equal(
        calls.some(c => c.path === '/api/threads/t1/subagent-runs/sess_subagent_a1'),
        true
    );

    assert.deepEqual(await gw.interrupt({ parent_session_id: 't1', session_id: 'call_1' }, new AbortController().signal), { accepted: true });
    await assert.rejects(gw.interrupt({ parent_session_id: 't1', session_id: 'missing' }, new AbortController().signal), ProtocolError);

    const oldGw = new AlmaSubagentGateway(null as never, {
        request: async () => {
            throw new AlmaHttpError('not found', 404, 'NOT_FOUND');
        },
    });
    const oldTree = await oldGw.tree('t1', new AbortController().signal);
    assert.equal(oldTree.counted, false);
    assert.deepEqual(oldTree.nodes, []);
});

test('SubagentService.detail authorizes read.session and delegates to gateway.detail', async () => {
    const scopes: string[] = [];
    const service = new SubagentService({
        gateway: {
            tree: async (): Promise<SubagentTree> => ({ root_session_id: 's', nodes: [], counted: true, read_at: 1 }),
            detail: async (rootSessionId: string, subagentId: string): Promise<SubagentRunDetail> => ({
                node: { session_id: subagentId, parent_session_id: rootSessionId },
                prompt: '',
                result: 'ok',
                steps: [],
                truncated: false,
                revision: 1,
                read_at: 1,
            }),
            prompt: async () => ({ accepted: true }),
            interrupt: async () => ({ accepted: true }),
        },
        authorize: {
            authorizeSession: async (_ctx, sessionId, scope) => {
                scopes.push(`${sessionId}:${scope}`);
                return { session_id: sessionId, workspace_id: 'w', is_subagent: false };
            },
        },
        commands: {
            execute: async () => ({ state: 'applied', result: {}, command_id: 'c', request_id: 'r' }) as never,
            requestId: () => 'r',
        },
    });
    const detail = await service.detail({} as never, 't1', 'sub-1', new AbortController().signal);
    assert.equal(detail.result, 'ok');
    assert.deepEqual(scopes, ['t1:read.session']);
});

test('projectMessage keeps nested child parts out of the main assistant stream and emits subagent_call on Agent calls', () => {
    const row = parseMessageRow({
        id: 't1--m1',
        threadId: 't1',
        message: {
            id: 'm1',
            role: 'assistant',
            parts: [
                { type: 'text', text: '我先派两个子代理去查。', state: 'done' },
                {
                    type: 'tool-Agent',
                    toolName: 'Agent',
                    toolCallId: 'call_parent1',
                    state: 'output-available',
                    input: { description: '查后端', subagent_type: 'Explore', prompt: '查看 electron/server.ts' },
                    output: [{ type: 'content', content: { type: 'text', text: 'Async agent launched successfully.' } }],
                    errorText: '',
                    asyncAgentLaunched: true,
                },
                {
                    type: 'text',
                    text: '子代理自己的思考或正文，绝不能串进主对话',
                    parentToolCallId: 'call_parent1',
                    state: 'done',
                },
                {
                    type: 'tool-Grep',
                    toolName: 'Grep',
                    toolCallId: 'tool_subagent_a1_c1',
                    state: 'output-available',
                    input: { pattern: 'foo' },
                    output: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
                    errorText: 'AI_NoSuchToolError: residual text',
                    parentToolCallId: 'call_parent1',
                },
            ],
        },
        timestamp: 1000,
    });
    assert.notEqual(row, null);
    const projected = projectMessage(row!)!;
    const events = projected.records.map(r => projectEvent(r, 't1', 'gen', 64 * 1024));
    const assistantTexts = events
        .filter(e => e.event_type === 'assistant/message')
        .flatMap(e => (e.payload.content as Array<{ text: string }>).map(b => b.text));
    assert.deepEqual(assistantTexts, ['我先派两个子代理去查。']);

    const toolCalls = events.filter(e => e.event_type === 'tool/call');
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0]!.payload.name, 'subagent');
    assert.equal(toolCalls[0]!.payload.category, 'subagents');
    assert.deepEqual(toolCalls[0]!.payload.subagent_call, {
        tool_call_id: 'call_parent1',
        label: '查后端',
        prompt: '查看 electron/server.ts',
        agent_type: 'Explore',
        async_launched: true,
    });

    // 残留 errorText 且 state 为 output-available 的顶层工具不误判为 is_error。
    const topLevel = projectMessage(
        parseMessageRow({
            id: 'm2',
            threadId: 't1',
            message: {
                id: 'm2',
                role: 'assistant',
                parts: [
                    {
                        type: 'tool-Bash',
                        toolName: 'Bash',
                        toolCallId: 'b1',
                        state: 'output-available',
                        output: [{ type: 'text', text: 'ok' }],
                        errorText: 'AI_NoSuchToolError residual',
                    },
                ],
            },
            timestamp: 2000,
        })!
    )!;
    const results = topLevel.records.map(r => projectEvent(r, 't1', 'gen', 64 * 1024)).filter(e => e.event_type === 'tool/result');
    assert.equal(results.length, 1);
    assert.equal(results[0]!.payload.is_error, false);
});

test('SessionLog.applyMessageUpdated replaces old visible records when a message becomes subagent-only', () => {
    const log = new SessionLog();
    const msg1 = parseMessageRow({
        id: 'm1',
        threadId: 't1',
        message: {
            id: 'm1',
            role: 'assistant',
            parts: [
                { type: 'text', text: '普通正文' },
                { type: 'tool-Read', toolName: 'Read', toolCallId: 'r1', state: 'input-available', input: { file_path: 'a.ts' } },
            ],
        },
        timestamp: 1000,
    })!;
    log.applyMessageAdded(msg1);
    assert.ok(log.records.some(r => r.event.type === 'tool/call'));

    // 子代理归属回填后，该 Read part 变成子代理内联子 part，主消息只剩空 parts → 旧记录必须被 replace 清理。
    const msg2 = parseMessageRow({
        id: 'm1',
        threadId: 't1',
        message: {
            id: 'm1',
            role: 'assistant',
            parts: [
                { type: 'tool-Read', toolName: 'Read', toolCallId: 'r1', state: 'input-available', input: { file_path: 'a.ts' }, parentToolCallId: 'call_p' },
            ],
        },
        timestamp: 1000,
    })!;
    log.applyMessageUpdated(msg2);
    const last = log.records.at(-1)!;
    assert.equal(last.event.type, 'assistant/message');
    const projectedLast = projectEvent(last, 't1', 'gen', 64 * 1024);
    assert.deepEqual(projectedLast.payload.surface_op, { op: 'replace', start_seq: 2, end_seq: 3 });
});
