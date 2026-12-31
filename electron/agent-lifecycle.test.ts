import { describe, expect, it, vi } from 'vitest';
import { AcpAgentExitedError, AcpAgentSpawnError } from './acp-startup-error';
import { toPublicGenerationError } from './generation-error';
import {
    AgentLifecycleError,
    AgentPrepareReporter,
    agentInitBudgetMs,
    agentPrepareProgress,
    classifyAgentFailure,
    runWithAgentAttempt,
    toAgentLifecycleError,
    withAgentInitBudget,
} from './agent-lifecycle';

describe('agent failure classification', () => {
    it('names a start that died or never answered, and it may be tried again', () => {
        expect(classifyAgentFailure(new AcpAgentExitedError('zcode-acp', 1, null))).toEqual({ code: 'AGENT_START_FAILED', retryable: true });
        // startSession's own report (acpAgentSaid), whatever the stderr it quotes said.
        expect(classifyAgentFailure(Object.assign(new Error('"zcode-acp" failed to start: Error: Agent permissions changed'), { acpAgentSaid: true }))).toEqual(
            {
                code: 'AGENT_START_FAILED',
                retryable: true,
            }
        );
        expect(classifyAgentFailure(new Error('Timeout: initialize did not respond'))).toEqual({ code: 'AGENT_START_FAILED', retryable: true });
        expect(classifyAgentFailure({ message: 'session/load failed', code: -32603 })).toEqual({ code: 'AGENT_START_FAILED', retryable: true });
    });

    it('names a program that is not there, and no try would change it', () => {
        expect(classifyAgentFailure(new AcpAgentSpawnError('claude', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })))).toEqual({
            code: 'AGENT_BRIDGE_MISSING',
            retryable: false,
        });
        expect(classifyAgentFailure(new Error('"node" could not be started: "x.js" was not found (ENOENT)'))).toEqual({
            code: 'AGENT_BRIDGE_MISSING',
            retryable: false,
        });
        expect(classifyAgentFailure(new Error('Bundled ZCode ACP bridge is missing'))).toEqual({ code: 'AGENT_BRIDGE_MISSING', retryable: false });
    });

    it('names a saved session that could not come back, worth one more try', () => {
        expect(classifyAgentFailure(new Error('Agent cannot resume this conversation'))).toEqual({ code: 'AGENT_SESSION_LOST', retryable: true });
        expect(classifyAgentFailure(new Error('Agent session unavailable'))).toEqual({ code: 'AGENT_SESSION_LOST', retryable: true });
    });

    it('names a live session that is not the one the thread saved, never tried again', () => {
        for (const message of [
            'Agent permissions changed',
            'Agent effort changed',
            'Agent model not confirmed',
            'Agent could not resume',
            'Agent binding changed, create a new conversation',
            'ZCode plan state could not be verified. Select the intended permission again in Agent settings before sending.',
            'Unverified ZCode draft',
        ]) {
            expect(classifyAgentFailure(new Error(message)), message).toEqual({ code: 'AGENT_VERIFY_FAILED', retryable: false });
        }
    });

    it('keeps the contract code of a failure already classified', () => {
        const first = toAgentLifecycleError(new Error('Agent permissions changed'));
        expect(classifyAgentFailure(first)).toEqual({ code: 'AGENT_VERIFY_FAILED', retryable: false });
        expect(toAgentLifecycleError(first)).toBe(first);
    });
});

describe('AgentLifecycleError', () => {
    it('guides the user to an available model without exposing rejected settings in the public error', () => {
        const cause = { code: -32602, message: 'Invalid params', data: { message: 'private model details' } };
        const failure = toAgentLifecycleError(cause, { stage: 'model' });
        expect(failure.detail()).toEqual({ code: 'AGENT_VERIFY_FAILED', phase: 'prepare' });
        const details = toPublicGenerationError(failure);
        expect(details.message).toMatch(/choose an available model in agent settings/i);
        expect(details.message).not.toContain('private model details');
    });

    it("keeps the agent's words for the details and adds the code for the client", () => {
        const cause = new Error('"zcode-acp" failed to start: EADDRINUSE');
        const error = toAgentLifecycleError(cause, { attempts: 3 });
        expect(error).toBeInstanceOf(AgentLifecycleError);
        expect(error.message).toBe(cause.message);
        expect(error.cause).toBe(cause);
        expect(error.detail()).toEqual({ code: 'AGENT_START_FAILED', phase: 'prepare', attempts: 3 });
        expect(error.retryable).toBe(true);
    });

    it('counts the tries once the last one failed, and says so in the contract field', () => {
        const once = toAgentLifecycleError(new Error('Agent cannot resume this conversation'));
        expect(once.detail()).toEqual({ code: 'AGENT_SESSION_LOST', phase: 'prepare' });
        const thrice = once.withAttempts(3);
        expect(thrice.detail()).toEqual({ code: 'AGENT_SESSION_LOST', phase: 'prepare', attempts: 3 });
        expect(once.attempts).toBeUndefined();
    });
});

describe('the agent start budget', () => {
    it('allows a local binary a minute and a downloaded one far longer', () => {
        expect(agentInitBudgetMs('local')).toBe(60_000);
        expect(agentInitBudgetMs('npx')).toBe(360_000);
    });

    it('gives up on a start that outlives it, stops the half-started agent, and says AGENT_START_TIMEOUT', async () => {
        const onExpired = vi.fn();
        // A start that never answers: its promise settles never, and must not be awaited by the test.
        const hanging = new Promise<never>(() => {});
        hanging.catch(() => {});
        await expect(withAgentInitBudget(20, () => hanging, onExpired)).rejects.toMatchObject({ code: 'AGENT_START_TIMEOUT' });
        expect(onExpired).toHaveBeenCalledTimes(1);
    });

    it('lets a start that lands in time through, and leaves the agent alone', async () => {
        const onExpired = vi.fn();
        await expect(withAgentInitBudget(1000, async () => 'ready', onExpired)).resolves.toBe('ready');
        expect(onExpired).not.toHaveBeenCalled();
    });

    it('hands back a start that failed on its own, without the expiry path', async () => {
        const onExpired = vi.fn();
        await expect(
            withAgentInitBudget(
                1000,
                async () => {
                    throw new Error('exited before it was ready');
                },
                onExpired
            )
        ).rejects.toThrow('exited before it was ready');
        expect(onExpired).not.toHaveBeenCalled();
    });
});

describe('agent preparation progress', () => {
    it('carries the stage and the attempt, counting from one', () => {
        expect(agentPrepareProgress('t', 'spawn')).toEqual({ threadId: 't', stage: 'spawn', attempt: 1, maxAttempts: 3 });
        expect(agentPrepareProgress('t', 'verify', 2)).toMatchObject({ stage: 'verify', attempt: 2 });
    });

    it('reports each stage once, and names the attempt it runs under', () => {
        const emit = vi.fn();
        const reporter = new AgentPrepareReporter('t', emit);
        reporter.stage('spawn');
        reporter.stage('spawn');
        reporter.stage('session');
        expect(emit.mock.calls.map(call => call[0].stage)).toEqual(['spawn', 'session']);
        expect(emit.mock.calls.every(call => call[0].attempt === 1)).toBe(true);
        runWithAgentAttempt(3, () => reporter.stage('model'));
        expect(emit.mock.calls.at(-1)?.[0]).toMatchObject({ stage: 'model', attempt: 3 });
        expect(reporter.current).toBe('model');
    });
});
