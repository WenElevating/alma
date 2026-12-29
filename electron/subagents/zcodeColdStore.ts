/**
 * ZCode 子代理本地持久数据的只读冷路径读取器。
 *
 * 当父会话当前没有活跃 ACP 连接（Alma 重启后 / 会话被闲置回收）时，不拉起任何 ACP 进程、
 * 不调用 `session/create` 或 `session/new`，直接从本机 ZCode 的落盘文件读取：
 *   - `~/.zcode/cli/agents/<parentSessionId>/<agentId>/metadata.json`（任务描述、prompt、状态、耗时、token）
 *   - `~/.zcode/cli/agents/<parentSessionId>/<agentId>/output.txt`（最终报告纯文本）
 *   - `~/.zcode/cli/db/db.sqlite`（`session` / `message` / `part` 表，以只读模式打开）——子代理完整消息与工具步骤
 *
 * 绝不写 ZCode 的库或文件；所有 SQL 均为参数化 SELECT。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import {
    foldSubagentMessages,
    metadataOutcome,
    parseRunMetadata,
    type SubagentCatalogOutcome,
    type SubagentStepView,
    type ZcodeSubagentRunMetadata,
} from '../../mobile-gateway/src/zcode-acp/subagents.ts';

export interface ZcodeColdMessage {
    info: Record<string, unknown>;
    parts: Array<Record<string, unknown>>;
}

/** 窄化的只读 SQLite 句柄（默认 better-sqlite3，测试可注入 fake）。 */
export interface ZcodeSqliteReader {
    all(sql: string, ...params: unknown[]): unknown[];
    close(): void;
}

export interface ZcodeColdStoreOptions {
    /** ZCode CLI 根目录（默认 `~/.zcode/cli`）。 */
    cliDir?: string;
    /** 打开只读 SQLite 的工厂；返回 null 表示库不存在或打不开。 */
    openDb?: (dbPath: string) => ZcodeSqliteReader | null | Promise<ZcodeSqliteReader | null>;
    readText?: (path: string) => string | null;
    listDir?: (path: string) => string[] | null;
}

let _BetterSqliteCtor: unknown = null;
function getBetterSqlite3(): new (path: string, opts?: unknown) => SqliteStmtDb {
    if (!_BetterSqliteCtor) {
        _BetterSqliteCtor = createRequire(import.meta.url)('better-sqlite3');
    }
    return _BetterSqliteCtor as new (path: string, opts?: unknown) => SqliteStmtDb;
}

interface SqliteStmtDb {
    prepare(sql: string): { all(...args: unknown[]): unknown[] };
    close(): void;
}

async function defaultOpenDb(dbPath: string): Promise<ZcodeSqliteReader | null> {
    if (!existsSync(dbPath)) return null;
    try {
        const { default: Database } = await import('better-sqlite3');
        const db = new Database(dbPath, { readonly: true, fileMustExist: true }) as unknown as SqliteStmtDb;
        return {
            all: (sql, ...params) => db.prepare(sql).all(...params),
            close: () => {
                try {
                    db.close();
                } catch {
                    /* already closed */
                }
            },
        };
    } catch {
        return null;
    }
}

function defaultReadText(path: string): string | null {
    try {
        return readFileSync(path, 'utf8');
    } catch {
        return null;
    }
}

function defaultListDir(path: string): string[] | null {
    try {
        if (!existsSync(path)) return null;
        return readdirSync(path);
    } catch {
        return null;
    }
}

interface CachedLinks {
    at: number;
    links: Array<{ toolCallId: string; agentId: string }>;
}

/** 从 ZCode sqlite 的 part 表同步只读查询父会话中所有 Agent/Task 工具调用对应的 agentId。 */

export class ZcodeColdStore {
    readonly #cliDir: string;
    readonly #openDb: (dbPath: string) => Promise<ZcodeSqliteReader | null>;
    readonly #readText: (path: string) => string | null;
    readonly #listDir: (path: string) => string[] | null;
    readonly #linkCache = new Map<string, CachedLinks>();

    constructor(options: ZcodeColdStoreOptions = {}) {
        this.#cliDir = options.cliDir ?? join(homedir(), '.zcode', 'cli');
        this.#openDb = options.openDb ? async path => options.openDb!(path) : defaultOpenDb;
        this.#readText = options.readText ?? defaultReadText;
        this.#listDir = options.listDir ?? defaultListDir;
    }

    /** 读取父会话目录下所有子代理 metadata.json（损坏的单个文件跳过）。 */
    listRunMetadata(parentSessionId: string): ZcodeSubagentRunMetadata[] {
        if (!/^[\w-]+$/u.test(parentSessionId)) return [];
        const dir = join(this.#cliDir, 'agents', parentSessionId);
        const entries = this.#listDir(dir);
        if (!entries) return [];
        const out: ZcodeSubagentRunMetadata[] = [];
        for (const name of entries) {
            if (!name.startsWith('agent_')) continue;
            const text = this.#readText(join(dir, name, 'metadata.json'));
            if (text === null) continue;
            const meta = parseRunMetadata(text);
            if (meta) out.push(meta);
        }
        out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
        return out;
    }

    findRunMetadataByToolCall(parentSessionId: string, toolCallId: string): ZcodeSubagentRunMetadata | null {
        const hits = this.listRunMetadata(parentSessionId).filter(m => m.parentToolUseId === toolCallId);
        return hits[0] ?? null;
    }

    findRunMetadataByAgent(parentSessionId: string, agentId: string): ZcodeSubagentRunMetadata | null {
        return this.listRunMetadata(parentSessionId).find(m => m.agentId === agentId) ?? null;
    }

    /** 读取子代理最终报告文本（`output.txt`，仅完成/失败/停止后存在）。 */
    readOutputText(meta: ZcodeSubagentRunMetadata): string | null {
        const dir = join(this.#cliDir, 'agents', meta.parentSessionId ?? '', meta.agentId);
        const text = this.#readText(join(dir, 'output.txt'));
        return text !== null && text.trim() !== '' ? text.trim() : null;
    }

    /** 从 ZCode sqlite 只读读取某个会话的消息（`{info, parts}` 形状）。库打不开返回 null。 */
    async readSessionMessages(sessionId: string, limit = 400): Promise<ZcodeColdMessage[] | null> {
        const db = await this.#openDb(join(this.#cliDir, 'db', 'db.sqlite'));
        if (!db) return null;
        try {
            const safeLimit = Math.max(1, Math.min(1000, Math.trunc(limit)));
            const rows = db.all(
                'SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created DESC, rowid DESC LIMIT ?',
                sessionId,
                safeLimit
            ) as Array<{ id?: unknown; data?: unknown }>;
            if (rows.length === 0) {
                // 区分“会话存在但还没有消息”与“会话不存在”：查 session 表。
                const sessions = db.all('SELECT id FROM session WHERE id = ? LIMIT 1', sessionId) as unknown[];
                if (sessions.length === 0) return null;
            }
            const ordered = [...rows].reverse();
            const result: ZcodeColdMessage[] = [];
            for (const row of ordered) {
                const id = typeof row.id === 'string' ? row.id : '';
                let info: Record<string, unknown>;
                try {
                    info = JSON.parse(String(row.data ?? '{}')) as Record<string, unknown>;
                } catch {
                    continue;
                }
                const partRows = db.all('SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC, rowid ASC', id) as Array<{ data?: unknown }>;
                const parts: Array<Record<string, unknown>> = [];
                for (const pr of partRows) {
                    try {
                        parts.push(JSON.parse(String(pr.data ?? '{}')) as Record<string, unknown>);
                    } catch {
                        /* 跳过损坏行 */
                    }
                }
                result.push({ info: { ...info, ...(info.id === undefined ? { id } : {}) }, parts });
            }
            return result;
        } catch {
            return null;
        } finally {
            db.close();
        }
    }

    async readTranscript(
        sessionId: string
    ): Promise<{ steps: SubagentStepView[]; result: string; error: string; truncated: boolean; toolCallCount: number } | null> {
        const messages = await this.readSessionMessages(sessionId, 500);
        if (messages === null) return null;
        return foldSubagentMessages(messages, { maxSteps: 300, maxOutputChars: 4000 });
    }

    /**
     * 同步读取父会话历史里全部 `Agent`/`Task` 工具调用对应的 `agentId`（持久层每次调用都带 `metadata.agentId` 或 output 回执，
     * 不受 `metadata.json` 只保留最新一次 `parentToolUseId` 的限制——精确处理同一个子代理被续跑多次的情况）。
     */
    readAgentToolLinks(parentSessionId: string): Array<{ toolCallId: string; agentId: string }> {
        if (!/^[\w-]+$/u.test(parentSessionId)) return [];
        const cached = this.#linkCache.get(parentSessionId);
        const now = Date.now();
        if (cached && now - cached.at < 5000) return cached.links;
        const links = this.#queryAgentToolLinksSync(parentSessionId);
        if (this.#linkCache.size > 128) this.#linkCache.delete(this.#linkCache.keys().next().value as string);
        this.#linkCache.set(parentSessionId, { at: now, links });
        return links;
    }

    #queryAgentToolLinksSync(parentSessionId: string): Array<{ toolCallId: string; agentId: string }> {
        const dbPath = join(this.#cliDir, 'db', 'db.sqlite');
        if (!existsSync(dbPath)) return [];
        let db: SqliteStmtDb | null = null;
        try {
            const Database = getBetterSqlite3();
            db = new Database(dbPath, { readonly: true, fileMustExist: true });
            const rows = db.prepare('SELECT data FROM part WHERE session_id = ?').all(parentSessionId) as Array<{ data?: unknown }>;
            const byCall = new Map<string, string>();
            for (const r of rows) {
                try {
                    const p = JSON.parse(String(r.data ?? '{}')) as Record<string, unknown>;
                    if (p.type !== 'tool') continue;
                    const tool = typeof p.tool === 'string' ? p.tool : '';
                    if (tool !== 'Agent' && tool !== 'Task') continue;
                    const callID = typeof p.callID === 'string' ? p.callID : '';
                    if (!callID) continue;
                    const meta = (p.metadata && typeof p.metadata === 'object' ? (p.metadata as Record<string, unknown>) : {}) ?? {};
                    const state = (p.state && typeof p.state === 'object' ? (p.state as Record<string, unknown>) : {}) ?? {};
                    const stateMeta = (state.metadata && typeof state.metadata === 'object' ? (state.metadata as Record<string, unknown>) : {}) ?? {};
                    let agentId = (typeof meta.agentId === 'string' && meta.agentId) || (typeof stateMeta.agentId === 'string' && stateMeta.agentId);
                    if (!agentId && typeof state.output === 'string') {
                        const m = /agentId:\s*(agent_[A-Za-z0-9_-]+)/u.exec(state.output);
                        if (m) agentId = m[1]!;
                    }
                    if (agentId) byCall.set(callID, agentId);
                } catch {
                    /* skip malformed row */
                }
            }
            return [...byCall.entries()].map(([toolCallId, agentId]) => ({ toolCallId, agentId }));
        } catch {
            return [];
        } finally {
            try {
                db?.close();
            } catch {
                /* ignore */
            }
        }
    }
}

/** 冷路径下节点状态的推导：metadata 写 running 但当前没有活跃连接证实，视为 lost。 */
export function coldMetadataOutcome(meta: ZcodeSubagentRunMetadata): SubagentCatalogOutcome {
    return metadataOutcome(meta, false);
}
