/**
 * ZCode ACP 桥的子代理扩展方法实现（`_alma/zcode/subagents` / `_alma/zcode/subagentTranscript` / `_alma/zcode/cancelSubagent`）。
 *
 * 与 `ZcodeAcpServer` 解耦：通过依赖注入拿到 app-server 请求函数、ACP→底层 ZCode 会话 id 解析与只读文件访问，
 * 便于在无子进程的情况下做单元测试。所有读取只走 ZCode app-server 官方只读 RPC（或只读 metadata.json 兜底），
 * 绝不调用 `session/create` / `session/new`（避免制造空白会话或改写会话状态）。
 */
import { readFile as fsReadFile, readdir as fsReaddir, stat as fsStat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ZcodeProtocolError, obj, str } from '../integrations/zcode/protocol.ts';
import {
    catalogOutcome,
    findAgentCallLinks,
    foldSubagentMessages,
    metadataOutcome,
    parseRunMetadata,
    parseSubagentCatalogPage,
    toWireSubagentDetail,
    toWireSubagentNode,
    type SubagentCatalogOutcome,
    type ZcodeCatalogEntry,
    type ZcodeSubagentRunMetadata,
} from './subagents.ts';

/** 单次清单返回的最大节点数。 */
export const MAX_SUBAGENT_NODES = 200;
const MAX_RESULT_SUMMARY = 2000;

export interface SubagentFsPort {
    readFile(path: string): Promise<string>;
    readdir(path: string): Promise<string[]>;
    isDirectory(path: string): Promise<boolean>;
}

const defaultFs: SubagentFsPort = {
    readFile: p => fsReadFile(p, 'utf8'),
    readdir: p => fsReaddir(p),
    isDirectory: async p => {
        try {
            return (await fsStat(p)).isDirectory();
        } catch {
            return false;
        }
    },
};

export interface AppServerRequester {
    request(method: string, params?: unknown): Promise<unknown>;
}

export interface SubagentBridgeDeps {
    appServer(cwd?: string): Promise<AppServerRequester>;
    /** ACP sessionId → 底层 ZCode sessionId（bridge 的 session/load 兜底后两者可能不同）。 */
    resolveZcodeSessionId(sessionId: string): string;
    /** ACP sessionId 对应的 cwd（用于 app-server 定位家目录）。 */
    cwdForSession?(sessionId: string): string | undefined;
    /** ACP 会话在本桥进程内已创建/加载（即使 ZCode 尚未落盘也算“存在”）。 */
    isKnownSession?(sessionId: string): boolean;
    /** ZCode 子代理产物根目录（默认 `~/.zcode/cli/agents`）。 */
    agentsRootDir?: string;
    fs?: SubagentFsPort;
    now?: () => number;
}

function errorCodeOf(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code;
    return code === undefined || code === null ? '' : String(code);
}

function isMethodMissing(error: unknown): boolean {
    return errorCodeOf(error) === '-32601' || /method not found/iu.test(str((error as { message?: unknown })?.message));
}

function isSessionUnavailable(error: unknown): boolean {
    const code = errorCodeOf(error);
    const msg = str((error as { message?: unknown })?.message);
    return code === '-32004' || /session is not active|session not found|session is not available/iu.test(msg);
}

/** 把 ZCode 的 agentType（如 Explore）映射到协议 AgentType 词表。 */
function mapAgentType(raw: string): string {
    const lower = raw.toLowerCase();
    if (/explor|scout|search/.test(lower)) return 'explore';
    if (/review|audit|inspect/.test(lower)) return 'reviewer';
    if (/executor|general|implement|coder|build|fix|test|developer/.test(lower)) return 'executor';
    return 'generic';
}

export class ZcodeSubagentBridge {
    readonly #deps: SubagentBridgeDeps;
    readonly #fs: SubagentFsPort;
    readonly #root: string;
    readonly #now: () => number;

    constructor(deps: SubagentBridgeDeps) {
        this.#deps = deps;
        this.#fs = deps.fs ?? defaultFs;
        this.#root = deps.agentsRootDir ?? join(homedir(), '.zcode', 'cli', 'agents');
        this.#now = deps.now ?? Date.now;
    }

    /** 分发扩展方法；不是子代理扩展方法时返回 undefined（让外层继续 default 分支）。 */
    async handle(method: string, params: Record<string, unknown>): Promise<unknown> {
        switch (method) {
            case '_alma/zcode/subagents':
                return await this.listSubagents(params);
            case '_alma/zcode/subagentTranscript':
                return await this.subagentTranscript(params);
            case '_alma/zcode/cancelSubagent':
                return await this.cancelSubagent(params);
            default:
                return undefined;
        }
    }

    #cwd(sessionId: string): string | undefined {
        return this.#deps.cwdForSession?.(sessionId);
    }

    /** 读取某父会话的 metadata.json 目录（只读）。 */
    async #readMetadataDir(zcodeId: string): Promise<{ readable: boolean; items: ZcodeSubagentRunMetadata[] }> {
        const dir = join(this.#root, zcodeId);
        if (!(await this.#fs.isDirectory(dir))) {
            // 目录不存在：只有 agents 根目录可读时才确认是“没有子代理”，否则是环境未知。
            const rootReadable = await this.#fs.isDirectory(this.#root);
            return { readable: rootReadable, items: [] };
        }
        try {
            const entries = await this.#fs.readdir(dir);
            const results = await Promise.all(
                entries
                    .filter(name => name.startsWith('agent_'))
                    .slice(0, 400)
                    .map(async name => {
                        try {
                            return parseRunMetadata(await this.#fs.readFile(join(dir, name, 'metadata.json')));
                        } catch {
                            return null;
                        }
                    })
            );
            return { readable: true, items: results.filter((m): m is ZcodeSubagentRunMetadata => m !== null) };
        } catch {
            return { readable: false, items: [] };
        }
    }

    /** 读 metadata.json（按 agentId 精确路径，失败时退回目录匹配）。 */
    async #readMetadataFor(zcodeId: string, agentId: string, items?: ZcodeSubagentRunMetadata[]): Promise<ZcodeSubagentRunMetadata | null> {
        if (items) {
            const hit = items.find(m => m.agentId === agentId);
            if (hit) return hit;
        }
        try {
            return parseRunMetadata(await this.#fs.readFile(join(this.#root, zcodeId, agentId, 'metadata.json')));
        } catch {
            return null;
        }
    }

    /** 启动/复用 app-server 进程（只读查询不 create、不 subscribe）。 */
    async #ensureReadableParent(_zcodeId: string, cwd: string | undefined): Promise<AppServerRequester> {
        return this.#deps.appServer(cwd);
    }

    /** 拉取完整 `session/subagents`（分页合并 ended），必要时 resume 父会话一次。 */
    async #fetchCatalog(
        server: AppServerRequester,
        zcodeId: string,
        maxNodes = MAX_SUBAGENT_NODES
    ): Promise<{ ok: true; entries: ZcodeCatalogEntry[]; childSessionIds: string[]; revision: number } | { ok: false; error: unknown }> {
        let resumed = false;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const entries: ZcodeCatalogEntry[] = [];
                const childIds = new Set<string>();
                let cursor: string | undefined;
                let revision = 0;
                do {
                    const pageParams: Record<string, unknown> = { sessionId: zcodeId, endedLimit: 100 };
                    if (cursor !== undefined) pageParams.endedCursor = cursor;
                    const raw = await server.request('session/subagents', pageParams);
                    const page = parseSubagentCatalogPage(raw);
                    revision = page.revision;
                    for (const id of page.childSessionIds) childIds.add(id);
                    for (const entry of page.entries) {
                        if (entries.length >= maxNodes) break;
                        // running 与 ended 按 childSessionId 去重（ended 优先取较新状态）。
                        const existing = entries.findIndex(e => e.childSessionId === entry.childSessionId);
                        if (existing >= 0) entries[existing] = entry;
                        else entries.push(entry);
                    }
                    cursor = entries.length >= maxNodes ? undefined : page.endedNextCursor;
                } while (cursor !== undefined);
                return { ok: true, entries, childSessionIds: [...childIds], revision };
            } catch (error) {
                if (attempt === 0 && !resumed && isSessionUnavailable(error)) {
                    resumed = true;
                    try {
                        await server.request('session/resume', { sessionId: zcodeId });
                        continue;
                    } catch (resumeError) {
                        return { ok: false, error: resumeError };
                    }
                }
                return { ok: false, error };
            }
        }
        return { ok: false, error: new Error('session/subagents failed') };
    }

    /** 从父会话持久消息里取 Agent 工具调用链接（冷读，不 resume）。失败返回空数组。 */
    async #parentLinks(server: AppServerRequester, zcodeId: string): Promise<{ links: ReturnType<typeof findAgentCallLinks>; found: boolean }> {
        try {
            const result = obj(await server.request('session/messages', { sessionId: zcodeId, direction: 'newest', limit: 400 }));
            const messages = Array.isArray(result.messages) ? result.messages : [];
            // session/messages newest 返回的切片顺序按 ZCode 实现为从后往前取 limit 后的原顺序，这里排序保证稳定。
            const links = findAgentCallLinks(messages);
            return { links, found: true };
        } catch {
            return { links: [], found: false };
        }
    }

    async listSubagents(params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const sessionId = str(params.sessionId);
        if (sessionId === '') throw new Error('sessionId is required');
        const zcodeId = this.#deps.resolveZcodeSessionId(sessionId);
        const cwd = this.#cwd(sessionId);
        const maxNodes =
            typeof params.limit === 'number' && Number.isFinite(params.limit)
                ? Math.min(MAX_SUBAGENT_NODES, Math.max(1, Math.trunc(params.limit)))
                : MAX_SUBAGENT_NODES;
        await this.#ensureReadableParent(zcodeId, cwd);
        const server = await this.#deps.appServer(cwd);
        const catalog = await this.#fetchCatalog(server, zcodeId, maxNodes);
        const { links } = await this.#parentLinks(server, zcodeId);
        const metaDir = await this.#readMetadataDir(zcodeId);

        const linkByTool = new Map(links.map(l => [l.toolCallId, l]));
        const linkByChild = new Map(links.filter(l => l.childSessionId).map(l => [l.childSessionId!, l]));

        interface RawItem {
            childSessionId: string;
            agentId?: string;
            toolCallId?: string;
            subagentType: string;
            label: string;
            outcome: SubagentCatalogOutcome;
            running: boolean;
            summary?: string;
            startedAt: number;
            endedAt?: number;
            tokens?: number;
            prompt?: string;
        }

        const items: RawItem[] = [];
        if (catalog.ok) {
            for (const e of catalog.entries) {
                const link = (e.toolCallId && linkByTool.get(e.toolCallId)) || linkByChild.get(e.childSessionId);
                const meta =
                    metaDir.items.find(
                        m =>
                            (e.agentId !== undefined && m.agentId === e.agentId) ||
                            (m.childSessionId !== undefined && m.childSessionId === e.childSessionId) ||
                            (e.toolCallId !== undefined && m.parentToolUseId === e.toolCallId)
                    ) ??
                    (e.agentId
                        ? await this.#readMetadataFor(zcodeId, e.agentId, metaDir.items)
                        : link?.agentId
                          ? await this.#readMetadataFor(zcodeId, link.agentId, metaDir.items)
                          : null);
                const childSessionId = e.childSessionId || meta?.childSessionId || '';
                const outcome: SubagentCatalogOutcome = e.running ? 'running' : catalogOutcome(e.status);
                const toolCallId = e.toolCallId || link?.toolCallId || meta?.parentToolUseId;
                const startedAt = e.startedAt ?? meta?.createdAt ?? meta?.updatedAt ?? this.#now();
                const prompt = meta?.prompt ?? link?.prompt;
                items.push({
                    childSessionId,
                    ...(e.agentId || link?.agentId || meta?.agentId ? { agentId: e.agentId || link?.agentId || meta?.agentId } : {}),
                    ...(toolCallId ? { toolCallId } : {}),
                    subagentType: e.subagentType || meta?.profileId || link?.subagentType || 'subagent',
                    label: e.title || meta?.description || link?.description || 'Subagent',
                    outcome,
                    running: e.running,
                    ...(e.summary ? { summary: e.summary } : {}),
                    startedAt,
                    ...(e.endedAt !== undefined || meta?.completedAt !== undefined ? { endedAt: e.endedAt ?? meta?.completedAt } : {}),
                    ...(meta?.totalTokens !== undefined ? { tokens: meta.totalTokens } : {}),
                    ...(prompt ? { prompt } : {}),
                });
            }
        } else {
            // 冷路径兜底：只扫 metadata.json。父会话不存在时 counted=false；父会话存在但无目录时由 parentLinks.found 区分。
            if (!metaDir.readable || (metaDir.items.length === 0 && !links.length && !catalog.ok)) {
                const parentKnown = metaDir.items.length > 0 || (await this.#parentSessionExists(server, zcodeId));
                if (!parentKnown) {
                    return { counted: false, root_session_id: sessionId, nodes: [], truncated: false, read_at: this.#now() };
                }
            }
            for (const meta of metaDir.items.slice(0, maxNodes)) {
                const link =
                    (meta.parentToolUseId && linkByTool.get(meta.parentToolUseId)) ||
                    (meta.childSessionId && linkByChild.get(meta.childSessionId)) ||
                    undefined;
                const outcome = metadataOutcome(meta, false);
                items.push({
                    childSessionId: meta.childSessionId || `sess_subagent_${meta.agentId}`,
                    agentId: meta.agentId,
                    ...(meta.parentToolUseId || link?.toolCallId ? { toolCallId: meta.parentToolUseId || link?.toolCallId } : {}),
                    subagentType: meta.profileId || link?.subagentType || 'subagent',
                    label: meta.description || link?.description || 'Subagent',
                    outcome,
                    running: outcome === 'running',
                    ...(meta.status === 'failed' && meta.error ? { summary: meta.error } : {}),
                    startedAt: meta.createdAt ?? meta.updatedAt ?? this.#now(),
                    ...(meta.completedAt !== undefined ? { endedAt: meta.completedAt } : {}),
                    ...(meta.totalTokens !== undefined ? { tokens: meta.totalTokens } : {}),
                    ...(meta.prompt ? { prompt: meta.prompt } : {}),
                });
            }
        }

        // 有些历史/冷恢复子代理只在 metadata.json 里有记录（父会话磁盘行被压缩清理等情况）：
        // 只作为补充不覆盖 RPC 已返回的 running/ended 实时状态。
        const knownChildren = new Set(items.map(i => i.childSessionId));
        for (const meta of metaDir.items) {
            if (items.length >= maxNodes) break;
            const cs = meta.childSessionId || `sess_subagent_${meta.agentId}`;
            if (knownChildren.has(cs)) continue;
            knownChildren.add(cs);
            const outcome = metadataOutcome(meta, false);
            items.push({
                childSessionId: cs,
                agentId: meta.agentId,
                ...(meta.parentToolUseId ? { toolCallId: meta.parentToolUseId } : {}),
                subagentType: meta.profileId || 'subagent',
                label: meta.description || 'Subagent',
                outcome,
                running: outcome === 'running',
                ...(meta.prompt ? { prompt: meta.prompt } : {}),
                startedAt: meta.createdAt ?? this.#now(),
                ...(meta.completedAt !== undefined ? { endedAt: meta.completedAt } : {}),
                ...(meta.totalTokens !== undefined ? { tokens: meta.totalTokens } : {}),
            });
        }

        // 若 RPC 读不出来且没有任何元数据，只有在本桥已知会话或 ZCode 库中确认父会话存在时才报 counted:true。
        if (!catalog.ok && items.length === 0 && this.#deps.isKnownSession?.(sessionId) !== true && !(await this.#parentSessionExists(server, zcodeId))) {
            return { counted: false, root_session_id: sessionId, nodes: [], truncated: false, read_at: this.#now() };
        }

        // ZCode session/subagents 返回的都是直接子级，统一 depth=1。
        const nodes = items.map(item =>
            toWireSubagentNode({
                id: item.childSessionId,
                ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
                childSessionId: item.childSessionId,
                ...(item.agentId ? { agentId: item.agentId } : {}),
                parentSessionId: sessionId,
                label: item.label,
                agentType: mapAgentType(item.subagentType),
                profileName: item.subagentType,
                ...(item.prompt ? { prompt: item.prompt } : {}),
                ...(item.summary ? { summary: item.summary } : {}),
                outcome: item.outcome,
                running: item.running,
                canPrompt: false,
                // session/cancelBackgroundTask 的 taskId 是 agentId；没有 agentId 不能贸然取消。
                canInterrupt: item.running && Boolean(item.agentId),
                createdAt: item.startedAt,
                ...(item.startedAt ? { activeSince: item.startedAt } : {}),
                ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
                ...(item.tokens !== undefined ? { tokens: item.tokens } : {}),
                depth: 1,
            })
        );

        return {
            counted: true,
            root_session_id: sessionId,
            nodes,
            truncated: items.length >= maxNodes,
            revision: catalog.ok ? catalog.revision : 0,
            read_at: this.#now(),
        };
    }

    async #parentSessionExists(server: AppServerRequester, zcodeId: string): Promise<boolean> {
        try {
            await server.request('session/messages', { sessionId: zcodeId, direction: 'newest', limit: 1 });
            return true;
        } catch {
            return false;
        }
    }

    async subagentTranscript(params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const sessionId = str(params.sessionId);
        const childSessionId = str(params.childSessionId);
        if (sessionId === '' || childSessionId === '') throw new Error('sessionId and childSessionId are required');
        const zcodeId = this.#deps.resolveZcodeSessionId(sessionId);
        const cwd = this.#cwd(sessionId);
        const limit = typeof params.limit === 'number' && Number.isFinite(params.limit) ? Math.min(500, Math.max(1, Math.trunc(params.limit))) : 300;
        const server = await this.#deps.appServer(cwd);

        // 归属核对：读取该 childSessionId 对应的 session 记录（通过 session/read 或 metadata），确认 parent 匹配。
        const metaDir = await this.#readMetadataDir(zcodeId);
        const metaByChild = metaDir.items.find(m => (m.childSessionId || `sess_subagent_${m.agentId}`) === childSessionId);
        if (metaByChild && metaByChild.parentSessionId && metaByChild.parentSessionId !== zcodeId) {
            throw new ZcodeProtocolError('SUBAGENT_NOT_FOUND', 'Subagent does not belong to this session');
        }
        if (!metaByChild) {
            // metadata 目录还没建/没读到时，尝试通过 session/messages 或父会话 catalog 核对；
            // 冷会话可能还没建 childSessionId 映射，允许继续读，但先确认父会话存在。
            const catalog = await this.#fetchCatalog(server, zcodeId);
            const belongs = catalog.ok && catalog.childSessionIds.includes(childSessionId);
            if (!belongs) {
                // 父会话读不出来时不能证明归属，拒绝；父会话读出来但子会话不在列表且 metadata 也没有，也拒绝。
                throw new ZcodeProtocolError('SUBAGENT_NOT_FOUND', 'Subagent does not belong to this session');
            }
        }

        const result = obj(await server.request('session/messages', { sessionId: childSessionId, direction: 'newest', limit }));
        const messages = Array.isArray(result.messages) ? result.messages : [];
        const folded = foldSubagentMessages(messages, { maxSteps: limit, maxOutputChars: 4000 });
        const agentId = metaByChild?.agentId || (childSessionId.startsWith('sess_subagent_') ? childSessionId.slice('sess_subagent_'.length) : undefined);
        const meta = metaByChild ?? (agentId ? await this.#readMetadataFor(zcodeId, agentId) : null);
        const metaState: SubagentCatalogOutcome = meta
            ? metadataOutcome(meta, meta.status !== 'running')
            : folded.result !== '' || folded.error !== ''
              ? 'success'
              : 'running';
        // 有真实结果或明确错误，且元数据没有明确 failed 时，以真实输出为准（metadata 写入可能略滞后于最后一条消息）。
        const outcome: SubagentCatalogOutcome =
            metaState !== 'running' ? metaState : folded.result !== '' ? 'success' : folded.error !== '' ? 'failed' : 'running';
        const running = outcome === 'running';
        const toolCallId = meta?.parentToolUseId;
        const startedAt = meta?.createdAt ?? (messages.length > 0 ? Number(obj(obj(obj(messages[0]).info).time).created ?? 0) || this.#now() : this.#now());

        const node = toWireSubagentNode({
            id: childSessionId,
            ...(toolCallId ? { toolCallId } : {}),
            childSessionId,
            ...(agentId ? { agentId } : {}),
            parentSessionId: sessionId,
            label: meta?.description || 'Subagent',
            agentType: mapAgentType(meta?.profileId || 'subagent'),
            profileName: meta?.profileId || 'subagent',
            ...(meta?.prompt ? { prompt: meta.prompt } : {}),
            ...(folded.result ? { summary: folded.result.slice(0, MAX_RESULT_SUMMARY) } : {}),
            outcome,
            running,
            canPrompt: false,
            canInterrupt: running && Boolean(agentId),
            createdAt: startedAt,
            ...(meta?.completedAt !== undefined ? { endedAt: meta.completedAt } : {}),
            ...(meta?.totalTokens !== undefined ? { tokens: meta.totalTokens } : {}),
        });

        const errorText = folded.error !== '' ? folded.error : meta?.error || '';
        return toWireSubagentDetail({
            node,
            ...(meta?.prompt ? { prompt: meta.prompt } : {}),
            result: folded.result,
            ...(errorText && outcome === 'failed' ? { error: errorText } : {}),
            steps: folded.steps,
            truncated: folded.truncated,
            revision: meta?.updatedAt ?? this.#now(),
            readAt: this.#now(),
        });
    }

    async cancelSubagent(params: Record<string, unknown>): Promise<Record<string, unknown>> {
        const sessionId = str(params.sessionId);
        const taskId = str(params.taskId);
        if (sessionId === '' || taskId === '') throw new Error('sessionId and taskId are required');
        const zcodeId = this.#deps.resolveZcodeSessionId(sessionId);
        const cwd = this.#cwd(sessionId);
        const server = await this.#deps.appServer(cwd);
        try {
            const result = obj(await server.request('session/cancelBackgroundTask', { sessionId: zcodeId, taskId }));
            return {
                supported: true,
                cancelled: result.cancelled === true,
                ...(str(result.reason) !== '' ? { reason: str(result.reason) } : {}),
                ...(str(result.status) !== '' ? { status: str(result.status) } : {}),
            };
        } catch (error) {
            if (isMethodMissing(error)) return { supported: false };
            throw error;
        }
    }
}
