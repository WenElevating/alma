import { spawn } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { ChangeHunk, ChangeLine, ChangesDiff, ChangesFile, ChangesSnapshot, ChangesFailureReason } from '../../protocol/src/index.ts';
import type { WorkspaceChangeReader } from './ports.ts';

/** Keep a single file review bounded; the UI can ask for the next chunk. */
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_LINES = 20_000;
const MAX_UNTRACKED_FILES = 500;
const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;
const MAX_STATUS_BYTES = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;

/** A typed error the service can translate into a mobile result reason. */
export class ChangesReadError extends Error {
    readonly reason: ChangesFailureReason;

    constructor(reason: ChangesFailureReason, message: string = reason) {
        super(message);
        this.name = 'ChangesReadError';
        this.reason = reason;
    }
}

interface GitResult {
    stdout: string;
    stderr: string;
    truncated: boolean;
}

interface UntrackedStats {
    binary: boolean;
    additions: number;
    countsKnown: boolean;
    text: string | null;
}

interface RawFile {
    status: ChangesFile['status'];
    additions: number;
    deletions: number;
    binary: boolean;
    countsKnown: boolean;
}

function runGit(root: string, args: string[], options: { maxBytes?: number; allowExitCodes?: readonly number[]; timeoutMs?: number } = {}): Promise<GitResult> {
    const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
    const allowed = new Set(options.allowExitCodes ?? [0]);
    return new Promise((resolvePromise, reject) => {
        const child = spawn('git', ['-C', root, ...args], {
            cwd: root,
            env: {
                ...process.env,
                GIT_OPTIONAL_LOCKS: '0',
                GIT_PAGER: 'cat',
                GIT_TERMINAL_PROMPT: '0',
                LC_ALL: 'C',
            },
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const chunks: Buffer[] = [];
        let bytes = 0;
        let truncated = false;
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, options.timeoutMs ?? GIT_TIMEOUT_MS);
        child.stdout.on('data', (chunk: Buffer) => {
            if (bytes >= maxBytes) {
                truncated = true;
                return;
            }
            const remaining = maxBytes - bytes;
            if (chunk.length > remaining) {
                chunks.push(chunk.subarray(0, remaining));
                bytes += remaining;
                truncated = true;
                return;
            }
            chunks.push(chunk);
            bytes += chunk.length;
        });
        child.stderr.on('data', (chunk: Buffer) => {
            if (stderr.length < 4096) stderr += chunk.toString('utf8').slice(0, 4096 - stderr.length);
        });
        child.on('error', error => {
            clearTimeout(timer);
            reject(new ChangesReadError('git_unavailable', error.message));
        });
        child.on('close', code => {
            clearTimeout(timer);
            if (timedOut) {
                reject(new ChangesReadError('timeout'));
                return;
            }
            if (code === null || !allowed.has(code)) {
                reject(new ChangesReadError('internal', stderr.trim().slice(0, 200) || `git exited ${code}`));
                return;
            }
            resolvePromise({ stdout: Buffer.concat(chunks).toString('utf8'), stderr, truncated });
        });
    });
}

function stripDot(path: string): string {
    return path.startsWith('./') ? path.slice(2) : path;
}

function parseStatus(output: string): Map<string, RawFile> {
    const files = new Map<string, RawFile>();
    for (const entry of output.split('\u0000')) {
        if (entry.length < 4) continue;
        if (entry.startsWith('!!')) continue;
        if (entry.startsWith('??')) {
            const path = stripDot(entry.slice(3));
            if (path !== '') files.set(path, { status: 'untracked', additions: 0, deletions: 0, binary: false, countsKnown: false });
            continue;
        }
        const x = entry[0];
        const y = entry[1];
        const path = stripDot(entry.slice(3));
        if (path === '') continue;
        const status = x === 'A' || y === 'A' ? 'added' : x === 'D' || y === 'D' ? 'deleted' : 'modified';
        files.set(path, { status, additions: 0, deletions: 0, binary: false, countsKnown: true });
    }
    return files;
}

function parseNumstat(output: string): Map<string, RawFile> {
    const files = new Map<string, RawFile>();
    for (const entry of output.split('\u0000')) {
        if (entry === '') continue;
        const first = entry.indexOf('\t');
        const second = entry.indexOf('\t', first + 1);
        if (first < 0 || second < 0) continue;
        const add = entry.slice(0, first);
        const del = entry.slice(first + 1, second);
        const path = stripDot(entry.slice(second + 1));
        if (path === '') continue;
        const binary = add === '-' || del === '-';
        files.set(path, {
            status: 'modified',
            additions: binary ? 0 : Number.parseInt(add, 10) || 0,
            deletions: binary ? 0 : Number.parseInt(del, 10) || 0,
            binary,
            countsKnown: !binary,
        });
    }
    return files;
}

function splitTextLines(text: string): string[] {
    const lines = text.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines;
}

function isBinaryText(text: string): boolean {
    return text.slice(0, 8000).includes('\u0000');
}

async function readUntrackedStats(root: string, path: string): Promise<UntrackedStats> {
    const absolute = resolve(root, path);
    const rel = relative(root, absolute);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
        throw new ChangesReadError('path_out_of_scope');
    }
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) {
        return { binary: false, additions: 0, countsKnown: false, text: null };
    }
    if (!info.isFile()) {
        return { binary: false, additions: 0, countsKnown: false, text: null };
    }
    if (info.size > MAX_UNTRACKED_BYTES) {
        return { binary: false, additions: 0, countsKnown: false, text: null };
    }
    const real = await realpath(absolute);
    const realRel = relative(root, real);
    if (realRel === '' || realRel.startsWith('..') || isAbsolute(realRel)) {
        throw new ChangesReadError('path_out_of_scope');
    }
    const buffer = await readFile(real);
    const text = buffer.toString('utf8');
    if (isBinaryText(text)) {
        return { binary: true, additions: 0, countsKnown: false, text: null };
    }
    const lines = splitTextLines(text);
    return { binary: false, additions: lines.length, countsKnown: true, text };
}

function hunkHeader(line: string): { header: string; oldStart: number; oldLines: number; newStart: number; newLines: number } | null {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (match === null) return null;
    return {
        header: line,
        oldStart: Number.parseInt(match[1] ?? '0', 10),
        oldLines: Number.parseInt(match[2] ?? '1', 10),
        newStart: Number.parseInt(match[3] ?? '0', 10),
        newLines: Number.parseInt(match[4] ?? '1', 10),
    };
}

function parseUnifiedDiff(output: string): { hunks: ChangeHunk[]; binary: boolean; additions: number; deletions: number } {
    const hunks: ChangeHunk[] = [];
    let current: ChangeHunk | null = null;
    let oldLine = 0;
    let newLine = 0;
    let additions = 0;
    let deletions = 0;
    let binary = false;
    let totalLines = 0;
    for (const raw of output.split('\n')) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        const head = hunkHeader(line);
        if (head !== null) {
            if (current !== null) hunks.push(current);
            current = {
                header: head.header,
                old_start: head.oldStart,
                old_lines: head.oldLines,
                new_start: head.newStart,
                new_lines: head.newLines,
                lines: [],
            };
            oldLine = head.oldStart;
            newLine = head.newStart;
            continue;
        }
        if (current === null) {
            if (line.startsWith('Binary files ') || line === 'GIT binary patch') binary = true;
            continue;
        }
        if (line.startsWith('\\')) continue;
        if (line.startsWith('+')) {
            const text = line.slice(1);
            current.lines.push({ kind: 'add', old_line: null, new_line: newLine, text });
            newLine++;
            additions++;
            totalLines++;
        } else if (line.startsWith('-')) {
            const text = line.slice(1);
            current.lines.push({ kind: 'del', old_line: oldLine, new_line: null, text });
            oldLine++;
            deletions++;
            totalLines++;
        } else if (line.startsWith(' ')) {
            const text = line.slice(1);
            current.lines.push({ kind: 'context', old_line: oldLine, new_line: newLine, text });
            oldLine++;
            newLine++;
            totalLines++;
        } else {
            continue;
        }
        if (totalLines > MAX_DIFF_LINES) throw new ChangesReadError('too_large');
    }
    if (current !== null) hunks.push(current);
    return { hunks, binary, additions, deletions };
}

/** Git-backed reader; it never returns absolute host paths. */
export class GitChangeReader implements WorkspaceChangeReader {
    async list(workspaceId: string, root: string, signal?: AbortSignal): Promise<ChangesSnapshot> {
        signal?.throwIfAborted();
        await this.#assertRepository(root);
        await this.#assertHead(root);
        const [status, numstat] = await Promise.all([
            runGit(root, ['-c', 'status.renames=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], { maxBytes: MAX_STATUS_BYTES }),
            runGit(root, ['diff', 'HEAD', '--numstat', '-z', '--no-renames', '--relative', '--', '.'], { maxBytes: MAX_STATUS_BYTES }),
        ]);
        signal?.throwIfAborted();
        const filesByPath = parseStatus(status.stdout);
        for (const [path, counts] of parseNumstat(numstat.stdout)) {
            const existing = filesByPath.get(path);
            if (existing === undefined) {
                filesByPath.set(path, counts);
            } else {
                existing.additions = counts.additions;
                existing.deletions = counts.deletions;
                existing.binary = counts.binary;
                existing.countsKnown = counts.countsKnown;
                if (existing.status === 'untracked') existing.status = 'modified';
            }
        }
        const untracked = [...filesByPath].filter(([, file]) => file.status === 'untracked').slice(0, MAX_UNTRACKED_FILES);
        for (const [path, file] of untracked) {
            try {
                const stats = await readUntrackedStats(root, path);
                file.additions = stats.additions;
                file.deletions = 0;
                file.binary = stats.binary;
                file.countsKnown = stats.countsKnown;
            } catch (error) {
                if (error instanceof ChangesReadError && error.reason === 'path_out_of_scope') throw error;
                file.countsKnown = false;
            }
        }
        signal?.throwIfAborted();
        const files: ChangesFile[] = [...filesByPath.entries()]
            .map(([path, file]) => ({
                path,
                status: file.status,
                additions: file.additions,
                deletions: file.deletions,
                binary: file.binary,
                counts_known: file.countsKnown,
            }))
            .sort((a, b) => a.path.localeCompare(b.path));
        return {
            workspace_id: workspaceId,
            read_at_ms: Date.now(),
            files,
            total_additions: files.reduce((sum, file) => sum + (file.counts_known ? file.additions : 0), 0),
            total_deletions: files.reduce((sum, file) => sum + (file.counts_known ? file.deletions : 0), 0),
        };
    }

    async diff(workspaceId: string, root: string, path: string, signal?: AbortSignal): Promise<ChangesDiff> {
        signal?.throwIfAborted();
        await this.#assertRepository(root);
        await this.#assertHead(root);
        const status = await runGit(root, ['-c', 'status.renames=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', path], {
            maxBytes: 64 * 1024,
        });
        signal?.throwIfAborted();
        const isUntracked = status.stdout.split('\u0000').some(entry => entry.startsWith('??') && stripDot(entry.slice(3)) === path);
        if (isUntracked) {
            const stats = await readUntrackedStats(root, path);
            if (stats.binary || stats.text === null) {
                return {
                    workspace_id: workspaceId,
                    path,
                    read_at_ms: Date.now(),
                    additions: 0,
                    deletions: 0,
                    binary: stats.binary,
                    hunks: [],
                    has_more: false,
                };
            }
            const lines = splitTextLines(stats.text);
            const hunk: ChangeHunk = {
                header: `@@ -0,0 +1,${lines.length} @@`,
                old_start: 0,
                old_lines: 0,
                new_start: 1,
                new_lines: lines.length,
                lines: lines.map((text, index): ChangeLine => ({ kind: 'add', old_line: null, new_line: index + 1, text })),
            };
            return {
                workspace_id: workspaceId,
                path,
                read_at_ms: Date.now(),
                additions: lines.length,
                deletions: 0,
                binary: false,
                hunks: lines.length === 0 ? [] : [hunk],
                has_more: false,
            };
        }
        const result = await runGit(root, ['diff', 'HEAD', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=3', '--relative', '--', path], {
            maxBytes: MAX_DIFF_BYTES,
        });
        if (result.truncated) throw new ChangesReadError('too_large');
        signal?.throwIfAborted();
        const parsed = parseUnifiedDiff(result.stdout);
        return {
            workspace_id: workspaceId,
            path,
            read_at_ms: Date.now(),
            additions: parsed.additions,
            deletions: parsed.deletions,
            binary: parsed.binary,
            hunks: parsed.hunks,
            has_more: false,
        };
    }

    async #assertRepository(root: string): Promise<void> {
        const result = await runGit(root, ['rev-parse', '--show-toplevel'], {
            maxBytes: 64 * 1024,
            allowExitCodes: [0, 128],
        });
        if (result.stdout.trim() === '') throw new ChangesReadError('not_repository');
    }

    async #assertHead(root: string): Promise<void> {
        const result = await runGit(root, ['rev-parse', '--verify', 'HEAD'], { maxBytes: 64 * 1024, allowExitCodes: [0, 128] });
        if (result.stdout.trim() === '') throw new ChangesReadError('no_head');
    }
}

/** Exported for parser tests; no Git process is involved. */
export const testables = { parseStatus, parseNumstat, parseUnifiedDiff, splitTextLines, isBinaryText };
