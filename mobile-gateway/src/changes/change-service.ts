import { fail } from '../../protocol/src/index.ts';
import type { ChangeDiffRequest, ChangeDiffResult, ChangeHunk, ChangesDiff, ChangesResult, ChangesFailureReason } from '../../protocol/src/index.ts';
import type { AuthenticatedDeviceContext } from '../../protocol/src/index.ts';
import { ChangesReadError } from './git-reader.ts';
import type { ChangeWorkspace, WorkspaceChangeReader } from './ports.ts';

/** Workspace lookup is supplied by the shared session service after scope checks. */
export interface ChangeWorkspaceResolver {
    workspaces(context: AuthenticatedDeviceContext): Promise<readonly ChangeWorkspace[]>;
}

export interface ChangeServiceOptions {
    workspaces: ChangeWorkspaceResolver;
    reader: WorkspaceChangeReader;
    /** Cache lifetime for a parsed file diff. */
    diffTtlMs?: number;
    /** Bound the in-memory parsed diff cache. */
    maxCacheEntries?: number;
    log?: (event: string, data: Readonly<Record<string, unknown>>) => void;
}

interface CachedDiff {
    expiresAt: number;
    diff: ChangesDiff;
}

const DEFAULT_DIFF_TTL_MS = 15_000;
const DEFAULT_CACHE_ENTRIES = 16;
const MAX_CHUNK_LINES = 400;
const CURSOR_PATTERN = /^(\d{1,6}):(\d{1,6})$/;

/**
 * Read-only workspace change service.
 *
 * Authorization and workspace resolution happen here; Git never sees a
 * client-supplied absolute path. Failures are returned as a mobile result
 * envelope so the UI can show an inline state without a second error scheme.
 */
export class WorkspaceChangesService {
    readonly #workspaces: ChangeWorkspaceResolver;
    readonly #reader: WorkspaceChangeReader;
    readonly #diffTtlMs: number;
    readonly #maxCacheEntries: number;
    readonly #log: ChangeServiceOptions['log'];
    readonly #cache = new Map<string, CachedDiff>();
    #closed = false;

    constructor(options: ChangeServiceOptions) {
        this.#workspaces = options.workspaces;
        this.#reader = options.reader;
        this.#diffTtlMs = options.diffTtlMs ?? DEFAULT_DIFF_TTL_MS;
        this.#maxCacheEntries = options.maxCacheEntries ?? DEFAULT_CACHE_ENTRIES;
        this.#log = options.log;
    }

    /** Read the current workspace summary; a refresh also invalidates file diffs. */
    async list(context: AuthenticatedDeviceContext, workspaceId: string): Promise<ChangesResult> {
        const workspace = await this.#resolve(context, workspaceId);
        if (workspace === null) return { ok: false, reason: 'not_found' };
        this.#invalidateWorkspace(workspaceId);
        const started = Date.now();
        try {
            const snapshot = await this.#reader.list(workspaceId, workspace.path, context.signal);
            this.#log?.('changes.list', {
                duration_ms: Date.now() - started,
                files: snapshot.files.length,
                additions: snapshot.total_additions,
                deletions: snapshot.total_deletions,
            });
            return { ok: true, snapshot };
        } catch (error) {
            return this.#failure(error, 'changes.list', started);
        }
    }

    /** Read one chunk of a file diff; the full parsed diff is cached briefly. */
    async diff(context: AuthenticatedDeviceContext, request: ChangeDiffRequest): Promise<ChangeDiffResult> {
        const workspace = await this.#resolve(context, request.workspace_id);
        if (workspace === null) return { ok: false, reason: 'not_found' };
        let path: string;
        try {
            path = normalizePath(request.path);
        } catch {
            return { ok: false, reason: 'path_out_of_scope' };
        }
        const key = `${request.workspace_id}\u0000${path}`;
        const started = Date.now();
        const cached = this.#cacheGet(key);
        let full = cached;
        if (full === null) {
            try {
                full = await this.#reader.diff(request.workspace_id, workspace.path, path, context.signal);
            } catch (error) {
                return this.#failure(error, 'changes.diff', started);
            }
            this.#cachePut(key, full);
        }
        const maxLines = request.max_lines ?? MAX_CHUNK_LINES;
        const chunk = sliceDiff(full, request.cursor, maxLines);
        if (chunk === null) return { ok: false, reason: 'not_found' };
        this.#log?.('changes.diff', {
            duration_ms: Date.now() - started,
            lines: chunk.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0),
            has_more: chunk.has_more,
            cached: cached !== null,
        });
        return { ok: true, diff: chunk };
    }

    /** Drop cached diffs; called on shutdown and on explicit workspace refresh. */
    invalidate(workspaceId?: string): void {
        if (workspaceId === undefined) {
            this.#cache.clear();
            return;
        }
        this.#invalidateWorkspace(workspaceId);
    }

    close(): void {
        this.#closed = true;
        this.#cache.clear();
    }

    async #resolve(context: AuthenticatedDeviceContext, workspaceId: string): Promise<ChangeWorkspace | null> {
        if (this.#closed) return null;
        context.signal.throwIfAborted();
        const workspaces = await this.#workspaces.workspaces(context);
        context.signal.throwIfAborted();
        const workspace = workspaces.find(item => item.workspace_id === workspaceId);
        if (workspace === undefined || typeof workspace.path !== 'string' || workspace.path === '') return null;
        return workspace;
    }

    #cacheGet(key: string): ChangesDiff | null {
        const cached = this.#cache.get(key);
        if (cached === undefined) return null;
        if (cached.expiresAt <= Date.now()) {
            this.#cache.delete(key);
            return null;
        }
        // Refresh LRU order.
        this.#cache.delete(key);
        this.#cache.set(key, cached);
        return cached.diff;
    }

    #cachePut(key: string, diff: ChangesDiff): void {
        this.#cache.delete(key);
        this.#cache.set(key, { expiresAt: Date.now() + this.#diffTtlMs, diff });
        while (this.#cache.size > this.#maxCacheEntries) {
            const oldest = this.#cache.keys().next().value;
            if (oldest === undefined) break;
            this.#cache.delete(oldest);
        }
    }

    #invalidateWorkspace(workspaceId: string): void {
        const prefix = `${workspaceId}\u0000`;
        for (const key of this.#cache.keys()) {
            if (key.startsWith(prefix)) this.#cache.delete(key);
        }
    }

    #failure(error: unknown, event: string, started: number): { ok: false; reason: ChangesFailureReason } {
        let reason: ChangesFailureReason = 'internal';
        if (error instanceof ChangesReadError) {
            reason = error.reason;
        } else if (error instanceof Error && error.name === 'AbortError') {
            reason = 'timeout';
        }
        this.#log?.(event, { duration_ms: Date.now() - started, reason });
        return { ok: false, reason };
    }
}

/** Normalize a wire path without allowing host absolute paths or traversal. */
export function normalizePath(path: string): string {
    if (path.length === 0 || path.length > 4096) throw fail('INVALID_REQUEST');
    if (path.includes('\u0000') || path.includes('\\') || path.startsWith('/')) throw fail('INVALID_REQUEST');
    if (/^[a-zA-Z]:/.test(path)) throw fail('INVALID_REQUEST');
    const parts = path.split('/');
    if (parts.some(part => part === '' || part === '.' || part === '..')) throw fail('INVALID_REQUEST');
    return parts.join('/');
}

/**
 * Slice a full diff at hunk/line boundaries.
 *
 * A chunk repeats the hunk header when it starts inside a hunk; this keeps
 * each response independently renderable without a stateful stream.
 */
export function sliceDiff(full: ChangesDiff, cursor: string | undefined, maxLines: number): ChangesDiff | null {
    let hunkIndex = 0;
    let lineIndex = 0;
    if (cursor !== undefined) {
        const match = CURSOR_PATTERN.exec(cursor);
        if (match === null) return null;
        hunkIndex = Number.parseInt(match[1] ?? '0', 10);
        lineIndex = Number.parseInt(match[2] ?? '0', 10);
    }
    if (hunkIndex > full.hunks.length) return null;
    if (hunkIndex === full.hunks.length && lineIndex !== 0) return null;
    const limit = Math.min(Math.max(Math.trunc(maxLines), 1), MAX_CHUNK_LINES);
    const hunks: ChangeHunk[] = [];
    let used = 0;
    let currentHunk = hunkIndex;
    let currentLine = lineIndex;
    while (currentHunk < full.hunks.length && used < limit) {
        const source = full.hunks[currentHunk];
        if (source === undefined) break;
        const start = currentLine;
        const take = Math.min(limit - used, source.lines.length - start);
        if (take > 0) {
            hunks.push({
                header: source.header,
                old_start: source.old_start,
                old_lines: source.old_lines,
                new_start: source.new_start,
                new_lines: source.new_lines,
                lines: source.lines.slice(start, start + take),
            });
            used += take;
        }
        currentLine += take;
        if (currentLine >= source.lines.length) {
            currentHunk++;
            currentLine = 0;
        } else {
            break;
        }
    }
    const hasMore = currentHunk < full.hunks.length;
    return {
        ...full,
        hunks,
        has_more: hasMore,
        ...(hasMore ? { next_cursor: `${currentHunk}:${currentLine}` } : {}),
    };
}
