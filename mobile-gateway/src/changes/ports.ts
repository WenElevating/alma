import type { ChangesDiff, ChangesSnapshot } from '../../protocol/src/index.ts';

/** A workspace root resolved for the authenticated device. */
export interface ChangeWorkspace {
    workspace_id: string;
    path: string;
}

/**
 * Read-only source of workspace changes.
 *
 * The service owns authorization, workspace confinement and caching; an
 * implementation only observes the given root. Keeping this port small lets
 * Git be replaced by another VCS reader without changing RPC or mobile code.
 */
export interface WorkspaceChangeReader {
    list(workspaceId: string, root: string, signal?: AbortSignal): Promise<ChangesSnapshot>;
    diff(workspaceId: string, root: string, path: string, signal?: AbortSignal): Promise<ChangesDiff>;
}
