import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({
    getOrCreateSession: vi.fn(),
    getSession: vi.fn(),
    setSessionModel: vi.fn(),
    cleanupOtherProvidersForThread: vi.fn(async () => {}),
    cleanupGoSessions: vi.fn(async () => {}),
    startSession: vi.fn(),
    setupSessionUpdateHandler: vi.fn(() => true),
    cleanupSessionForProvider: vi.fn(async () => {}),
}));

const db = vi.hoisted(() => ({
    getThreadById: vi.fn(),
    hasAssistantMessage: vi.fn(),
    updateThread: vi.fn(),
}));

vi.mock('./acp-session-manager', () => ({
    acpSessionManager: session,
    AcpAgentStartError: class AcpAgentStartError extends Error {
        readonly acpAgentSaid = true;
    },
}));
vi.mock('./database-sqlite', () => ({ databaseService: db }));

import { prepareAcpAgentForTurn, type AcpTurnPrepareDeps } from './acp-turn-prepare';
import { AcpAgentStartError } from './acp-session-manager';
import { AgentStages, prepareAgent } from './agent-preparation';

const MODES = ['build', 'guarded', 'plan'];

/** A live ZCode session as the SDK's model exposes it: setModel, session/set_mode, and what the bridge answered. */
function zcode(options: { current?: string; saved?: string } = {}) {
    const raw = {
        sessionId: options.saved ?? 's',
        currentModelId: 'official-bigmodel-coding-plan:GLM-5.4',
        setModel: vi.fn(async (id: string) => {
            raw.currentModelId = id;
        }),
        connection: {
            setSessionMode: vi.fn(async ({ modeId }: { modeId: string }) => {
                raw.sessionResponse.modes.currentModeId = modeId;
            }),
            setSessionConfigOption: vi.fn(),
        },
        sessionResponse: {
            sessionId: options.saved ?? 's',
            modes: { currentModeId: options.current ?? 'build', availableModes: MODES.map(id => ({ id })) },
        } as { sessionId: string; _meta?: { almaRecreatedSessionId: string }; modes: { currentModeId: string; availableModes: { id: string }[] } },
    };
    return raw;
}

function rig(opts: { meta?: Record<string, unknown>; saved?: string; assistantRows?: boolean } = {}) {
    const raw = zcode({ saved: opts.saved });
    session.getOrCreateSession.mockResolvedValue({ languageModel: () => raw });
    session.startSession.mockResolvedValue({});
    session.cleanupSessionForProvider.mockClear();
    db.getThreadById.mockReturnValue({ id: 't', model: 'zcode-acp:official-bigmodel-coding-plan:GLM-5.4', metadata: opts.meta ?? {} });
    db.hasAssistantMessage.mockReturnValue(opts.assistantRows ?? false);
    db.updateThread.mockImplementation((_id: string, patch: Record<string, unknown>) => ({ id: 't', metadata: (patch as { metadata?: unknown }).metadata }));
    const config = { agentContextMode: 'native' as const, savedAgentSession: opts.saved, cwd: '/w', command: 'zcode-acp', args: [], mcpServers: [], compactWindow: 500_000 };
    const deps: AcpTurnPrepareDeps = {
        buildAcpSessionConfig: vi.fn(async () => config),
        recordAcpEffortLevels: vi.fn(),
        onProgress: vi.fn(),
        onThreadUpdated: vi.fn(),
    };
    const provider = { id: 'zcode-acp', type: 'acp', acpCommand: 'zcode-acp', acpArgs: [] } as never;
    const input = { provider, modelId: 'official-bigmodel-coding-plan:GLM-5.4', threadId: 't' };
    const stages = () => vi.mocked(deps.onProgress).mock.calls.map(([progress]) => progress.stage);
    return { raw, deps, input, config, stages };
}

describe('an ACP turn preparation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('brings a resumed session up stage by stage and hands back its model', async () => {
        const { raw, deps, input, stages } = rig({ saved: 's', meta: { agentBinding: { sessionId: 's' }, agentPermission: 'build', agentOptions: MODES } });
        await expect(prepareAcpAgentForTurn(input, deps)).resolves.toBe(raw);
        expect(session.startSession).toHaveBeenCalledExactlyOnceWith('t', 'zcode-acp');
        expect(session.cleanupSessionForProvider).not.toHaveBeenCalled();
        expect(stages()).toEqual(['spawn', 'session', 'model', 'permission', 'verify', 'ready']);
        expect(deps.recordAcpEffortLevels).toHaveBeenCalledWith('zcode-acp', 'official-bigmodel-coding-plan:GLM-5.4', [], false);
        // A resumed, unchanged session writes nothing.
        expect(db.updateThread).not.toHaveBeenCalled();
    });

    it.each([
        { metadata: { agentEffort: null }, writes: 0 },
        { metadata: { agentEffort: 'high' }, writes: 1 },
        { metadata: {}, writes: 1 },
    ])('keeps an explicitly unset Agent level distinct from a legacy fallback: $metadata', async ({ metadata, writes }) => {
        const { raw, deps, input } = rig({ saved: 's', meta: { agentPermission: 'build', agentOptions: MODES, ...metadata } });
        Object.assign(raw.sessionResponse, {
            configOptions: [{ id: 'reasoning_effort', currentValue: '', options: ['', 'low', 'high'].map(value => ({ value })) }],
        });
        raw.connection.setSessionConfigOption.mockResolvedValue({
            configOptions: [{ id: 'reasoning_effort', currentValue: 'high', options: ['', 'low', 'high'].map(value => ({ value })) }],
        });
        await prepareAcpAgentForTurn({ ...input, reasoningEffort: 'medium' }, deps);
        expect(raw.connection.setSessionConfigOption).toHaveBeenCalledTimes(writes);
        if (writes) expect(raw.connection.setSessionConfigOption).toHaveBeenCalledWith({ sessionId: 's', configId: 'reasoning_effort', value: 'high' });
    });

    it('preserves the confirmed live selection from Agent settings on the next turn without resetting the model', async () => {
        const meta = { agentPermission: 'build', agentOptions: MODES, agentEffort: 'high', agentEfforts: ['low', 'high'] };
        const { raw, deps, input, config } = rig({ saved: 's', meta });
        Object.assign(raw, { client: { __almaSessionUpdatePatched: true }, agentProcess: { exitCode: null, signalCode: null, killed: false } });
        const options = (level: string) => [
            { id: 'model', currentValue: input.modelId, options: [{ value: input.modelId }] },
            { id: 'reasoning_effort', currentValue: level, options: ['low', 'high'].map(value => ({ value })) },
        ];
        Object.assign(raw.sessionResponse, { configOptions: options('low') });
        raw.connection.setSessionConfigOption.mockImplementation(async ({ configId, value }) => ({
            configOptions: options(configId === 'model' ? 'low' : value),
        }));
        const current = { activePrompts: 0, handlerSetUp: true, config };
        session.getSession.mockReturnValueOnce(current);
        await prepareAgent({
            raw, config, current, meta, confirm: false, permission: undefined, effort: 'high', model: input.modelId, command: config.command,
            resetting: false, changingAgent: false, start: vi.fn(), verify: vi.fn(), requireBlank: vi.fn(), stages: new AgentStages(),
        });
        raw.connection.setSessionConfigOption.mockClear();
        await expect(prepareAcpAgentForTurn({ ...input, reasoningEffort: 'low' }, deps)).resolves.toBe(raw);
        expect(raw.connection.setSessionConfigOption).not.toHaveBeenCalled();
    });

    it('preserves the case and suffix of a managed model ID', async () => {
        const { raw, deps, input } = rig({ saved: 's', meta: { agentPermission: 'build', agentOptions: MODES } });
        const modelId = 'GLM-5.4 (preview)';
        await prepareAcpAgentForTurn({ ...input, modelId }, deps);
        expect(raw.currentModelId).toBe(modelId);
    });

    it('never remaps a confirmed managed level before rejecting a stale catalog', async () => {
        const { raw, deps, input } = rig({ saved: 's', meta: { agentEffort: 'medium' } });
        Object.assign(raw.sessionResponse, {
            configOptions: [{ id: 'reasoning_effort', currentValue: 'low', options: ['low', 'high'].map(value => ({ value })) }],
        });
        await expect(prepareAcpAgentForTurn(input, deps)).rejects.toMatchObject({ code: 'AGENT_VERIFY_FAILED', retryable: false });
        expect(raw.connection.setSessionConfigOption).not.toHaveBeenCalled();
    });

    it('refuses an ambiguous effort acknowledgement before dispatching a managed turn', async () => {
        const { raw, deps, input } = rig({ saved: 's', meta: { agentEffort: 'high' } });
        Object.assign(raw.sessionResponse, {
            configOptions: [{ id: 'reasoning_effort', currentValue: 'low', options: ['low', 'high'].map(value => ({ value })) }],
        });
        raw.connection.setSessionConfigOption.mockResolvedValue({});
        await expect(prepareAcpAgentForTurn(input, deps)).rejects.toMatchObject({ code: 'AGENT_VERIFY_FAILED', retryable: false });
        expect(db.updateThread).not.toHaveBeenCalled();
    });

    it('writes the binding, with the permission it confirmed, on a first send', async () => {
        const { deps, input } = rig();
        await prepareAcpAgentForTurn(input, deps);
        expect(db.updateThread).toHaveBeenCalledWith(
            't',
            expect.objectContaining({
                metadata: expect.objectContaining({ agentBinding: { providerId: 'zcode-acp', sessionId: 's', cwd: '/w', command: 'zcode-acp' }, agentPermission: 'build' }),
            })
        );
    });

    it('gives up on a start that outlives its budget, stops the half-started agent, and names AGENT_START_TIMEOUT', async () => {
        vi.useFakeTimers();
        const { deps, input, stages } = rig({ saved: 's' });
        session.startSession.mockImplementation(() => new Promise(() => {}));
        const pending = prepareAcpAgentForTurn(input, deps);
        // The expectation is in place before the budget runs out, so the rejection is never unhandled.
        const outcome = expect(pending).rejects.toMatchObject({ code: 'AGENT_START_TIMEOUT', retryable: true, phase: 'prepare' });
        await vi.advanceTimersByTimeAsync(60_001);
        await outcome;
        expect(session.cleanupSessionForProvider).toHaveBeenCalledExactlyOnceWith('t', 'zcode-acp');
        expect(stages()).toEqual(['spawn', 'failed']);
    });

    it("names a start that failed, and that it may be tried again", async () => {
        const { deps, input, stages } = rig();
        session.startSession.mockRejectedValue(new AcpAgentStartError('"zcode-acp" failed to start: EADDRINUSE'));
        await expect(prepareAcpAgentForTurn(input, deps)).rejects.toMatchObject({ code: 'AGENT_START_FAILED', retryable: true, message: '"zcode-acp" failed to start: EADDRINUSE' });
        expect(stages().at(-1)).toBe('failed');
    });

    it('does not restart a live agent that rejected the saved model with invalid params', async () => {
        const { raw, deps, input, stages } = rig({ saved: 's' });
        Object.assign(raw.sessionResponse, {
            configOptions: [{ id: 'model', currentValue: 'previous', options: [{ value: input.modelId }] }],
        });
        const cause = { code: -32602, message: 'Invalid params' };
        raw.connection.setSessionConfigOption.mockRejectedValueOnce(cause);

        await expect(prepareAcpAgentForTurn(input, deps)).rejects.toMatchObject({
            code: 'AGENT_VERIFY_FAILED',
            retryable: false,
            phase: 'prepare',
            cause,
        });
        expect(stages()).toEqual(['spawn', 'session', 'model', 'failed']);
        expect(db.updateThread).not.toHaveBeenCalled();
        expect(session.cleanupSessionForProvider).not.toHaveBeenCalled();
    });

    it('keeps a transient RPC failure during model setup retryable', async () => {
        const { raw, deps, input } = rig({ saved: 's' });
        raw.setModel.mockRejectedValueOnce({ code: -32603, message: 'Internal error' });
        await expect(prepareAcpAgentForTurn(input, deps)).rejects.toMatchObject({ code: 'AGENT_START_FAILED', retryable: true });
    });

    it('preserves session recovery when invalid params came from session load', async () => {
        const { deps, input } = rig({ saved: 's' });
        session.startSession.mockRejectedValueOnce({ code: -32602, message: 'Agent session unavailable' });
        await expect(prepareAcpAgentForTurn(input, deps)).rejects.toMatchObject({ code: 'AGENT_SESSION_LOST', retryable: true });
    });

    it('names a bridge that is not installed, and that no try would change it', async () => {
        const { deps, input } = rig();
        deps.buildAcpSessionConfig = vi.fn(async () => {
            throw new Error('Bundled ZCode ACP bridge is missing');
        });
        await expect(prepareAcpAgentForTurn(input, deps)).rejects.toMatchObject({ code: 'AGENT_BRIDGE_MISSING', retryable: false });
    });

    it("names a live session that is not the thread's, and never tries it again", async () => {
        const { raw, deps, input } = rig({ saved: 's', meta: { agentPermission: 'yolo', agentOptions: [...MODES, 'yolo'] } });
        // The thread saved a mode the live session does not offer and will not take.
        raw.sessionResponse.modes.availableModes = MODES.map(id => ({ id }));
        raw.connection.setSessionMode.mockImplementation(async () => {
            throw new Error('mode rejected');
        });
        await expect(prepareAcpAgentForTurn(input, deps)).rejects.toMatchObject({ code: 'AGENT_VERIFY_FAILED', retryable: false, message: 'Agent permissions changed' });
    });
});

describe('a session the bridge recreated blank', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('never stands in for a conversation the agent already answered', async () => {
        const { raw, deps, input } = rig({ saved: 's', assistantRows: true });
        raw.sessionResponse._meta = { almaRecreatedSessionId: 's' };
        await expect(prepareAcpAgentForTurn(input, deps)).rejects.toMatchObject({ code: 'AGENT_VERIFY_FAILED', message: 'Agent could not resume' });
        expect(raw.connection.setSessionMode).not.toHaveBeenCalled();
    });

    it("takes the thread's permission afresh on a thread the agent never answered, plan included", async () => {
        const { raw, deps, input, stages } = rig({ saved: 's', meta: { agentPermission: 'plan', agentOptions: MODES } });
        raw.sessionResponse._meta = { almaRecreatedSessionId: 's' };
        await expect(prepareAcpAgentForTurn(input, deps)).resolves.toBe(raw);
        expect(raw.connection.setSessionMode).toHaveBeenCalledExactlyOnceWith({ sessionId: 's', modeId: 'plan' });
        expect(stages()).toEqual(['spawn', 'session', 'model', 'permission', 'verify', 'ready']);
    });

    it('is refused when it is not the draft it claims to be', async () => {
        const { raw, deps, input } = rig({ saved: 's', meta: { agentPermission: 'build', agentOptions: ['build', 'yolo'] } });
        raw.sessionResponse._meta = { almaRecreatedSessionId: 's' };
        await expect(prepareAcpAgentForTurn(input, deps)).rejects.toMatchObject({ code: 'AGENT_VERIFY_FAILED', message: 'Unverified ZCode draft' });
        expect(raw.connection.setSessionMode).not.toHaveBeenCalled();
    });
});

describe('a thread on Alma\'s own pipeline (no agent mode)', () => {
    it('still goes on past an agent that did not initialize, as before', async () => {
        const { raw, deps, input, config } = rig();
        deps.buildAcpSessionConfig = vi.fn(async () => ({ ...config, agentContextMode: undefined, savedAgentSession: undefined }));
        session.startSession.mockRejectedValue(new Error('session/load failed'));
        await expect(prepareAcpAgentForTurn(input, deps)).resolves.toBe(raw);
    });
});
