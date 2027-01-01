import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentPermissionReconciler, agentSettingsView, matchesAgentSettings } from './agent-plan-reconcile';
import type { ChatThread, Provider } from './database-schema';
import type { AcpLanguageModelLike } from './acp-session-model';

const roots: string[] = [];
afterEach(() => {
    vi.useRealTimers();
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
    const cwd = mkdtempSync(join(tmpdir(), 'alma-zcode-cas-'));
    roots.push(cwd);
    const file = join(cwd, 'database.sqlite');
    const binding = { providerId: 'z', sessionId: 'session', command: 'zcode-acp', cwd };
    const provider = { id: 'z', type: 'acp', enabled: true, acpCommand: 'zcode-acp', models: ['model'] } as Provider;
    const options = ['plan', 'build', 'guarded', 'yolo'];
    let thread = {
        id: 't',
        model: 'z:model',
        workspaceId: 'w',
        metadata: {
            agentBinding: binding,
            agentContextMode: 'native',
            agentPermission: 'plan',
            agentPermissionRevision: 0,
            agentOptions: options,
        },
    } as ChatThread;
    const update = (values: Record<string, unknown>) => (thread = { ...thread, metadata: { ...thread.metadata, ...values } });
    const model: AcpLanguageModelLike = {
        sessionId: 'session',
        sessionResponse: {
            modes: { currentModeId: 'plan', availableModes: options.map(id => ({ id })) },
        },
    };
    const owner = {
        config: { cwd, agentContextMode: 'native', agent: { command: 'zcode-acp', args: [] } },
        activePrompts: 0,
        provider: { languageModel: () => model },
    };
    let live: typeof owner | undefined = owner;
    const publish = vi.fn();
    const busy = vi.fn(() => false);
    const ext = vi.fn(async (): Promise<unknown> => ({ known: true, sessionId: 'session', mode: 'guarded', planEnabled: false }));
    const dbPath = vi.fn(() => file);
    const origin = {
        db: {
            getThreadById: () => thread,
            getProviderByIdFromDatabaseOnly: () => provider,
            getWorkspaceById: () => ({ path: cwd }),
            writeTransaction: <T>(fn: () => T) => fn(),
            updateThread: vi.fn((_id: string, value: Partial<ChatThread>) => update(value.metadata)),
        },
        sessions: { getSession: () => live, sessionKeyOf: () => 'key', liveNodeExtMethod: ext, zcodeSessionDatabase: dbPath },
        busy,
        publish,
    };
    const authority = new AgentPermissionReconciler(origin);
    const offline = (planEnabled: boolean, mode = 'guarded') => {
        const db = new DatabaseSync(file);
        db.exec(`CREATE TABLE session (id TEXT, directory TEXT, path TEXT, parent_id TEXT, time_deleted INTEGER, time_archived INTEGER, time_compacting INTEGER);
                 CREATE TABLE session_entry (session_id TEXT, type TEXT, data TEXT)`);
        db.prepare("INSERT INTO session VALUES('session',?,?,NULL,NULL,NULL,NULL)").run(cwd, cwd);
        db.prepare("INSERT INTO session_entry VALUES('session','runtime/execution_state',?)").run(JSON.stringify({ mode, planEnabled }));
        db.close();
    };
    return {
        reconcile: () => authority.reconcile('t'),
        ext,
        model,
        busy,
        publish,
        dbPath,
        offline,
        provider,
        update,
        row: () => thread,
        detach: () => {
            live = undefined;
        },
        replace: () => {
            live = { ...owner };
        },
    };
}

describe('agent-settings permission ownership', () => {
    it('rejects stale settings on model, effort, options, workspace or permission drift, independent of unrelated edits', () => {
        const { row, update } = fixture();
        const first = row();
        const { settingsRevision } = agentSettingsView(first);
        expect(Number.isSafeInteger(settingsRevision)).toBe(true);
        const expected = { expectedSettingsRevision: settingsRevision };
        expect(matchesAgentSettings({ ...first, title: 'renamed' }, expected)).toBe(true);
        expect(matchesAgentSettings(first, { expectedSettingsRevision: String(settingsRevision) })).toBe(false);
        for (const change of [{ model: 'z:other' }, { workspaceId: 'other' }]) {
            expect(matchesAgentSettings({ ...first, ...change }, expected)).toBe(false);
        }
        for (const change of [{ agentEffort: 'max' }, { agentEfforts: ['high'] }, { agentPermission: 'guarded' }, { agentOptions: ['plan'] }]) {
            update(change);
            expect(matchesAgentSettings(row(), expected)).toBe(false);
            update(first.metadata);
        }
    });

    it('reports only enabled choices from the bound live selector, retaining opaque ids', () => {
        const { row } = fixture();
        const live = {
            sessionId: 'session',
            sessionResponse: {
                sessionId: 'session',
                configOptions: [
                    { id: 'model', currentValue: 'model', options: [{ options: [{ value: 'model' }, { value: 'source:alt' }, { value: 'private' }] }] },
                ],
            },
        };
        const enabled = ['model', 'source:alt', 'stale'];
        expect(agentSettingsView(row(), live, enabled)).toHaveProperty('selectableModels', ['model', 'source:alt']);
        expect(agentSettingsView(row(), { ...live, sessionId: 'other' }, enabled)).not.toHaveProperty('selectableModels');
        expect(agentSettingsView(row(), { ...live, sessionResponse: { sessionId: 'other' } }, enabled)).not.toHaveProperty('selectableModels');
        expect(agentSettingsView(row(), live, ['stale'])).toHaveProperty('selectableModels', []);
        expect(agentSettingsView(row())).not.toHaveProperty('selectableModels');
    });

    it('exposes live permission options when persisted options are missing without changing settingsRevision', () => {
        const { row } = fixture();
        const binding = row().metadata.agentBinding;
        const thread = {
            ...row(),
            metadata: {
                agentBinding: binding,
                agentContextMode: 'native',
                agentPermission: 'build',
                agentPermissionRevision: 2,
            },
        } as ChatThread;
        const live = {
            sessionId: 'session',
            sessionResponse: {
                sessionId: 'session',
                modes: {
                    currentModeId: 'build',
                    availableModes: ['build', 'guarded', 'plan', 'yolo'].map(id => ({ id })),
                },
            },
        };
        const view = agentSettingsView(thread, live, ['model']);
        expect(view.options).toEqual(['build', 'guarded', 'plan', 'yolo']);
        expect(view.settingsRevision).toBe(agentSettingsView(thread).settingsRevision);
        expect(matchesAgentSettings(thread, { expectedSettingsRevision: view.settingsRevision })).toBe(true);
    });

    it('returns a public binding and rejects stale client revisions and session identities', () => {
        const { row, update } = fixture();
        const agentBinding = { providerId: 'z', sessionId: 'session' };
        const expected = { expectedPermissionRevision: 0, expectedAgentBinding: agentBinding };
        expect(agentSettingsView(row())).toMatchObject({ agentBinding, permissionPreset: 'plan', agentPermissionRevision: 0 });
        expect(agentSettingsView(row()).agentBinding).toEqual(agentBinding);
        expect(matchesAgentSettings(row(), {})).toBe(true);
        expect(matchesAgentSettings(row(), expected)).toBe(true);
        for (const input of [
            { expectedPermissionRevision: '0' },
            { expectedPermissionRevision: 2 },
            { expectedAgentBinding: null },
            { expectedAgentBinding: { ...agentBinding, providerId: 'other' } },
            { expectedAgentBinding: { ...agentBinding, sessionId: 'other' } },
        ]) {
            expect(matchesAgentSettings(row(), input)).toBe(false);
        }
        update({ agentBinding: undefined });
        expect(agentSettingsView(row()).agentBinding).toBeNull();
        expect(matchesAgentSettings(row(), { expectedAgentBinding: null })).toBe(true);
    });

    it('merges live lookups, synchronizes the model and publishes one committed revision', async () => {
        const f = fixture();
        expect(await Promise.all([f.reconcile(), f.reconcile()])).toEqual(['updated', 'updated']);
        expect(f.ext).toHaveBeenCalledExactlyOnceWith('key', '_alma/zcode/planState', { sessionId: 'session', cwd: f.row().metadata.agentBinding.cwd });
        expect(f.row().metadata).toMatchObject({ agentPermission: 'guarded', agentPermissionRevision: 1, agentPermissionBeforePlan: null });
        expect(f.model.sessionResponse?.modes).toMatchObject({ currentModeId: 'guarded', _meta: { zcodePlanEnabled: false } });
        expect(await f.reconcile()).toBe('unchanged');
        expect(f.publish).toHaveBeenCalledExactlyOnceWith(f.row());
        expect(f.dbPath).not.toHaveBeenCalled();
    });

    it.each([true, false])('uses a real persisted execution state only for an inactive owner (plan=%s)', async active => {
        const f = fixture();
        f.detach();
        f.offline(active);
        expect(await f.reconcile()).toBe('updated');
        expect(f.row().metadata).toMatchObject({
            agentPermission: active ? 'plan' : 'guarded',
            agentPermissionRevision: 1,
            agentPermissionBeforePlan: active ? 'guarded' : null,
        });
        expect(await f.reconcile()).toBe('unchanged');
        expect(f.publish).toHaveBeenCalledTimes(1);
        expect(f.ext).not.toHaveBeenCalled();
    });

    it('a failed, stale, untrusted, or timed-out live read cannot fall back to SQLite or increase privileges', async () => {
        const f = fixture();
        f.offline(false);
        for (const reply of [
            undefined,
            { known: false },
            { known: true, sessionId: 'session', mode: 'yolo', planEnabled: false },
            { known: true, sessionId: 'foreign', mode: 'guarded', planEnabled: false },
            { known: true, sessionId: 'session', mode: 'guarded' },
        ]) {
            f.ext.mockResolvedValueOnce(reply);
            expect(await f.reconcile()).toBe('unknown');
        }
        f.ext.mockRejectedValueOnce(new Error('stopped'));
        expect(await f.reconcile()).toBe('unknown');
        vi.useFakeTimers();
        f.ext.mockReturnValueOnce(new Promise(() => {}));
        const pending = f.reconcile();
        await vi.advanceTimersByTimeAsync(2000);
        expect(await pending).toBe('unknown');
        expect(f.dbPath).not.toHaveBeenCalled();
        expect(f.publish).not.toHaveBeenCalled();
        expect(f.row().metadata.agentPermission).toBe('plan');
    });

    it.each(['new owner', 'binding', 'revision', 'provider', 'busy', 'model'])('rejects a concurrent change to %s at commit', async cause => {
        const f = fixture();
        const pending = f.reconcile();
        if (cause === 'new owner') f.replace();
        if (cause === 'binding') f.update({ agentBinding: { ...f.row().metadata.agentBinding, sessionId: 'new' } });
        if (cause === 'revision') f.update({ agentPermissionRevision: 2 });
        if (cause === 'provider') f.provider.acpArgs = ['--new'];
        if (cause === 'busy') f.busy.mockReturnValue(true);
        if (cause === 'model') f.model.sessionId = 'new';
        expect(await pending).toBe('conflict');
        expect(f.publish).not.toHaveBeenCalled();
        expect(f.row().metadata.agentPermission).toBe('plan');
    });
});
