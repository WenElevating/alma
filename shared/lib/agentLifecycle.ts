/**
 * Agent lifecycle contract (the backend and every client).
 *
 * Before a turn's input can go to an ACP agent (Claude Code, Codex, ZCode…)
 * the agent is prepared: its process is spawned and initialized, its session
 * loaded or created, its model, effort and permission confirmed. A failure in
 * that preparation used to reach the screen as the server's own message ("Agent
 * permissions changed", a hard-coded Chinese sentence), with the thread left
 * "generating" and no way forward. This module is the one place that names the
 * stages and the failures, so the server reports each one once and a client
 * words and acts on it in its own language.
 *
 * A failure's `retryable` is about the input: a preparation that failed never
 * sent it, so the turn may start over (a native agent's input is sent once,
 * but only once it is sent at all).
 *
 * Mirrors: desktop-native/internal/app/agent_error_codes.go (a test reads this
 * file to keep that table complete).
 */

export const AGENT_ERROR_CODES = [
    /** The process could not be spawned or initialized (a crash, a dropped pipe, a bad answer). */
    'AGENT_START_FAILED',
    /** The preparation outlived its budget and was stopped. */
    'AGENT_START_TIMEOUT',
    /** The saved agent session could not be resumed. */
    'AGENT_SESSION_LOST',
    /** The live session disagrees with the binding the thread saved (permission, effort, model). */
    'AGENT_VERIFY_FAILED',
    /** The agent's bridge or CLI is not installed on this computer. */
    'AGENT_BRIDGE_MISSING',
    /** The thread has no usable agent for this turn (not bound, provider gone, model changed). */
    'AGENT_NOT_CONFIGURED',
    /** A goal was started from a phone, where goals are off. */
    'GOAL_DISABLED_ON_MOBILE',
] as const;

export type AgentErrorCode = (typeof AGENT_ERROR_CODES)[number];

export function isAgentErrorCode(value: unknown): value is AgentErrorCode {
    return typeof value === 'string' && (AGENT_ERROR_CODES as readonly string[]).includes(value);
}

/** The failures a turn may start over from: the input was never dispatched. */
const RETRYABLE_AGENT_ERROR_CODES: ReadonlySet<string> = new Set(['AGENT_START_FAILED', 'AGENT_START_TIMEOUT', 'AGENT_SESSION_LOST']);

export function isAgentRetryableCode(code: unknown): boolean {
    return typeof code === 'string' && RETRYABLE_AGENT_ERROR_CODES.has(code);
}

/**
 * `agent_prepare_progress`: the typing row's words while the agent is
 * prepared, in place of a generic "Thinking...". `attempt` counts from 1;
 * `ready` and `failed` end the stage.
 */
export const AGENT_PREPARE_STAGES = ['spawn', 'initialize', 'session', 'model', 'permission', 'verify', 'ready', 'retry', 'failed'] as const;

export type AgentPrepareStage = (typeof AGENT_PREPARE_STAGES)[number];

export interface AgentPrepareProgress {
    threadId: string;
    stage: AgentPrepareStage;
    attempt: number;
    maxAttempts: number;
    message?: string;
}

/** How many times a turn's agent preparation is tried before the failure is shown. */
export const AGENT_START_MAX_ATTEMPTS = 3;

/** The wait before the next try, after the first and the second failure. */
export const AGENT_START_BACKOFF_MS: readonly number[] = [1_000, 4_000];

/** Added at random to each wait, so threads cut off by one quit do not all restart their agents together. */
export const AGENT_START_JITTER_MS = 500;

/**
 * The wait after `failedAttempt` (counted from 1). Past the last try there is
 * no wait to speak of, so the last one is repeated.
 */
export function agentStartRetryDelayMs(failedAttempt: number, random: () => number = Math.random): number {
    const index = Math.min(Math.max(failedAttempt, 1), AGENT_START_BACKOFF_MS.length) - 1;
    return Math.round(AGENT_START_BACKOFF_MS[index] + Math.max(0, Math.min(random(), 1)) * AGENT_START_JITTER_MS);
}

/**
 * `generation_error.agent` when the failure was an agent's: its contract code
 * beside the text. (Never `code`: that field is a provider's own error code.)
 */
export interface AgentErrorDetail {
    code: AgentErrorCode;
    /** Where it failed: before the input left (`prepare`) or after (`turn`). */
    phase: 'prepare' | 'turn';
    attempts?: number;
}
