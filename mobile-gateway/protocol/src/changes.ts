import { fail } from './error.ts';
import { object, text } from './validation.ts';

/** Host capability for the read-only workspace change review RPCs. */
export const WORKSPACE_CHANGES_CAPABILITY = 'workspace-changes';

/** A file in the current workspace, relative to the workspace root. */
export type ChangeStatus = 'modified' | 'added' | 'deleted' | 'untracked';

export interface ChangesFile {
    /** POSIX path relative to the workspace root; never an absolute host path. */
    path: string;
    status: ChangeStatus;
    additions: number;
    deletions: number;
    binary: boolean;
    /** False when the host could not count a large or binary file. */
    counts_known: boolean;
}

export interface ChangesSnapshot {
    workspace_id: string;
    /** Host epoch milliseconds at which this snapshot was read. */
    read_at_ms: number;
    files: ChangesFile[];
    total_additions: number;
    total_deletions: number;
}

export type ChangesFailureReason = 'git_unavailable' | 'not_repository' | 'no_head' | 'not_found' | 'path_out_of_scope' | 'too_large' | 'timeout' | 'internal';

export type ChangesResult = { ok: true; snapshot: ChangesSnapshot } | { ok: false; reason: ChangesFailureReason };

export interface ChangeDiffRequest {
    workspace_id: string;
    path: string;
    /** Opaque host cursor; clients must not parse it. */
    cursor?: string;
    /** Maximum lines requested in this chunk; the host clamps it. */
    max_lines?: number;
}

export type ChangeLineKind = 'context' | 'add' | 'del';

export interface ChangeLine {
    kind: ChangeLineKind;
    old_line: number | null;
    new_line: number | null;
    text: string;
}

export interface ChangeHunk {
    header: string;
    old_start: number;
    old_lines: number;
    new_start: number;
    new_lines: number;
    lines: ChangeLine[];
}

export interface ChangesDiff {
    workspace_id: string;
    path: string;
    read_at_ms: number;
    additions: number;
    deletions: number;
    binary: boolean;
    hunks: ChangeHunk[];
    /** Present only when more lines remain. */
    next_cursor?: string;
    has_more: boolean;
}

export type ChangeDiffResult = { ok: true; diff: ChangesDiff } | { ok: false; reason: ChangesFailureReason };

/** Validate a `changes` request without accepting host paths or extra authority. */
export function parseChangesRequest(value: unknown): { workspace_id: string } {
    const request = object(value);
    if (typeof request.workspace_id !== 'string' || request.workspace_id.length === 0 || request.workspace_id.length > 200) {
        return fail('INVALID_REQUEST');
    }
    return { workspace_id: request.workspace_id };
}

/**
 * Validate a `changeDiff` request.
 *
 * Path shape and Git workspace confinement are enforced by the host after the
 * workspace root is resolved. This parser only rejects malformed wire input.
 */
export function parseChangeDiffRequest(value: unknown): ChangeDiffRequest {
    const request = object(value);
    if (typeof request.workspace_id !== 'string' || request.workspace_id.length === 0 || request.workspace_id.length > 200) {
        return fail('INVALID_REQUEST');
    }
    const path = text(request.path, 4096);
    if (path.includes('\u0000') || path.startsWith('/') || path.includes('\\')) {
        return fail('INVALID_REQUEST');
    }
    let cursor: string | undefined;
    if (request.cursor !== undefined) cursor = text(request.cursor, 200);
    let maxLines: number | undefined;
    if (request.max_lines !== undefined) {
        const value = request.max_lines;
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 400) {
            return fail('INVALID_REQUEST');
        }
        maxLines = value;
    }
    return {
        workspace_id: request.workspace_id,
        path,
        ...(cursor === undefined ? {} : { cursor }),
        ...(maxLines === undefined ? {} : { max_lines: maxLines }),
    };
}
