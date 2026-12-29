/**
 * 子代理服务装配与生产依赖绑定（隔离在独立模块，server.ts 只做薄路由委托）。
 */
import { acpSessionManager } from '../acp-session-manager';
import { databaseService } from '../database-sqlite';
import { getTask, listTasks } from '../tools/taskManager';
import { sendToSubagent, stopSubagent } from '../tools/subagentControl';
import { AcpSubagentSource } from './acpSource';
import { BuiltinTaskSubagentSource } from './builtinSource';
import { SubagentService, type ThreadContext } from './subagentService';
import { ZcodeSubagentSource, type ZcodeLiveCancel } from './zcodeSource';
import { ZcodeColdStore } from './zcodeColdStore';

export interface SubagentRuntimeHooks {
    liveSnapshots?: (threadId: string) => Array<{ taskId: string; parentToolCallId: string; parts: Array<Record<string, unknown>> }>;
    isGenerating?: (threadId: string) => boolean;
}

export interface DefaultSubagentServiceOptions {
    hooks?: SubagentRuntimeHooks;
    coldStore?: ZcodeColdStore;
}

/** 从线程 metadata.model 或 thread.model 解析 providerId（形如 `zcode-acp:<modelId>`）。 */
function providerIdOf(thread: { model?: string | null; metadata?: unknown }): string {
    const meta = (thread.metadata && typeof thread.metadata === 'object' ? (thread.metadata as Record<string, unknown>) : {}) as Record<string, unknown>;
    const binding = meta.agentBinding as { providerId?: unknown } | undefined;
    if (binding && typeof binding.providerId === 'string' && binding.providerId) return binding.providerId;
    const model = typeof thread.model === 'string' ? thread.model : '';
    const idx = model.indexOf(':');
    return idx > 0 ? model.slice(0, idx) : '';
}

function activePathMessages(messages: unknown): ThreadContext['messages'] {
    const all = Array.isArray(messages) ? messages : [];
    return all.filter(r => {
        if (!r || typeof r !== 'object') return false;
        const row = r as { parentToolCallId?: unknown; metadata?: Record<string, unknown> };
        if (row.parentToolCallId) return false;
        if (typeof row.metadata?.subagentTaskId === 'string' && row.metadata.subagentTaskId !== '') return false;
        return true;
    }) as ThreadContext['messages'];
}

/** 对持有子代理的运行中 bridge 发送取消扩展方法（优先 Node 内存连接，再请求 Go acphost 连接）。 */
async function cancelLiveZcodeSubagent(threadId: string, taskId: string): Promise<{ supported: boolean; cancelled: boolean; reason?: string } | null> {
    // 1) Node 进程内直接持有该线程的 ACP 连接
    for (const info of acpSessionManager.getSessionInfo()) {
        if (info.threadId !== threadId) continue;
        const session = acpSessionManager.getSession(info.threadId, info.providerId);
        if (!session) continue;
        const model = session.provider?.languageModel?.() as unknown as
            | { connection?: { extMethod?: (m: string, p: unknown) => Promise<unknown> }; sessionId?: string }
            | undefined;
        const connection = model?.connection;
        if (connection && typeof connection.extMethod === 'function') {
            const sid = typeof model?.sessionId === 'string' ? model.sessionId : undefined;
            try {
                const res = (await connection.extMethod('_alma/zcode/cancelSubagent', {
                    ...(sid ? { sessionId: sid } : {}),
                    taskId,
                })) as Record<string, unknown> | null;
                if (res && typeof res.supported === 'boolean') {
                    return { supported: res.supported, cancelled: res.cancelled === true, ...(typeof res.reason === 'string' ? { reason: res.reason } : {}) };
                }
            } catch {
                /* 继续尝试 Go 侧 */
            }
        }
    }

    // 2) Go acphost 持有的 ACP 会话（本机 ZCode 会话主要由 Go 驱动）
    const goPost = acpSessionManager.goSessions();
    if (goPost) {
        try {
            const res = (await goPost({ op: 'ext', threadId, method: '_alma/zcode/cancelSubagent', params: { taskId } })) as {
                found?: boolean;
                result?: Record<string, unknown>;
            } | null;
            if (res && res.found !== false && res.result && typeof res.result.supported === 'boolean') {
                const r = res.result;
                return {
                    supported: r.supported as boolean,
                    cancelled: r.cancelled === true,
                    ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
                };
            }
        } catch {
            return { supported: false, cancelled: false };
        }
    }
    return { supported: false, cancelled: false };
}

export function createDefaultSubagentService(options?: DefaultSubagentServiceOptions): SubagentService {
    const coldStore = options?.coldStore ?? new ZcodeColdStore();
    const resolveZcodeSessionId = (thread: Record<string, unknown>): string => {
        const meta = thread.metadata && typeof thread.metadata === 'object' ? (thread.metadata as Record<string, unknown>) : {};
        const binding = meta.agentBinding as { sessionId?: unknown } | undefined;
        return binding && typeof binding.sessionId === 'string' ? binding.sessionId : '';
    };
    const liveCancel: ZcodeLiveCancel = (threadId, taskId) => cancelLiveZcodeSubagent(threadId, taskId);

    const zcodeSource = new ZcodeSubagentSource({ store: coldStore, resolveZcodeSessionId, liveCancel });
    const acpSource = new AcpSubagentSource();
    const builtinSource = new BuiltinTaskSubagentSource({
        listSubagentRows: threadId => databaseService.getSubagentMessagesByThreadId(threadId) as never,
        liveSnapshots: threadId => options?.hooks?.liveSnapshots?.(threadId) ?? [],
        getTask,
        listTasks,
        sendToSubagent,
        stopSubagent,
    });

    return new SubagentService({
        adapters: [zcodeSource, acpSource, builtinSource],
        loadThread: threadId => {
            const raw = databaseService.getThreadById(threadId) as Record<string, unknown> | undefined;
            if (!raw) return null;
            const thread = raw as { model?: string | null; metadata?: Record<string, unknown>; isGenerating?: boolean };
            const detail = databaseService.getThreadWithMessages(threadId) as { messages?: unknown[] } | undefined | null;
            const isGenerating = options?.hooks?.isGenerating ? options.hooks.isGenerating(threadId) : thread.isGenerating === true;
            return {
                threadId,
                providerId: providerIdOf(thread),
                model: thread.model || '',
                isGenerating,
                thread,
                messages: activePathMessages(detail?.messages),
            };
        },
    });
}
