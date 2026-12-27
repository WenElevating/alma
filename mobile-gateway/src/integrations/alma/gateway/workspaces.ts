import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, parse, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { fail, type WorkspaceLevel, type WorkspaceRoots } from '../../../../protocol/src/index.ts';
import type { RemoteConfig } from '../../../core/application.ts';
import type { WorkspaceAdminPort, WorkspaceBrowsePort } from '../../../workspaces/ports.ts';
import { validateWorkspaceName } from '../../../workspaces/naming.ts';
import { AlmaHttpClient, AlmaHttpError } from '../client/http.ts';
import { obj, parseWorkspace, str } from '../client/types.ts';

const windows = process.platform === 'win32';

// A drive letter may be a mapped network share. No client data is passed to the child.
async function localDrives(): Promise<string[]> {
    if (!windows) return ['/'];
    const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await promisify(execFile)(
        exe,
        [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '[IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -in 2,3,5,6 -and $_.IsReady } | ForEach-Object { $_.Name }',
        ],
        { windowsHide: true, timeout: 5000, maxBuffer: 4096 }
    );
    return stdout
        .split(/\r?\n/)
        .filter(root => /^[A-Za-z]:\\$/.test(root))
        .map(root => root.toUpperCase());
}

function same(a: string, b: string) {
    return isAbsolute(a) && isAbsolute(b) && relative(a, b) === '';
}

function validName(name: string) {
    return (
        name !== '' &&
        name !== '.' &&
        name !== '..' &&
        !name.includes('/') &&
        !name.includes('\\') &&
        !name.includes('\0') &&
        (!windows || (!/[:*?"<>|]|[. ]$/.test(name) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)))
    );
}

// Reject UNC, device paths, parent traversal and junctions before asking Alma to touch a path.
async function localDirectory(raw: string, drives: readonly string[]) {
    if (!isAbsolute(raw) || raw !== raw.trim() || (windows && !/^[a-z]:[\\/]/i.test(raw)) || raw.startsWith('//')) return fail('WORKSPACE_PATH_FORBIDDEN');
    const root = parse(raw).root;
    if (!drives.some(d => same(d, root))) return fail('WORKSPACE_PATH_FORBIDDEN');
    let current = normalize(root);
    for (const name of raw.slice(root.length).split(/[\\/]/).filter(Boolean)) {
        if (!validName(name)) return fail('WORKSPACE_PATH_FORBIDDEN');
        current = join(current, name);
        const info = await lstat(current).catch(() => undefined);
        if (info?.isSymbolicLink()) return fail('WORKSPACE_PATH_FORBIDDEN');
        if (!info?.isDirectory()) return fail('WORKSPACE_PATH_INVALID');
    }
    const canonical = await realpath(current).catch(() => '');
    if (!same(current, canonical)) return fail('WORKSPACE_PATH_FORBIDDEN');
    return canonical;
}

/** Adapt the desktop's folder APIs. Only the desktop creates directories and registers projects. */
export class AlmaWorkspaces implements WorkspaceAdminPort, WorkspaceBrowsePort {
    readonly #http: AlmaHttpClient;
    readonly #homeOnly: boolean;
    readonly #maxEntries: number;
    #drives?: Promise<string[]>;
    constructor(http: AlmaHttpClient, options: Pick<RemoteConfig, 'workspaceBrowseScope' | 'workspaceBrowseMaxEntries'> = {}) {
        this.#http = http;
        this.#homeOnly = options.workspaceBrowseScope === 'home';
        this.#maxEntries = Math.max(50, Math.min(2000, options.workspaceBrowseMaxEntries ?? 500));
    }

    #directory(path: string, drives: readonly string[]) {
        if (this.#homeOnly) {
            const child = relative(homedir(), path);
            if (child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) return fail('WORKSPACE_PATH_FORBIDDEN');
        }
        return localDirectory(path, drives);
    }

    // Coalesce overlapping probes without trusting a drive mapping from an earlier request.
    #local() {
        return (this.#drives ??= localDrives()
            .catch(() => fail('WORKSPACE_BROWSE_UNAVAILABLE'))
            .finally(() => {
                this.#drives = undefined;
            }));
    }

    async roots(): Promise<WorkspaceRoots> {
        const drives = await this.#local();
        // Desktop "This PC" also probes remote mappings and WSL. Only inspect local volumes here.
        const home = await localDirectory(homedir(), drives).catch(() => (this.#homeOnly ? undefined : drives[0]));
        if (!home) return fail('WORKSPACE_BROWSE_UNAVAILABLE');
        const roots = this.#homeOnly ? [{ name: basename(home) || home, path: home }] : drives.map(path => ({ name: windows ? path.slice(0, 2) : path, path }));
        return { home, platform: windows ? 'win32' : 'posix', roots };
    }

    async #browse(path: string, hidden: boolean) {
        const query = new URLSearchParams({ path, showHidden: String(hidden) });
        const row = obj(await this.#http.request('GET', '/api/fs/browse?' + query).catch(() => fail('WORKSPACE_PATH_INVALID')));
        if (!Array.isArray(row.entries)) return fail('WORKSPACE_BROWSE_UNAVAILABLE');
        return { path: str(row.path), entries: row.entries.map(obj), truncated: row.truncated === true };
    }

    async list(raw: string | undefined, hidden: boolean): Promise<WorkspaceLevel> {
        const drives = await this.#local();
        const path = await this.#directory(raw ?? homedir(), drives);
        const row = await this.#browse(path, hidden);
        if (!same(row.path, path)) return fail('WORKSPACE_PATH_INVALID');
        const crumbs = [];
        for (let p = path; ; p = dirname(p)) {
            crumbs.unshift({ name: basename(p) || p, path: p });
            if (p === dirname(p) || (this.#homeOnly && same(p, homedir()))) break;
        }
        const entries: WorkspaceLevel['entries'] = [];
        let bytes = 0;
        let truncated = row.truncated;
        for (const e of row.entries) {
            const name = str(e.name);
            if (!validName(name) || (!hidden && name.startsWith('.'))) continue;
            const child = join(path, name);
            if (!same(child, str(e.path))) continue;
            const info = await lstat(child).catch(() => undefined);
            if (!info?.isDirectory() || info.isSymbolicLink()) continue;
            const entry = { name, path: child };
            bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
            if (entries.length >= this.#maxEntries || bytes > 512 * 1024) {
                truncated = true;
                break;
            }
            entries.push(entry);
        }
        const home = await localDirectory(homedir(), drives).catch(() => (this.#homeOnly ? fail('WORKSPACE_PATH_FORBIDDEN') : parse(path).root));
        return { path, home, crumbs, entries, truncated };
    }

    async mkdir(raw: string, name: string) {
        validateWorkspaceName(name);
        if (!validName(name)) return fail('WORKSPACE_NAME_INVALID');
        const drives = await this.#local();
        const parent = await this.#directory(raw, drives);
        const path = join(parent, name);
        try {
            const result = obj(await this.#http.request('POST', '/api/fs/mkdir', { parent, name }));
            if (!same(str(result.path), path)) return fail('WORKSPACE_MKDIR_FAILED');
        } catch (error) {
            if (!(error instanceof AlmaHttpError && error.status === 409 && error.code === 'EEXIST')) return fail('WORKSPACE_MKDIR_FAILED');
        }
        return { path: await this.#directory(path, drives) };
    }

    async adoptPath(raw: string) {
        const path = await this.#directory(raw, await this.#local());
        let value: unknown;
        let created = true;
        try {
            value = await this.#http.request('POST', '/api/workspaces', { path, name: basename(path) || path, isTemporary: false });
        } catch (error) {
            if (!(error instanceof AlmaHttpError && error.status === 409)) return fail('WORKSPACE_REGISTER_FAILED');
            value = obj(error.body).workspace;
            created = false;
        }
        const row = parseWorkspace(value);
        if (!row || row.archived || !row.showInList || row.isTemporary || obj(value).remoteHostId || !same(row.path, path))
            return fail('WORKSPACE_REGISTER_FAILED');
        return { workspace_id: row.id, path: row.path, title: row.name, created };
    }

    async createFolder(parent: string, name: string) {
        return this.adoptPath((await this.mkdir(parent, name)).path);
    }
    pickKind() {
        return undefined;
    }
    async pick() {
        return null;
    }
}
