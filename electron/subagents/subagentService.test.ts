import { describe, expect, it } from 'vitest';
import { SubagentService, type ThreadContext } from './subagentService';
import { ZcodeSubagentSource } from './zcodeSource';
import { ZcodeColdStore, type ZcodeSqliteReader } from './zcodeColdStore';
import { BuiltinTaskSubagentSource } from './builtinSource';
import { SubagentServiceError } from './types';
import type { TaskRecord } from '../tools/taskManager';

const meta1 = JSON.stringify({
    agentId: 'agent_1',
    childSessionId: 'sess_subagent_agent_1',
    parentSessionId: 'zc-1',
    parentToolUseId: 'call_a',
    profileId: 'Explore',
    description: '查后端日志',
    prompt: '读 server-go 的日志实现',
    status: 'completed',
    createdAt: '2026-12-29T10:00:00Z',
    completedAt: '2026-12-29T10:02:00Z',
    totalDurationMs: 120000,
    totalTokens: 8000,
});

const metaRunning = JSON.stringify({
    agentId: 'agent_2',
    childSessionId: 'sess_subagent_agent_2',
    parentSessionId: 'zc-1',
    parentToolUseId: 'call_b',
    profileId: 'Explore',
    description: '查移动端日志',
    prompt: '读 Flutter 日志',
    status: 'running',
    createdAt: new Date(Date.now() - 5000).toISOString(),
    updatedAt: new Date().toISOString(),
});

function makeColdStore(opts: { withDb?: boolean } = {}): ZcodeColdStore {
    const files: Record<string, string> = {
        '/cli/agents/zc-1/agent_1/metadata.json': meta1,
        '/cli/agents/zc-1/agent_2/metadata.json': metaRunning,
        '/cli/agents/zc-1/agent_1/output.txt': '最终报告：共 4 处上报点',
    };
    const dirs: Record<string, string[]> = { '/cli/agents/zc-1': ['agent_1', 'agent_2'] };
    const messagesBySession: Record<string, Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }>> = {
        sess_subagent_agent_1: [
            { info: { role: 'user' }, parts: [{ type: 'text', text: '读日志实现' }] },
            {
                info: { role: 'assistant' },
                parts: [
                    { type: 'reasoning', text: '先 grep' },
                    { type: 'tool', callID: 't1', tool: 'Grep', state: { status: 'completed', input: { pattern: 'log' }, output: '4 matches' } },
                    { type: 'text', text: '最终报告：共 4 处上报点' },
                ],
            },
        ],
        sess_subagent_agent_2: [{ info: { role: 'assistant' }, parts: [{ type: 'text', text: '正在分析…' }] }],
    };
    const openDbFn = (dbPath: string): ZcodeSqliteReader | null => {
        if (dbPath.replace(/\\/gu, '/') !== '/cli/db/db.sqlite') return null;
        return {
            all(sql: string, ...params: unknown[]) {
                if (sql.startsWith('SELECT id, data FROM message')) {
                    const sid = String(params[0]);
                    const msgs = messagesBySession[sid];
                    if (!msgs) return [];
                    return msgs.map((m, idx) => ({ id: `${sid}#${idx}`, data: JSON.stringify(m.info) })).reverse();
                }
                if (sql.startsWith('SELECT id FROM session')) {
                    return messagesBySession[String(params[0])] ? [{ id: params[0] }] : [];
                }
                if (sql.startsWith('SELECT data FROM part')) {
                    const mid = String(params[0]);
                    const [sid, idxStr] = mid.split('#');
                    const found = messagesBySession[sid ?? '']?.[Number(idxStr)];
                    return (found?.parts ?? []).map(p => ({ data: JSON.stringify(p) }));
                }
                return [];
            },
            close() {},
        };
    };
    return new ZcodeColdStore({
        cliDir: '/cli',
        ...(opts.withDb === false ? {} : { openDb: async p => openDbFn(p) }),
        readText: p => files[p.replace(/\\/gu, '/')] ?? null,
        listDir: p => dirs[p.replace(/\\/gu, '/')] ?? null,
    });
}

function threadCtx(messages: Array<Record<string, unknown>>, overrides: Partial<ThreadContext> = {}): ThreadContext {
    return {
        threadId: 't1',
        providerId: 'zcode-acp',
        model: 'zcode-acp:official:GLM-5.4',
        isGenerating: true,
        thread: { id: 't1', metadata: { agentBinding: { sessionId: 'zc-1' } } },
        messages: messages.map(m => ({ message: { role: 'assistant', parts: [m] }, timestamp: '2026-12-29T10:00:01Z' })),
        ...overrides,
    };
}

describe('SubagentService (ZCode)', () => {
    const makeService = (store = makeColdStore(), liveCancel?: (threadId: string, taskId: string) => Promise<{ supported: boolean; cancelled: boolean }>) =>
        new SubagentService({
            adapters: [
                new ZcodeSubagentSource({
                    store,
                    resolveZcodeSessionId: t => (t.metadata as { agentBinding?: { sessionId?: string } } | undefined)?.agentBinding?.sessionId ?? '',
                    ...(liveCancel ? { liveCancel } : {}),
                }),
            ],
            loadThread: () => threadCtx([]),
        });

    it('shows async-launched Agent parts with running subagents as running, not done, and exposes canPrompt=false', async () => {
        const service = makeService();
        const tree = await service.listTree('t1', true);
        expect(tree.counted).toBe(true);
        const nodes = tree.nodes as Array<Record<string, unknown>>;
        expect(nodes.length).toBe(2);
        const runningNode = nodes.find(n => n.session_id === 'sess_subagent_agent_2')!;
        expect(runningNode.running).toBe(true);
        expect(runningNode.outcome).toBe('running');
        expect(runningNode.can_prompt).toBe(false);
        expect(runningNode.can_interrupt).toBe(true);

        const doneNode = nodes.find(n => n.session_id === 'sess_subagent_agent_1')!;
        expect(doneNode.running).toBe(false);
        expect(doneNode.can_prompt).toBe(false);
        expect(doneNode.can_interrupt).toBe(false);
        // 详情读取真实 transcript 与 output.txt，绝不返回启动回执。
        const detail = (await service.getDetail('t1', 'sess_subagent_agent_1')) as Record<string, unknown>;
        expect(detail.result).toBe('最终报告：共 4 处上报点');
        expect(detail.prompt).toBe('读 server-go 的日志实现');
        expect((detail.steps as unknown[]).length).toBeGreaterThan(0);
    });

    it('rejects prompt on read-only ZCode subagents with SUBAGENT_READ_ONLY', async () => {
        const service = makeService();
        await expect(service.prompt('t1', 'sess_subagent_agent_1', '继续', 'steer')).rejects.toMatchObject({
            status: 409,
            code: 'SUBAGENT_READ_ONLY',
        });
    });

    it('interrupts a running subagent through liveCancel and forbids interrupting a finished one', async () => {
        const calls: string[] = [];
        const service = makeService(makeColdStore(), async (_threadId: string, taskId: string) => {
            calls.push(taskId);
            return { supported: true, cancelled: true };
        });
        const res = await service.interrupt('t1', 'sess_subagent_agent_2');
        expect(res).toEqual({ accepted: true, cancelled: true });
        expect(calls).toEqual(['agent_2']);

        await expect(service.interrupt('t1', 'sess_subagent_agent_1')).rejects.toMatchObject({
            status: 409,
            code: 'SUBAGENT_CANNOT_INTERRUPT',
        });
    });

    it('throws 404 when thread or subagent does not belong to the thread', async () => {
        const service = new SubagentService({
            adapters: [
                new ZcodeSubagentSource({
                    store: makeColdStore(),
                    resolveZcodeSessionId: () => 'zc-1',
                }),
            ],
            loadThread: id => (id === 'missing' ? null : threadCtx([])),
        });
        await expect(service.getDetail('missing', 'x')).rejects.toBeInstanceOf(SubagentServiceError);
        await expect(service.getDetail('t1', 'call_unknown')).rejects.toMatchObject({ code: 'SUBAGENT_NOT_FOUND' });
    });
});

describe('ZcodeColdStore with fake SQLite', () => {
    it('reads messages and parts from sqlite via parameterized read-only queries', async () => {
        const partsByMsg: Record<string, unknown[]> = {
            m0: [{ type: 'text', text: '任务说明' }],
            m1: [
                { type: 'tool', callID: 'c1', tool: 'Read', state: { status: 'completed', input: { file_path: 'a.ts' }, output: 'ok' } },
                { type: 'text', text: '结论' },
            ],
        };
        const store = new ZcodeColdStore({
            cliDir: '/x',
            openDb: async (_p: string): Promise<ZcodeSqliteReader | null> => ({
                all(sql: string, ...params: unknown[]) {
                    if (sql.includes('FROM message')) {
                        return [
                            { id: 'm1', data: JSON.stringify({ role: 'assistant' }) },
                            { id: 'm0', data: JSON.stringify({ role: 'user' }) },
                        ];
                    }
                    if (sql.includes('FROM part')) return (partsByMsg[String(params[0])] ?? []).map(d => ({ data: JSON.stringify(d) }));
                    return [{ id: params[0] }];
                },
                close() {},
            }),
        });
        const t = await store.readTranscript('sess_subagent_agent_1');
        expect(t).not.toBeNull();
        expect(t!.steps.map(s => s.kind)).toEqual(['tool', 'text']);
        expect(t!.result).toBe('结论');
    });
});

describe('BuiltinTaskSubagentSource capabilities', () => {
    it('allows prompt and interrupt only while a builtin task is running', async () => {
        const tasks: Record<string, TaskRecord> = {
            task_running: {
                id: 'task_running',
                description: '运行中任务',
                prompt: 'p',
                subagentType: 'general-purpose',
                status: 'running',
                createdAt: '2026-12-29T10:00:00Z',
                updatedAt: '2026-12-29T10:00:00Z',
            } as TaskRecord,
            task_done: {
                id: 'task_done',
                description: '已完成任务',
                prompt: 'p2',
                subagentType: 'Explore',
                status: 'completed',
                createdAt: '2026-12-29T09:00:00Z',
                updatedAt: '2026-12-29T09:05:00Z',
                result: { success: true, result: '完成了', completedAt: '2026-12-29T09:05:00Z' },
            } as TaskRecord,
        };
        const sent: Array<{ taskId: string; text: string }> = [];
        const stopped: string[] = [];
        const source = new BuiltinTaskSubagentSource({
            listSubagentRows: () => [
                {
                    id: 'subagent-task_done-1',
                    parentToolCallId: 'pt2',
                    metadata: { subagentTaskId: 'task_done' },
                    message: { parts: [{ type: 'text', text: '完成了' }] },
                    timestamp: '2026-12-29T09:00:00Z',
                },
            ],
            liveSnapshots: () => [],
            getTask: id => tasks[id],
            listTasks: () => Object.values(tasks),
            sendToSubagent: async (taskId, text) => {
                sent.push({ taskId, text });
                return { ok: true };
            },
            stopSubagent: async taskId => {
                stopped.push(taskId);
                return { ok: true };
            },
        });

        const service = new SubagentService({
            adapters: [source],
            loadThread: () =>
                threadCtx(
                    [
                        {
                            type: 'tool-Task',
                            toolCallId: 'pt1',
                            toolName: 'Task',
                            state: 'output-available',
                            input: { description: '运行中任务', prompt: 'p' },
                            output: { taskId: 'task_running' },
                        },
                        {
                            type: 'tool-Task',
                            toolCallId: 'pt2',
                            toolName: 'Task',
                            state: 'output-available',
                            input: { description: '已完成任务', prompt: 'p2' },
                        },
                    ],
                    { providerId: 'openai', model: 'gpt-4o', isGenerating: false }
                ),
        });

        const tree = await service.listTree('t1', true);
        const nodes = tree.nodes as Array<Record<string, unknown>>;
        const runNode = nodes.find(n => n.session_id === 'task_running')!;
        const doneNode = nodes.find(n => n.session_id === 'task_done')!;
        expect(runNode.can_prompt).toBe(true);
        expect(runNode.can_interrupt).toBe(true);
        expect(doneNode.can_prompt).toBe(false);
        expect(doneNode.can_interrupt).toBe(false);

        await service.prompt('t1', 'task_running', '补充一句', 'steer');
        expect(sent).toEqual([{ taskId: 'task_running', text: '补充一句' }]);
        await service.interrupt('t1', 'task_running');
        expect(stopped).toEqual(['task_running']);
        await expect(service.prompt('t1', 'task_done', '你好', 'steer')).rejects.toMatchObject({ code: 'SUBAGENT_READ_ONLY' });
    });
});
