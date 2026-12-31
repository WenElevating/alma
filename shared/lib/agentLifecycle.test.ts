import { describe, expect, it } from 'vitest';
import {
    AGENT_ERROR_CODES,
    AGENT_PREPARE_STAGES,
    AGENT_START_BACKOFF_MS,
    AGENT_START_MAX_ATTEMPTS,
    agentStartRetryDelayMs,
    isAgentErrorCode,
    isAgentRetryableCode,
} from './agentLifecycle';

describe('agent lifecycle contract', () => {
    it('names every failure once, in upper snake case', () => {
        expect(new Set(AGENT_ERROR_CODES).size).toBe(AGENT_ERROR_CODES.length);
        for (const code of AGENT_ERROR_CODES) expect(code).toMatch(/^[A-Z]+(_[A-Z]+)+$/);
        expect(AGENT_ERROR_CODES).toContain('AGENT_NOT_CONFIGURED');
    });

    it('ends its preparation stages in ready or failed', () => {
        expect(AGENT_PREPARE_STAGES.at(-1)).toBe('failed');
        expect(AGENT_PREPARE_STAGES).toContain('ready');
        expect(AGENT_PREPARE_STAGES).toContain('retry');
    });

    it('retries only the failures that never sent the input', () => {
        expect(AGENT_ERROR_CODES.filter(isAgentRetryableCode)).toEqual(['AGENT_START_FAILED', 'AGENT_START_TIMEOUT', 'AGENT_SESSION_LOST']);
        expect(isAgentRetryableCode('AGENT_VERIFY_FAILED')).toBe(false);
        expect(isAgentRetryableCode('AGENT_BRIDGE_MISSING')).toBe(false);
        expect(isAgentRetryableCode(undefined)).toBe(false);
    });

    it('checks a code it does not know', () => {
        expect(isAgentErrorCode('AGENT_START_FAILED')).toBe(true);
        expect(isAgentErrorCode('SESSION_LOST')).toBe(false);
        expect(isAgentErrorCode(null)).toBe(false);
    });

    it('waits a growing, jittered time between tries, one backoff fewer than tries', () => {
        expect(AGENT_START_BACKOFF_MS.length).toBe(AGENT_START_MAX_ATTEMPTS - 1);
        expect(agentStartRetryDelayMs(1, () => 0)).toBe(1_000);
        expect(agentStartRetryDelayMs(2, () => 1)).toBe(4_500);
        // Past the last backoff the last wait repeats, never a shorter one.
        expect(agentStartRetryDelayMs(5, () => 0)).toBe(4_000);
        expect(agentStartRetryDelayMs(0, () => 0)).toBe(1_000);
        // A random outside [0, 1] cannot shorten or widen the wait.
        expect(agentStartRetryDelayMs(1, () => -3)).toBe(1_000);
        expect(agentStartRetryDelayMs(1, () => 9)).toBe(1_500);
    });
});
