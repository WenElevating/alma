/**
 * 测试用假 Alma 服务器：实现适配器用到的 HTTP 路由与三条 WebSocket 通道。
 *
 * 状态保存在内存里，所有端口由系统分配（`127.0.0.1:0`）；测试结束后 `close()`
 * 关闭所有连接与服务器。只实现 `integrations/alma` 真实读取/写入的字段，字段
 * 形状与 Alma `electron/server.ts` 的公开响应保持一致。
 *
 * @module dsh-remote/test/alma/fake-alma
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AlmaSocketLike } from '../../src/integrations/alma/client/ws.ts';

/** 假 Alma 里的一条工作区。 */
export interface FakeWorkspace {
    id: string;
    name: string;
    path: string;
    archivedAt?: string | null;
}

/** 假 Alma 里的一条线程。 */
export interface FakeThread {
    id: string;
    title: string;
    model: string | null;
    workspaceId: string | null;
    isGenerating: boolean;
    reasoningEffort: string | null;
    metadata: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
    messages: FakeMessageRow[];
}

/** 假 Alma 里的一条消息行。 */
export interface FakeMessageRow {
    id: string;
    threadId: string;
    message: { id: string; role: string; parts: unknown[] };
    metadata: Record<string, unknown>;
    timestamp: string;
    createdAt: string;
    updatedAt: string;
}

/** 假 Alma 的审批请求记录。 */
export interface FakeApproval {
    requestId: string;
    source: string;
    title: string;
    message: string;
    threadId: string;
    metadata: Record<string, unknown>;
}

/** 假 Alma 的提问请求记录。 */
export interface FakeQuestion {
    requestId: string;
    source: string;
    questions: unknown[];
    threadId: string;
    metadata: Record<string, unknown>;
}

/** 假 Alma 的初始状态。 */
export interface FakeAlmaState {
    defaultPermission?: string;
    permissionOptions?: string[];
    defaultAgentModel?: string;
    defaultsUnavailable?: boolean;
    defaultsDelayMs?: number;
    workspaces: FakeWorkspace[];
    threads: FakeThread[];
    models: Array<{ providerId: string; providerType: string; id: string; [key: string]: unknown }>;
    approvals: FakeApproval[];
    questions: FakeQuestion[];
    todos: Record<string, { content: string; status: string }[]>;
    contextUsage: Record<string, { usagePercent: number; totalTokens: number; contextWindow: number }>;
    uploads: { filename: string; mediaType: string; bytes: number }[];
    compact: { success: boolean; compactedCount: number; savedTokens: number; code?: string; error?: string };
}

/** 假 Alma 服务器句柄。 */
export interface FakeAlma {
    /** 模拟同版本重启或仅线程通道断开。 */
    disconnectThreads(): void;
    /** 本机入口基地址。 */
    baseUrl: string;
    /** 监听端口。 */
    port: number;
    /** 可变状态，测试可直接改。 */
    state: FakeAlmaState;
    /** 记录收到的审批决策。 */
    approvalResponses: { requestId: string; action: string }[];
    /** 记录收到的提问回答。 */
    questionResponses: { requestId: string; action: string; answers?: unknown }[];
    /** 记录 `/ws/threads` 客户端发来的帧。 */
    threadReceived: unknown[];
    /** 向所有 `/ws/threads` 客户端广播一帧。 */
    broadcastThread(frame: unknown): void;
    /** 向 handoff WS 客户端广播一帧。 */
    broadcastHandoff(path: '/ws/handoff/tool-approvals' | '/ws/handoff/user-questions', frame: unknown): void;
    /** 某条 WS 路径当前已连接的客户端数。 */
    clientCount(path: string): number;
    /** 关闭服务器与所有连接。 */
    close(): Promise<void>;
}

/** 构造默认初始状态。 */
export function defaultFakeAlmaState(): FakeAlmaState {
    return {
        workspaces: [{ id: 'ws-1', name: 'Demo', path: '/tmp/demo' }],
        threads: [
            {
                id: 't-1',
                title: '已有会话',
                model: 'p1:m1',
                workspaceId: 'ws-1',
                isGenerating: false,
                reasoningEffort: 'medium',
                metadata: {},
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:01:00.000Z',
                messages: [
                    {
                        id: 'row-1',
                        threadId: 't-1',
                        message: { id: 'm-1', role: 'user', parts: [{ type: 'text', text: '你好' }] },
                        metadata: {},
                        timestamp: '2026-01-01T00:00:30.000Z',
                        createdAt: '2026-01-01T00:00:30.000Z',
                        updatedAt: '2026-01-01T00:00:30.000Z',
                    },
                    {
                        id: 'row-2',
                        threadId: 't-1',
                        message: {
                            id: 'm-2',
                            role: 'assistant',
                            parts: [
                                { type: 'reasoning', text: '思考一下' },
                                { type: 'text', text: '你好，我是助手' },
                            ],
                        },
                        metadata: {},
                        timestamp: '2026-01-01T00:00:40.000Z',
                        createdAt: '2026-01-01T00:00:40.000Z',
                        updatedAt: '2026-01-01T00:00:40.000Z',
                    },
                ],
            },
        ],
        models: [
            {
                providerId: 'p1',
                providerName: 'Provider One',
                providerType: 'acp',
                id: 'm1',
                name: 'Model One',
                capabilities: { reasoning: true, reasoningLevels: ['low', 'medium', 'high'] },
            },
            { providerId: 'p2', providerName: 'Provider Two', providerType: 'custom', id: 'm2', name: 'Model Two', capabilities: { reasoning: false } },
        ],
        approvals: [],
        questions: [],
        todos: {},
        contextUsage: {
            't-1': { usagePercent: 12.5, totalTokens: 16000, contextWindow: 128000 },
        },
        uploads: [],
        compact: { success: true, compactedCount: 3, savedTokens: 1200 },
    };
}

/**
 * 读取请求体 JSON。
 *
 * @param request - 入站请求。
 * @returns 解析后的对象；空体或非法 JSON 返回空对象。
 */
async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString('utf8');
    if (text === '') return {};
    try {
        const parsed = JSON.parse(text) as unknown;
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

/**
 * 写 JSON 响应。
 *
 * @param response - 响应对象。
 * @param status - HTTP 状态。
 * @param body - JSON 体。
 */
function sendJson(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(body));
}

/**
 * 启动假 Alma 服务器。
 *
 * @param initial - 可选的初始状态覆盖。
 * @returns 假服务器句柄。
 */
export async function startFakeAlma(initial?: Partial<FakeAlmaState>): Promise<FakeAlma> {
    const state: FakeAlmaState = { ...defaultFakeAlmaState(), ...initial };
    const approvalResponses: FakeAlma['approvalResponses'] = [];
    const questionResponses: FakeAlma['questionResponses'] = [];
    const threadReceived: unknown[] = [];
    let nextThread = 1;
    const sockets = new Map<string, Set<WebSocket>>();
    const wss = new WebSocketServer({ noServer: true });

    /** 某条 WS 路径的客户端集合。 */
    const clientsOf = (path: string): Set<WebSocket> => {
        let set = sockets.get(path);
        if (set === undefined) {
            set = new Set();
            sockets.set(path, set);
        }
        return set;
    };

    /** 发送到某条路径的所有客户端。 */
    const broadcast = (path: string, frame: unknown): void => {
        const text = JSON.stringify(frame);
        for (const client of clientsOf(path)) {
            if (client.readyState === client.OPEN) client.send(text);
        }
    };

    const server: Server = createServer((request, response) => {
        void handle(request, response);
    });

    /**
     * 处理一次 HTTP 请求。
     *
     * @param request - 请求。
     * @param response - 响应。
     */
    async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        const path = url.pathname;
        const method = request.method ?? 'GET';
        if (method === 'POST' && path === '/api/attachments/image') {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
            const bytes = Buffer.concat(chunks);
            const mediaType =
                String(request.headers['content-type'] || '')
                    .split(';')[0]!
                    .trim() || 'image/png';
            const ext = mediaType === 'image/png' ? 'png' : mediaType === 'image/webp' ? 'webp' : mediaType === 'image/gif' ? 'gif' : 'jpg';
            const filename = `upload-${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.${ext}`;
            state.uploads.push({ filename, mediaType, bytes: bytes.length });
            sendJson(response, 200, {
                url: `${baseUrl}/api/gallery/cache/${filename}`,
                filename,
                mediaType,
                width: 640,
                height: 480,
            });
            return;
        }
        if (method === 'GET' && path === '/api/health') {
            sendJson(response, 200, { status: 'ok', name: 'Fake Alma', deviceId: 'fake-device', instanceId: 'fake-instance', version: '0.4.0' });
            return;
        }
        if (method === 'GET' && path === '/api/workspaces') {
            sendJson(
                response,
                200,
                state.workspaces.map(workspace => ({
                    ...workspace,
                    threadCount: state.threads.filter(thread => thread.workspaceId === workspace.id).length,
                    isDefault: false,
                }))
            );
            return;
        }
        if (method === 'GET' && path === '/api/threads') {
            const ids = url.searchParams.get('ids');
            const listOnly = url.searchParams.get('fields') === 'list';
            const selected = ids === null ? state.threads : state.threads.filter(thread => ids.split(',').includes(thread.id));
            sendJson(
                response,
                200,
                selected.map(thread => publicThread(thread, listOnly))
            );
            return;
        }
        const titleMatch = /^\/api\/threads\/([^/]+)\/regenerate-title$/.exec(path);
        if (method === 'POST' && titleMatch) {
            const thread = state.threads.find(item => item.id === titleMatch[1])!;
            thread.title = '自动生成的标题';
            sendJson(response, 200, { title: thread.title });
            return;
        }
        const threadMatch = /^\/api\/threads\/([^/]+)$/.exec(path);
        if (threadMatch !== null) {
            const id = decodeURIComponent(threadMatch[1]!);
            const thread = state.threads.find(item => item.id === id);
            if (method === 'GET') {
                if (thread === undefined) {
                    sendJson(response, 404, { error: 'Thread not found' });
                    return;
                }
                const before = url.searchParams.get('before');
                const end = before === null ? thread.messages.length : thread.messages.findIndex(row => row.id === before);
                if (end < 0) {
                    sendJson(response, 409, { code: 'window_anchor_gone' });
                    return;
                }
                const limit = Number(url.searchParams.get(before === null ? 'tail' : 'limit')) || end;
                const start = Math.max(0, end - limit);
                sendJson(response, 200, {
                    ...publicThread(thread),
                    messages: thread.messages.slice(start, end),
                    messagesOffset: start,
                    messagesTotal: thread.messages.length,
                });
                return;
            }
            if (method === 'PUT') {
                if (thread === undefined) {
                    sendJson(response, 404, { error: 'Thread not found' });
                    return;
                }
                const body = await readBody(request);
                if (typeof body.title === 'string') thread.title = body.title;
                if (typeof body.model === 'string') thread.model = body.model;
                if (typeof body.reasoningEffort === 'string') thread.reasoningEffort = body.reasoningEffort;
                if (body.metadata !== null && typeof body.metadata === 'object') {
                    thread.metadata = { ...thread.metadata, ...(body.metadata as Record<string, unknown>) };
                }
                thread.updatedAt = new Date().toISOString();
                sendJson(response, 200, publicThread(thread));
                return;
            }
        }
        if (method === 'POST' && path === '/api/threads') {
            const body = await readBody(request);
            const id = `t-new-${nextThread}`;
            nextThread += 1;
            const thread: FakeThread = {
                id,
                title: typeof body.title === 'string' && body.title !== '' ? body.title : '未命名',
                model: typeof body.model === 'string' && body.model !== '' ? body.model : null,
                workspaceId: typeof body.workspaceId === 'string' && body.workspaceId !== '' ? body.workspaceId : null,
                isGenerating: false,
                reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : null,
                metadata: body.agentContextMode === 'native' ? { agentContextMode: 'native' } : {},
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                messages: [],
            };
            state.threads.push(thread);
            sendJson(response, 201, publicThread(thread));
            return;
        }
        if (method === 'GET' && path === '/api/agent-catalog') {
            const preview = url.searchParams.get('defaults') === 'preview';
            const wantsDefaults = preview || url.searchParams.get('defaults') === '1';
            if (!preview && wantsDefaults && state.defaultsDelayMs) await new Promise(resolve => setTimeout(resolve, state.defaultsDelayMs));
            const agent = state.models.find(row => row.providerType === 'acp');
            sendJson(response, 200, {
                version: 1,
                ...(preview ? { defaultsFresh: !state.defaultsDelayMs } : {}),
                ...(wantsDefaults
                    ? {
                          defaults:
                              agent && !state.defaultsUnavailable
                                  ? {
                                        providerId: agent.providerId,
                                        model: state.defaultAgentModel ?? agent.id,
                                        permissionPreset: state.defaultPermission ?? 'workspace-write',
                                        options: state.permissionOptions ?? ['read-only', 'workspace-write'],
                                    }
                                  : null,
                      }
                    : {}),
                agents: state.models.filter(row => row.providerType === 'acp').map(row => ({ providerId: row.providerId, model: row.id, dsh: true })),
            });
            return;
        }
        const settingsMatch = /^\/api\/threads\/([^/]+)\/agent-settings$/u.exec(path);
        if (settingsMatch) {
            const row = state.threads.find(item => item.id === settingsMatch[1])!;
            const body = method === 'PUT' ? await readBody(request) : {};
            row.metadata.agentPermission = body.permissionPreset ?? row.metadata.agentPermission ?? state.defaultPermission ?? 'workspace-write';
            row.metadata.agentOptions = state.permissionOptions ?? ['read-only', 'workspace-write'];
            row.metadata.agentEfforts = ['low', 'high'];
            row.metadata.agentEffort = body.reasoningEffort ?? 'low';
            sendJson(response, 200, {
                id: row.id,
                model: row.model,
                agentContextMode: 'native',
                options: row.metadata.agentOptions,
                permissionPreset: row.metadata.agentPermission,
                efforts: row.metadata.agentEfforts,
                reasoningEffort: row.metadata.agentEffort,
            });
            return;
        }
        if (method === 'GET' && path === '/api/models') {
            sendJson(response, 200, { data: state.models });
            return;
        }
        const contextMatch = /^\/api\/threads\/([^/]+)\/context-usage$/.exec(path);
        if (method === 'GET' && contextMatch !== null) {
            const id = decodeURIComponent(contextMatch[1]!);
            const usage = state.contextUsage[id];
            if (usage === undefined) {
                sendJson(response, 200, { threadId: id, usagePercent: 0, totalTokens: 0, contextWindow: 128000 });
            } else {
                sendJson(response, 200, { threadId: id, ...usage });
            }
            return;
        }
        const compactMatch = /^\/api\/threads\/([^/]+)\/compact$/.exec(path);
        if (method === 'POST' && compactMatch !== null) {
            sendJson(response, 200, state.compact);
            return;
        }
        if (method === 'GET' && path === '/api/todos') {
            const threadId = url.searchParams.get('threadId') ?? '';
            sendJson(response, 200, { todos: state.todos[threadId] ?? [] });
            return;
        }
        if (method === 'GET' && path === '/api/handoff/tool-approvals') {
            sendJson(response, 200, state.approvals);
            return;
        }
        if (method === 'POST' && path === '/api/handoff/tool-approvals') {
            const body = await readBody(request);
            const requestId = typeof body.requestId === 'string' ? body.requestId : '';
            const responseBody = body.response as Record<string, unknown> | undefined;
            const action = typeof responseBody?.action === 'string' ? responseBody.action : '';
            const index = state.approvals.findIndex(item => item.requestId === requestId);
            if (index < 0) {
                sendJson(response, 409, { ok: false });
                return;
            }
            if (!['allow_once', 'allow_always', 'deny', 'deny_with_reason'].includes(action)) {
                sendJson(response, 400, { error: 'Invalid approval action' });
                return;
            }
            state.approvals.splice(index, 1);
            approvalResponses.push({ requestId, action });
            broadcast('/ws/handoff/tool-approvals', { type: 'resolved', decision: { requestId, action } });
            sendJson(response, 200, { ok: true });
            return;
        }
        if (method === 'GET' && path === '/api/handoff/user-questions') {
            sendJson(response, 200, state.questions);
            return;
        }
        if (method === 'POST' && path === '/api/handoff/user-questions') {
            const body = await readBody(request);
            const requestId = typeof body.requestId === 'string' ? body.requestId : '';
            const responseBody = body.response as Record<string, unknown> | undefined;
            const action = typeof responseBody?.action === 'string' ? responseBody.action : '';
            const index = state.questions.findIndex(item => item.requestId === requestId);
            if (index < 0) {
                sendJson(response, 409, { ok: false });
                return;
            }
            if (!['accept', 'decline', 'cancel'].includes(action)) {
                sendJson(response, 400, { error: 'Invalid question action' });
                return;
            }
            state.questions.splice(index, 1);
            questionResponses.push({ requestId, action, ...(responseBody?.answers === undefined ? {} : { answers: responseBody.answers }) });
            broadcast('/ws/handoff/user-questions', { type: 'resolved', decision: { requestId, action } });
            sendJson(response, 200, { ok: true });
            return;
        }
        sendJson(response, 404, { error: 'Not found' });
    }

    /**
     * 线程行的公开形状（去掉 messages，带列表的 `blank` 标记，如真 Alma
     * 的 `GET /api/threads`：没消息且未在生成即空白会话；`fields=list` 裁掉
     * metadata 里的 activePath / savedTails）。
     *
     * @param thread - 假线程。
     * @param listOnly - 是否按 `fields=list` 的列表投影返回。
     * @returns 线程行。
     */
    function publicThread(thread: FakeThread, listOnly = false): Record<string, unknown> {
        const { messages, ...row } = thread;
        let metadata = thread.metadata;
        if (listOnly) {
            const { activePath: _activePath, savedTails: _savedTails, ...rest } = metadata;
            metadata = rest;
        }
        return { ...row, metadata, blank: messages.length === 0 && !thread.isGenerating };
    }

    server.on('upgrade', (request, socket, head) => {
        const path = (request.url ?? '').split('?')[0] ?? '';
        if (path !== '/ws/threads' && path !== '/ws/handoff/tool-approvals' && path !== '/ws/handoff/user-questions') {
            socket.destroy();
            return;
        }
        wss.handleUpgrade(request, socket, head, client => {
            wss.emit('connection', client, request);
            clientsOf(path).add(client);
            client.on('close', () => {
                clientsOf(path).delete(client);
            });
            if (path === '/ws/threads') {
                client.on('message', data => {
                    try {
                        const frame = JSON.parse(data.toString());
                        threadReceived.push(frame);
                        const thread = state.threads.find(t => t.id === frame.data?.threadId);
                        if (thread && ['generate_response', 'steer_generation'].includes(frame.type)) {
                            const now = new Date().toISOString();
                            const id = 'echo-' + threadReceived.length;
                            const row: FakeMessageRow = {
                                threadId: thread.id,
                                id,
                                timestamp: now,
                                createdAt: now,
                                updatedAt: now,
                                metadata: frame.data.userMessageMetadata,
                                message: { ...frame.data.userMessage, id },
                            };
                            thread.messages.push(row);
                            client.send(JSON.stringify({ type: 'message_added', data: row }));
                        }
                        if (thread && frame.type === 'stop_generation') {
                            thread.isGenerating = false;
                            client.send(JSON.stringify({ type: 'generation_stopped', data: { threadId: thread.id } }));
                        }
                    } catch {
                        threadReceived.push(data.toString());
                    }
                });
                const ids = state.threads.filter(thread => thread.isGenerating).map(thread => thread.id);
                client.send(JSON.stringify({ type: 'generating_snapshot', data: { ids, compacting: [], subagents: [] }, timestamp: new Date().toISOString() }));
            }
        });
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    return {
        baseUrl,
        disconnectThreads() {
            for (const client of clientsOf('/ws/threads')) {
                client.terminate();
            }
        },
        port: address.port,
        state,
        approvalResponses,
        questionResponses,
        threadReceived,
        broadcastThread: frame => broadcast('/ws/threads', frame),
        broadcastHandoff: (path, frame) => broadcast(path, frame),
        clientCount: path => clientsOf(path).size,
        async close() {
            for (const set of sockets.values()) {
                for (const client of set) client.terminate();
            }
            wss.close();
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        },
    };
}

/** 测试用假 socket：记录发送的帧，不建立网络连接。 */
export class FakeAlmaSocket implements AlmaSocketLike {
    /** 当前是否视为已连接。 */
    connected = true;
    /** 发送过的帧。 */
    readonly sent: unknown[] = [];
    /** 是否已关闭。 */
    closed = false;

    /** 启动（无操作）。 */
    start(): void {}

    /** 关闭：断开并记录。 */
    close(): void {
        this.closed = true;
        this.connected = false;
    }

    /**
     * 记录一帧；未连接时返回 false。
     *
     * @param payload - 待发送对象。
     * @returns 已记录返回 true。
     */
    send(payload: unknown): boolean {
        if (!this.connected) return false;
        this.sent.push(payload);
        return true;
    }
}
