/**
 * ACP agent lifecycle (Discord: jplay0647, codex-acp).
 *
 * Every personal dispatch run and herdr follow wake-up is its own thread, and
 * sessions were only torn down when a thread was deleted — so each left a
 * codex-acp tree running until quit (33 sets, 6.8 GB overnight). And Stop
 * never reached the agent. The spawn is mocked: createACPProvider returns a
 * fake whose model mimics ACPLanguageModel.
 */
import fs from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { disposeAcpProvider, acpAgentPid, hooks, procs, turnFiles } = vi.hoisted(() => ({
    disposeAcpProvider: vi.fn(),
    acpAgentPid: vi.fn((provider?: unknown) => (provider as { pid?: number } | undefined)?.pid ?? 200),
    hooks: { ctx: undefined as undefined | { threadId?: string; messageId?: string } },
    procs: {
        listProcessesDetailed: vi.fn(async () => [] as Array<{ pid: number; ppid: number; pgid: number; comm: string; cmdLine?: string }>),
        killTurnCommands: vi.fn((_plan: unknown, _deps?: unknown) => 0),
    },
    turnFiles: { writes: [] as Array<[string, unknown]>, removed: [] as string[] },
}));

vi.mock('./acp-dispose', async importOriginal => ({ ...(await importOriginal<typeof import('./acp-dispose')>()), disposeAcpProvider, acpAgentPid }));
vi.mock('./acp-turn-processes', async importOriginal => ({ ...(await importOriginal<typeof import('./acp-turn-processes')>()), ...procs }));
vi.mock('./acp-thread-env', async importOriginal => {
    const real = await importOriginal<typeof import('./acp-thread-env')>();
    return {
        ...real,
        writeAcpTurnState: (file: string, state: unknown) => {
            turnFiles.writes.push([file, state]);
            return true;
        },
        removeAcpTurnFile: (file: string | undefined) => {
            if (file) turnFiles.removed.push(file);
        },
    };
});
vi.mock('./tool-approval', () => ({ requestToolApproval: vi.fn() }));
vi.mock('./user-question', () => ({ cancelPendingQuestionsForThread: vi.fn(), requestUserQuestion: vi.fn() }));
vi.mock('./tools/toolHooks', () => ({ toolHooksContext: { getContext: () => hooks.ctx } }));
vi.mock('./contextLimits', () => ({ recordReportedContextWindow: vi.fn(), getReportedContextWindow: vi.fn(), IMPLAUSIBLE_WINDOW: 0 }));

interface Deferred {
    promise: Promise<unknown>;
    resolve: (v: unknown) => void;
}

const prompts: Deferred[] = [];
const cancels: Array<{ sessionId: string }> = [];

function fakeProvider() {
    let n = 0;
    const model = {
        connection: null as null | { prompt: (p: { sessionId: string | null }) => Promise<unknown>; cancel: (p: { sessionId: string }) => Promise<void> },
        client: { sessionUpdate: async (_params: unknown) => {}, setSessionUpdateHandler: () => {} },
        sessionResponse: { modes: { currentModeId: 'plan', availableModes: [{ id: 'plan' }, { id: 'guarded' }] } },
        startSession: async () => {},
        sessionId: null as string | null,
        async connectClient() {
            if (this.connection) return;
            n++;
            this.sessionId = `sess-${n}`;
            this.connection = {
                prompt: () => {
                    let resolve!: (v: unknown) => void;
                    const promise = new Promise(r => (resolve = r));
                    prompts.push({ promise, resolve });
                    return promise;
                },
                cancel: async (p: { sessionId: string }) => {
                    cancels.push(p);
                },
            };
        },
        async doStream(_options: { abortSignal?: AbortSignal }) {
            await this.connectClient();
            void this.connection!.prompt({ sessionId: this.sessionId });
            return { stream: null };
        },
    };
    return {
        model,
        languageModel: () => model,
        initSession: async () => {
            await model.connectClient();
            return {};
        },
        cleanup: vi.fn(),
    };
}

vi.mock('@mcpc-tech/acp-ai-provider', () => ({ createACPProvider: vi.fn(() => fakeProvider()) }));

import { createACPProvider } from '@mcpc-tech/acp-ai-provider';
import { hasAcpModelReadback, syncAcpSessionEffort, syncAcpSessionModel, type AcpLanguageModelLike } from './acp-session-model';
import { compactCapability, runLiveCompact } from './agent-native-compact';
import { ACP_IDLE_TTL_MS, ACP_MAX_IDLE_SESSIONS, ACP_MIN_IDLE_FOR_CAP_MS, acpIdleLimitsFromSettings, acpSessionManager, type ACPSessionConfig } from './acp-session-manager';

// A project folder must be here: a missing one is an error, not a spawn that fails.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-life-'));
const folder = (name: string) => {
    const dir = path.join(ROOT, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
};
const config = (cwd = '/tmp/w'): ACPSessionConfig => ({ command: 'codex-acp', args: [], cwd: folder(cwd), mcpServers: [] });

async function flush() {
    for (let i = 0; i < 5; i++) await Promise.resolve();
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-07T00:00:00Z'));
    prompts.length = 0;
    cancels.length = 0;
    hooks.ctx = undefined;
    turnFiles.writes.length = 0;
    turnFiles.removed.length = 0;
    procs.listProcessesDetailed.mockReset().mockResolvedValue([]);
    procs.killTurnCommands.mockClear();
    acpAgentPid.mockReset().mockImplementation((provider?: unknown) => (provider as { pid?: number } | undefined)?.pid ?? 200);
});

afterEach(async () => {
    await acpSessionManager.cleanupAllSessions();
    disposeAcpProvider.mockClear();
    vi.useRealTimers();
});

// Run with ALMA_TEST_CODEX_ACP pointing at the installed adapter's dist/index.js.
// Only its app-server is a fixture. The provider, protocol, manager and adapter run together.
const codexCli = process.env.ALMA_TEST_CODEX_ACP;
it.skipIf(!codexCli)('keeps the selected model and effort through one native Codex compact', async () => {
    vi.useRealTimers();
    const sdk = await vi.importActual<typeof import('@mcpc-tech/acp-ai-provider')>('@mcpc-tech/acp-ai-provider');
    vi.mocked(createACPProvider).mockImplementationOnce(sdk.createACPProvider);
    const cwd = folder('offline-codex');
    fs.writeFileSync(path.join(cwd, 'package.json'), '{"type":"module"}');
    fs.copyFileSync('scripts/fixtures/codex-app-server.mjs', path.join(cwd, 'app-server'));
    const offline = `
        import net from 'node:net';
        globalThis.fetch = net.Socket.prototype.connect = () => { throw Error('offline fixture') };
        for (const k of Object.keys(process.env)) if (!['PATH','SYSTEMROOT','COMSPEC','PATHEXT'].includes(k.toUpperCase())) delete process.env[k];
        for (const k of ['CODEX_HOME','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP']) process.env[k] = process.cwd();
        process.env.CODEX_PATH = process.execPath;
    `;
    const provider = await acpSessionManager.getOrCreateSession('offline', 'c', {
        cwd, mcpServers: [], agentContextMode: 'native', agent: { command: 'codex-acp', args: [] },
        command: process.execPath, args: ['--import', 'data:text/javascript,' + encodeURIComponent(offline), path.resolve(codexCli!)],
    });
    const raw = provider.languageModel() as unknown as AcpLanguageModelLike & {
        agentProcess: import('node:child_process').ChildProcessWithoutNullStreams;
        connection: { prompt(input: object): Promise<unknown> };
    };
    const initialized = acpSessionManager.startSession('offline', 'c');
    const child = raw.agentProcess;
    const closed = once(child, 'close');
    const timer = setTimeout(() => child.kill(), 12_000);
    try {
        await initialized;
        expect(acpSessionManager.setupSessionUpdateHandler('offline', 'c')).toBe(true);
        const owner = acpSessionManager.getSession('offline', 'c')!;
        const sessionId = raw.sessionId!;
        const binding = { sessionId, cwd, providerId: 'c', command: 'codex-acp' };
        await vi.waitFor(() => expect(compactCapability('native', binding, owner).available).toBe(true), { timeout: 2500 });
        const writes = vi.spyOn(raw.connection, 'setSessionConfigOption');
        const options = { acceptSessionReadback: true, requireReadback: true };
        await syncAcpSessionModel(raw, 'second', options);
        expect(hasAcpModelReadback(raw, 'second')).toBe(true);
        expect(await syncAcpSessionModel(raw, 'second', options)).toBe('skipped');
        await syncAcpSessionEffort(raw, 'high', { exact: true });
        expect(await runLiveCompact(binding, owner, 4000)).toEqual({ code: 'compacted' });
        await provider.initSession();
        await raw.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'fixture' }] });
        expect(writes.mock.calls.map(([p]) => p.configId)).toEqual(['model', 'reasoning_effort']);
        const calls = fs.readFileSync(path.join(cwd, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(calls).toEqual([
            { method: 'thread/compact/start', threadId: sessionId },
            { method: 'turn/start', threadId: sessionId, model: 'second', effort: 'high' },
        ]);
    } finally {
        child.stdin.end();
        await closed;
        clearTimeout(timer);
        fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
}, 16000);

describe('idle reaping', () => {
    it('updates the compaction window on a reused ZCode turn and clears an obsolete limit', async () => {
        const initial = { ...config(), command: 'zcode-acp', compactWindow: 500_000 };
        const provider = await acpSessionManager.getOrCreateSession('switch', 'z', initial);
        const next = { ...initial, compactWindow: 1_000_000 };
        expect(await acpSessionManager.getOrCreateSession('switch', 'z', next)).toBe(provider);
        acpSessionManager.setSessionModel('switch', 'z', 'second', next.compactWindow);
        const session = acpSessionManager.getSession('switch', 'z');
        expect(session?.currentModelId).toBe('second');
        expect(session?.config.compactWindow).toBe(1_000_000);
        acpSessionManager.setSessionModel('switch', 'z', 'no-limit', undefined);
        expect(session?.config.compactWindow).toBeUndefined();
    });

    it.each(['new', 'resume', 'replaced', 'foreign'])('captures Codex commands before session/%s returns only for the resulting owner', async kind => {
        const provider = fakeProvider();
        const live = provider.model;
        const commands = [{ name: 'compact', description: 'Compact' }];
        const update = { sessionUpdate: 'available_commands_update', availableCommands: commands };
        let notify: ((value: unknown) => void) | undefined;
        Object.assign(live.client, {
            setSessionUpdateHandler(handler: typeof notify) { notify = handler; },
            async sessionUpdate(value: unknown) { notify?.(value); },
        });
        const report = async () => {
            if (kind !== 'foreign') await live.client.sessionUpdate({ sessionId: 'bound', update });
            await live.client.sessionUpdate({ sessionId: 'foreign', update });
            if (kind === 'replaced') live.client = { ...live.client };
            return { sessionId: 'bound' };
        };
        live.startSession = async () => { live.sessionId = (await report()).sessionId; };
        provider.initSession = async () => {
            await live.connectClient();
            live.sessionId = null;
            Object.assign(live, { config: { session: {} } });
            Object.assign(live.connection!, { unstable_resumeSession: report });
            await live.startSession();
            return {};
        };
        vi.mocked(createACPProvider).mockReturnValueOnce(provider as never);
        await acpSessionManager.getOrCreateSession('early', 'c', {
            ...config(), agentContextMode: 'native', savedAgentSession: kind === 'resume' ? 'bound' : undefined,
        });
        await acpSessionManager.startSession('early', 'c');
        acpSessionManager.setupSessionUpdateHandler('early', 'c');
        expect(acpSessionManager.getSession('early', 'c')?.availableCommands).toEqual(kind === 'new' || kind === 'resume' ? commands : []);
        await live.client.sessionUpdate({ sessionId: 'bound', update: { ...update, availableCommands: [] } });
        expect(acpSessionManager.getSession('early', 'c')?.availableCommands).toEqual([]);
    });

    it('accepts compact capability only from the current Codex session even outside a turn', async () => {
        const provider = await acpSessionManager.getOrCreateSession('cmd', 'c', { ...config(), command: 'codex-acp', agentContextMode: 'native' });
        await acpSessionManager.startSession('cmd', 'c');
        acpSessionManager.setupSessionUpdateHandler('cmd', 'c');
        const live = provider.languageModel() as unknown as ReturnType<typeof fakeProvider>['model'];
        const commands = [{ name: 'compact' }];
        const update = { sessionUpdate: 'available_commands_update', availableCommands: commands };
        await live.client.sessionUpdate({ sessionId: 'other', update });
        expect(acpSessionManager.getSession('cmd', 'c')?.availableCommands).toEqual([]);
        await live.client.sessionUpdate({ sessionId: live.sessionId, update });
        expect(acpSessionManager.getSession('cmd', 'c')?.availableCommands).toEqual(commands);
    });

    it('invalidates a managed model readback on matching configuration updates only', async () => {
        const provider = await acpSessionManager.getOrCreateSession('changes', 'z', { ...config(), agentContextMode: 'native' });
        await acpSessionManager.startSession('changes', 'z');
        acpSessionManager.setupSessionUpdateHandler('changes', 'z');
        const live = provider.languageModel() as unknown as ReturnType<typeof fakeProvider>['model'] & AcpLanguageModelLike;
        const configOptions = [{ id: 'model', currentValue: 'one', options: [{ value: 'one' }] }];
        Object.assign(live.sessionResponse, { sessionId: live.sessionId, configOptions });
        await syncAcpSessionModel(live, 'one', { acceptSessionReadback: true });
        expect(hasAcpModelReadback(live, 'one')).toBe(true);
        const update = { sessionUpdate: 'config_option_update', configOptions: [] };
        await live.client.sessionUpdate({ sessionId: 'other', update });
        expect(hasAcpModelReadback(live, 'one')).toBe(true);
        await live.client.sessionUpdate({ sessionId: live.sessionId, update });
        expect(hasAcpModelReadback(live, 'one')).toBe(false);
    });

    it('accepts current-mode changes only from the live managed session, even if its replacement reuses the id', async () => {
        const create = async () => {
            const provider = await acpSessionManager.getOrCreateSession('mode', 'z', {
                ...config(),
                agentContextMode: 'native',
                agent: { command: 'zcode-acp', args: [] },
            });
            await acpSessionManager.startSession('mode', 'z');
            acpSessionManager.setupSessionUpdateHandler('mode', 'z');
            return provider.languageModel() as unknown as ReturnType<typeof fakeProvider>['model'];
        };
        const publish = vi.fn(() => true);
        acpSessionManager.onAgentPermission = publish;
        try {
            const old = await create();
            await acpSessionManager.cleanupSessionForProvider('mode', 'z');
            const live = await create();
            const update = { sessionUpdate: 'current_mode_update', currentModeId: 'guarded', _meta: { zcodePlanEnabled: false, zcodeBaseMode: 'guarded' } };
            await old.client.sessionUpdate({ sessionId: old.sessionId, update });
            await live.client.sessionUpdate({ sessionId: 'other', update });
            expect(publish).not.toHaveBeenCalled();
            await live.client.sessionUpdate({ sessionId: live.sessionId, update });
            expect(publish).toHaveBeenCalledExactlyOnceWith('mode', 'z', live.sessionId, {
                current: 'guarded',
                options: ['plan', 'guarded'],
                proof: update._meta,
            });
            expect(live.sessionResponse.modes.currentModeId).toBe('guarded');
        } finally {
            acpSessionManager.onAgentPermission = undefined;
        }
    });
    it('kills an agent left idle past the TTL — a finished run does not keep its codex tree', async () => {
        const provider = await acpSessionManager.getOrCreateSession('run-1', 'codex', config());
        vi.advanceTimersByTime(ACP_IDLE_TTL_MS - 1000);
        await acpSessionManager.reapIdleSessions();
        expect(acpSessionManager.hasSession('run-1', 'codex')).toBe(true);
        vi.advanceTimersByTime(1000);
        await acpSessionManager.reapIdleSessions();
        expect(disposeAcpProvider).toHaveBeenCalledWith(provider, expect.anything());
        expect(acpSessionManager.hasSession('run-1', 'codex')).toBe(false);
    });

    it('the periodic sweep does it without anyone asking', async () => {
        await acpSessionManager.getOrCreateSession('run-2', 'codex', config());
        vi.advanceTimersByTime(ACP_IDLE_TTL_MS + 60_000);
        await flush();
        expect(acpSessionManager.hasSession('run-2', 'codex')).toBe(false);
    });

    it('never reaps an agent with a prompt in flight, however long it runs', async () => {
        const provider = await acpSessionManager.getOrCreateSession('long', 'codex', config());
        await (provider.languageModel() as unknown as { doStream: (o: object) => Promise<unknown> }).doStream({});
        vi.advanceTimersByTime(ACP_IDLE_TTL_MS * 5);
        expect(acpSessionManager.hasSession('long', 'codex')).toBe(true);
        expect(disposeAcpProvider).not.toHaveBeenCalled();

        // Once the turn ends, the idle clock starts from then.
        prompts[0].resolve({ stopReason: 'end_turn' });
        await flush();
        vi.advanceTimersByTime(ACP_IDLE_TTL_MS - 1000);
        await acpSessionManager.reapIdleSessions();
        expect(acpSessionManager.hasSession('long', 'codex')).toBe(true);
        vi.advanceTimersByTime(1000);
        await acpSessionManager.reapIdleSessions();
        expect(acpSessionManager.hasSession('long', 'codex')).toBe(false);
    });

    it('follows chat.acpIdleTimeoutMinutes / chat.acpMaxIdleSessions (Discord: zkliang)', async () => {
        let settings: unknown = { chat: { acpIdleTimeoutMinutes: 30, acpMaxIdleSessions: 1 } };
        acpSessionManager.useSettings(() => settings);
        try {
            await acpSessionManager.getOrCreateSession('a', 'codex', config());
            vi.advanceTimersByTime(60_000);
            await acpSessionManager.getOrCreateSession('b', 'codex', config());
            vi.advanceTimersByTime(ACP_IDLE_TTL_MS);
            // Past the default TTL, inside 30 minutes: only the cap of 1 reaps, the older first
            // (the periodic sweep may get there before this call does).
            await acpSessionManager.reapIdleSessions();
            expect(acpSessionManager.hasSession('a', 'codex')).toBe(false);
            expect(acpSessionManager.hasSession('b', 'codex')).toBe(true);
            vi.advanceTimersByTime(20 * 60_000);
            await acpSessionManager.reapIdleSessions();
            expect(acpSessionManager.hasSession('b', 'codex')).toBe(false);
        } finally {
            settings = null;
            acpSessionManager.useSettings(() => null);
        }
    });

    it('reads the idle limits clamped, junk as the default', () => {
        expect(acpIdleLimitsFromSettings(null)).toEqual({ ttlMs: ACP_IDLE_TTL_MS, maxIdle: ACP_MAX_IDLE_SESSIONS });
        expect(acpIdleLimitsFromSettings({ chat: { acpIdleTimeoutMinutes: 60, acpMaxIdleSessions: 8 } })).toEqual({ ttlMs: 3_600_000, maxIdle: 8 });
        expect(acpIdleLimitsFromSettings({ chat: { acpIdleTimeoutMinutes: 'x', acpMaxIdleSessions: 0 } })).toEqual({ ttlMs: ACP_IDLE_TTL_MS, maxIdle: ACP_MAX_IDLE_SESSIONS });
        expect(acpIdleLimitsFromSettings({ chat: { acpIdleTimeoutMinutes: 1e9, acpMaxIdleSessions: 1e9 } })).toEqual({ ttlMs: 1440 * 60_000, maxIdle: 32 });
    });

    it('reusing a session restarts its idle clock', async () => {
        await acpSessionManager.getOrCreateSession('chat', 'codex', config());
        vi.advanceTimersByTime(ACP_IDLE_TTL_MS - 1000);
        await acpSessionManager.getOrCreateSession('chat', 'codex', config());
        vi.advanceTimersByTime(2000);
        await acpSessionManager.reapIdleSessions();
        expect(acpSessionManager.hasSession('chat', 'codex')).toBe(true);
    });

    it('keeps at most the cap of idle agents warm, oldest out first', async () => {
        const total = ACP_MAX_IDLE_SESSIONS + 2;
        for (let i = 0; i < total; i++) {
            await acpSessionManager.getOrCreateSession(`t${i}`, 'codex', config());
            vi.advanceTimersByTime(1000);
        }
        vi.advanceTimersByTime(ACP_MIN_IDLE_FOR_CAP_MS);
        await acpSessionManager.reapIdleSessions();
        const alive = Array.from({ length: total }, (_, i) => acpSessionManager.hasSession(`t${i}`, 'codex'));
        expect(alive).toEqual([false, false, ...Array(ACP_MAX_IDLE_SESSIONS).fill(true)]);
    });

    it('the cap never takes an agent that was just created (its first prompt may still be starting)', async () => {
        for (let i = 0; i < ACP_MAX_IDLE_SESSIONS + 3; i++) {
            await acpSessionManager.getOrCreateSession(`n${i}`, 'codex', config());
        }
        expect(await acpSessionManager.reapIdleSessions()).toEqual([]);
    });

    it('defers idle reap while turn-spawned background processes survive across turns, then reaps once they exit (Discord: wankeycheng)', async () => {
        const ALMA = process.pid;
        const row = (pid: number, ppid: number, comm: string, pgid = ALMA) => ({ pid, ppid, pgid, comm });
        const baseTable = [row(ALMA, 1, 'Alma'), row(200, ALMA, 'codex-acp'), row(201, 200, 'codex', 201)];
        const withBgTable = [...baseTable, row(300, 201, '/bin/zsh', 300), row(301, 300, 'python3', 300)];
        let currentTable = baseTable;
        procs.listProcessesDetailed.mockImplementation(async () => currentTable);

        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
            const provider = await acpSessionManager.getOrCreateSession('bg-job', 'codex', config());
            // Turn 1 starts, captures sessionBaseline, then spawns a background job that survives end_turn.
            await (provider.languageModel() as unknown as Streamable).doStream({});
            await flush();
            currentTable = withBgTable;
            prompts[0].resolve({ stopReason: 'end_turn' });
            await flush();

            // Not yet eligible for reap -> must neither reap nor emit a defer log.
            logSpy.mockClear();
            vi.advanceTimersByTime(ACP_IDLE_TTL_MS - 60_000);
            expect(await acpSessionManager.reapIdleSessions()).toEqual([]);
            expect(logSpy.mock.calls.some(args => String(args[0]).includes('Deferring idle reap'))).toBe(false);

            // Past TTL -> deferred because the background worker is still alive.
            vi.advanceTimersByTime(120_000);
            expect(await acpSessionManager.reapIdleSessions()).toEqual([]);
            expect(acpSessionManager.hasSession('bg-job', 'codex')).toBe(true);
            expect(logSpy.mock.calls.some(args => String(args[0]).includes('Deferring idle reap of bg-job:codex') && String(args[0]).includes('300 zsh'))).toBe(
                true
            );

            // Turn 2 finishes while Turn 1's background job is still alive -> sessionBaseline is preserved so reap still defers.
            await (provider.languageModel() as unknown as Streamable).doStream({});
            await flush();
            prompts[1].resolve({ stopReason: 'end_turn' });
            await flush();
            vi.advanceTimersByTime(ACP_IDLE_TTL_MS + 60_000);
            expect(await acpSessionManager.reapIdleSessions()).toEqual([]);
            expect(acpSessionManager.hasSession('bg-job', 'codex')).toBe(true);

            // Once the background job exits, the next reap reclaims the idle agent.
            currentTable = baseTable;
            expect(await acpSessionManager.reapIdleSessions()).toEqual(['bg-job:codex']);
            expect(acpSessionManager.hasSession('bg-job', 'codex')).toBe(false);
        } finally {
            logSpy.mockRestore();
        }
    });

    it('idle cap spares a session with active background jobs while explicit cleanup still disposes immediately', async () => {
        const ALMA = process.pid;
        const row = (pid: number, ppid: number, comm: string, pgid = ALMA) => ({ pid, ppid, pgid, comm });
        let nextPid = 200;
        vi.mocked(createACPProvider).mockImplementation(() => {
            const fp = Object.assign(fakeProvider(), { pid: nextPid });
            nextPid += 100;
            return fp as never;
        });
        try {
            const baseTable = [
                row(ALMA, 1, 'Alma'),
                row(200, ALMA, 'codex-acp'),
                row(201, 200, 'codex', 201),
                row(300, ALMA, 'codex-acp'),
                row(400, ALMA, 'codex-acp'),
                row(500, ALMA, 'codex-acp'),
                row(600, ALMA, 'codex-acp'),
                row(700, ALMA, 'codex-acp'),
            ];
            let currentTable = baseTable;
            procs.listProcessesDetailed.mockImplementation(async () => currentTable);

            const providerA = await acpSessionManager.getOrCreateSession('a', 'codex', config());
            await (providerA.languageModel() as unknown as Streamable).doStream({});
            await flush();
            currentTable = [...baseTable, row(250, 201, '/bin/zsh', 250), row(251, 250, 'python3', 250)];
            prompts[0].resolve({ stopReason: 'end_turn' });
            await flush();
            vi.advanceTimersByTime(60_000);

            for (const id of ['b', 'c', 'd', 'e', 'f']) {
                await acpSessionManager.getOrCreateSession(id, 'codex', config());
                vi.advanceTimersByTime(60_000);
            }
            vi.advanceTimersByTime(ACP_MIN_IDLE_FOR_CAP_MS);
            await flush();

            // `a` has a background job; b..f are 5 truly idle sessions (> cap 4), so only `b` is reaped (either by periodic sweep or explicit reap).
            await acpSessionManager.reapIdleSessions();
            expect(acpSessionManager.hasSession('a', 'codex')).toBe(true);
            expect(acpSessionManager.hasSession('b', 'codex')).toBe(false);
            for (const id of ['c', 'd', 'e', 'f']) {
                expect(acpSessionManager.hasSession(id, 'codex')).toBe(true);
            }

            // Explicit cleanup still disposes immediately even with background jobs alive.
            await acpSessionManager.cleanupSession('a');
            expect(acpSessionManager.hasSession('a', 'codex')).toBe(false);
        } finally {
            vi.mocked(createACPProvider).mockImplementation(() => fakeProvider() as never);
        }
    });
});

describe('stop', () => {
    it('an aborted turn sends session/cancel to the agent', async () => {
        const provider = await acpSessionManager.getOrCreateSession('dispatch', 'codex', config());
        const ac = new AbortController();
        await (provider.languageModel() as unknown as { doStream: (o: object) => Promise<unknown> }).doStream({ abortSignal: ac.signal });
        ac.abort();
        expect(cancels).toEqual([{ sessionId: 'sess-1' }]);
        expect(disposeAcpProvider).not.toHaveBeenCalled();
    });

    it('an agent that ignores session/cancel is killed', async () => {
        const provider = await acpSessionManager.getOrCreateSession('stubborn', 'codex', config());
        const ac = new AbortController();
        await (provider.languageModel() as unknown as { doStream: (o: object) => Promise<unknown> }).doStream({ abortSignal: ac.signal });
        ac.abort();
        vi.advanceTimersByTime(10_000);
        expect(disposeAcpProvider).toHaveBeenCalledWith(provider, expect.anything());
        expect(acpSessionManager.hasSession('stubborn', 'codex')).toBe(false);
    });

    it('an agent that honours session/cancel keeps its session', async () => {
        const provider = await acpSessionManager.getOrCreateSession('polite', 'codex', config());
        const ac = new AbortController();
        await (provider.languageModel() as unknown as { doStream: (o: object) => Promise<unknown> }).doStream({ abortSignal: ac.signal });
        ac.abort();
        prompts[0].resolve({ stopReason: 'cancelled' });
        await flush();
        vi.advanceTimersByTime(10_000);
        expect(acpSessionManager.hasSession('polite', 'codex')).toBe(true);
    });
});

describe('teardown', () => {
    it('quit kills every agent tree immediately', async () => {
        await acpSessionManager.getOrCreateSession('a', 'codex', config());
        await acpSessionManager.getOrCreateSession('b', 'codex', config());
        await acpSessionManager.cleanupAllSessions();
        expect(disposeAcpProvider).toHaveBeenCalledTimes(2);
        for (const call of disposeAcpProvider.mock.calls) expect(call[1]).toMatchObject({ immediate: true });
    });

    it('a cwd change disposes the old agent tree, not provider.cleanup()', async () => {
        const old = await acpSessionManager.getOrCreateSession('cwd', 'codex', config('/tmp/a'));
        await acpSessionManager.getOrCreateSession('cwd', 'codex', config('/tmp/b'));
        expect(disposeAcpProvider).toHaveBeenCalledWith(old, expect.anything());
        expect((old as unknown as { cleanup: ReturnType<typeof vi.fn> }).cleanup).not.toHaveBeenCalled();
    });
});

type Streamable = { doStream: (o: object) => Promise<unknown> };
const lastSpawnEnv = () => (vi.mocked(createACPProvider).mock.calls.at(-1)![0] as unknown as { env: Record<string, string> }).env;

describe('injected secrets (Settings → Secrets) reach the agent', () => {
    afterEach(() => acpSessionManager.useSecrets({ env: () => ({}), redact: t => t }));

    it("the agent's env carries them, and Alma's own launch vars win over a same-named one", async () => {
        acpSessionManager.useSecrets({ env: () => ({ GH_TOKEN: 'tok-123456', ALMA_THREAD_ID: 'spoof' }), redact: t => t });
        await acpSessionManager.getOrCreateSession('sec', 'codex', config());
        expect(lastSpawnEnv().GH_TOKEN).toBe('tok-123456');
        expect(lastSpawnEnv().ALMA_THREAD_ID).toBe('sec');
    });

    it('a secret set after the agent started replaces the agent at the next turn', async () => {
        let secrets: Record<string, string> = {};
        acpSessionManager.useSecrets({ env: () => secrets, redact: t => t });
        const first = await acpSessionManager.getOrCreateSession('sec2', 'codex', config());
        expect(await acpSessionManager.getOrCreateSession('sec2', 'codex', config())).toBe(first);
        secrets = { GH_TOKEN: 'new-token-1' };
        const second = await acpSessionManager.getOrCreateSession('sec2', 'codex', config());
        expect(second).not.toBe(first);
        expect(disposeAcpProvider).toHaveBeenCalledWith(first, expect.anything());
        expect(lastSpawnEnv().GH_TOKEN).toBe('new-token-1');
        expect(await acpSessionManager.getOrCreateSession('sec2', 'codex', config())).toBe(second);
    });
});

describe("the agent's commands know their conversation (ALMA_THREAD_ID)", () => {
    it('the spawn env carries the thread and the turn file', async () => {
        await acpSessionManager.getOrCreateSession('main-thread', 'codex', config());
        const env = lastSpawnEnv();
        expect(env.ALMA_THREAD_ID).toBe('main-thread');
        expect(env.ALMA_TURN_FILE).toMatch(/alma-acp-turns.+\.json$/);
        expect(turnFiles.writes[0]).toEqual([env.ALMA_TURN_FILE, { threadId: 'main-thread' }]);
    });

    it("a subagent's commands belong to the conversation that asked for it", async () => {
        await acpSessionManager.getOrCreateSession('subagent:task-1', 'codex', { ...config(), requestThreadId: 'parent-thread' });
        expect(lastSpawnEnv().ALMA_THREAD_ID).toBe('parent-thread');
    });

    it('each prompt writes its message id; the end of the turn clears it', async () => {
        const provider = await acpSessionManager.getOrCreateSession('main-thread', 'codex', config());
        const file = lastSpawnEnv().ALMA_TURN_FILE;
        hooks.ctx = { threadId: 'main-thread', messageId: 'msg-1' };
        await (provider.languageModel() as unknown as Streamable).doStream({});
        expect(turnFiles.writes.at(-1)).toEqual([file, { threadId: 'main-thread', messageId: 'msg-1' }]);
        prompts[0].resolve({ stopReason: 'end_turn' });
        await flush();
        expect(turnFiles.writes.at(-1)).toEqual([file, { threadId: 'main-thread' }]);

        hooks.ctx = { threadId: 'main-thread', messageId: 'msg-2' };
        await (provider.languageModel() as unknown as Streamable).doStream({});
        expect(turnFiles.writes.at(-1)).toEqual([file, { threadId: 'main-thread', messageId: 'msg-2' }]);
    });

    it('two conversations, two agents, two turn files', async () => {
        await acpSessionManager.getOrCreateSession('a', 'codex', config());
        const a = lastSpawnEnv();
        await acpSessionManager.getOrCreateSession('b', 'codex', config());
        const b = lastSpawnEnv();
        expect([a.ALMA_THREAD_ID, b.ALMA_THREAD_ID]).toEqual(['a', 'b']);
        expect(a.ALMA_TURN_FILE).not.toBe(b.ALMA_TURN_FILE);
    });

    it('the turn file goes with the session', async () => {
        await acpSessionManager.getOrCreateSession('gone', 'codex', config());
        const file = lastSpawnEnv().ALMA_TURN_FILE;
        await acpSessionManager.cleanupSession('gone');
        expect(turnFiles.removed).toContain(file);
    });
});

describe('stop kills the command the agent is running', () => {
    const ALMA = process.pid;
    const row = (pid: number, ppid: number, comm: string, pgid = ALMA) => ({ pid, ppid, pgid, comm });
    const before = [row(ALMA, 1, 'Alma'), row(200, ALMA, 'npm exec codex-acp'), row(201, 200, 'sh'), row(202, 201, 'codex-acp'), row(203, 202, 'codex', 203)];

    it('Stop kills the shells the agent started this turn, with their group, and nothing older', async () => {
        procs.listProcessesDetailed.mockResolvedValueOnce(before);
        const provider = await acpSessionManager.getOrCreateSession('stop-cmd', 'codex', config());
        const ac = new AbortController();
        await (provider.languageModel() as unknown as Streamable).doStream({ abortSignal: ac.signal });
        await flush();
        procs.listProcessesDetailed.mockResolvedValueOnce([
            ...before,
            row(300, 203, '/usr/bin/sandbox-exec', 300),
            row(301, 300, '/bin/zsh', 300),
            row(302, 301, 'sleep', 300),
        ]);
        ac.abort();
        expect(cancels).toEqual([{ sessionId: 'sess-1' }]);
        await flush();
        await flush();
        expect(procs.killTurnCommands).toHaveBeenCalledOnce();
        const plan = procs.killTurnCommands.mock.calls[0][0] as unknown as { pids: number[]; groups: number[] };
        expect(plan.pids.sort()).toEqual([300, 301, 302]);
        expect(plan.groups).toEqual([300]);
    });

    it('with no baseline (ps unavailable) nothing is killed', async () => {
        const provider = await acpSessionManager.getOrCreateSession('no-ps', 'codex', config());
        const ac = new AbortController();
        await (provider.languageModel() as unknown as Streamable).doStream({ abortSignal: ac.signal });
        ac.abort();
        await flush();
        await flush();
        expect(procs.killTurnCommands).not.toHaveBeenCalled();
    });
});

describe('an agent that cannot start (Discord: tovelo)', () => {
    it("a project folder that is not here is an error, not a spawn that waits", async () => {
        const gone: ACPSessionConfig = { command: 'agy', args: [], cwd: path.join(ROOT, 'not-here'), mcpServers: [] };
        await expect(acpSessionManager.getOrCreateSession('gone', 'agy', gone)).rejects.toThrow(/is not on this computer/);
        expect(createACPProvider).not.toHaveBeenCalledWith(expect.objectContaining({ session: expect.objectContaining({ cwd: gone.cwd }) }));
    });

    it('a failed spawn fails the turn at once and drops the session', async () => {
        const { EventEmitter } = await import('node:events');
        const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
        const stuck = fakeProvider();
        const provider = { ...stuck, model: Object.assign(stuck.model, { agentProcess: child }), initSession: () => new Promise(() => {}) };
        vi.mocked(createACPProvider).mockReturnValueOnce(provider as never);
        await acpSessionManager.getOrCreateSession('spawn', 'agy', config());
        const started = acpSessionManager.startSession('spawn', 'agy');
        child.emit('error', Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT', path: 'agy' }));
        await expect(started).rejects.toThrow(/"agy" was not found/);
        expect(acpSessionManager.getSession('spawn', 'agy')).toBeUndefined();
    });

    it('an agent that is up starts as before', async () => {
        await acpSessionManager.getOrCreateSession('up', 'codex', config());
        await expect(acpSessionManager.startSession('up', 'codex')).resolves.toEqual({});
    });
});

describe('after Alma compacts the thread (Discord: xiaoyumuxi)', () => {
    afterEach(() => acpSessionManager.useCompactionMark(() => ''));

    it('the next turn starts the agent afresh, once; a failed read keeps it', async () => {
        let mark: string | undefined = '';
        acpSessionManager.useCompactionMark(() => mark);
        const first = await acpSessionManager.getOrCreateSession('cmp', 'codex', config());
        expect(await acpSessionManager.getOrCreateSession('cmp', 'codex', config())).toBe(first);
        mark = undefined;
        expect(await acpSessionManager.getOrCreateSession('cmp', 'codex', config())).toBe(first);
        mark = 'cmp--compaction-1';
        const fresh = await acpSessionManager.getOrCreateSession('cmp', 'codex', config());
        expect(fresh).not.toBe(first);
        expect(disposeAcpProvider).toHaveBeenCalledWith(first, expect.anything());
        expect(await acpSessionManager.getOrCreateSession('cmp', 'codex', config())).toBe(fresh);
    });
});

// Discord: xiaoyumuxi — a window in the user's ~/.claude/settings.json beat
// the one set on the model, handed over as a variable only.
describe('the Context Window set on a Claude Code model', () => {
    const lastSession = () => (vi.mocked(createACPProvider).mock.calls.at(-1)![0] as unknown as { session: { _meta?: unknown } }).session;
    const apiProviderEnv = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' } as ACPSessionConfig['apiProviderEnv'];

    it("is in its session's own settings", async () => {
        await acpSessionManager.getOrCreateSession('win', 'claude', { ...config(), command: 'claude-code-acp', apiProviderEnv });
        expect(lastSession()._meta).toMatchObject({ claudeCode: { options: { settings: { autoCompactEnabled: true, env: apiProviderEnv } } } });
    });

    it('is left out when none is set, and for another agent', async () => {
        await acpSessionManager.getOrCreateSession('win2', 'claude', { ...config(), command: 'claude-code-acp' });
        expect(lastSession()).not.toHaveProperty('_meta');
        await acpSessionManager.getOrCreateSession('win3', 'codex', { ...config(), apiProviderEnv });
        expect(lastSession()).not.toHaveProperty('_meta');
    });
});
