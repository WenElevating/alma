/**
 * An ACP agent's preparation for a turn, as one lifecycle. The contract
 * (shared/lib/agentLifecycle.ts) names the stages and the failures; this
 * module classifies what the agent and the SDK throw into them, bounds the
 * preparation in time, and says whether the turn may start over.
 *
 * A preparation that failed never sent the turn's input, so it is safe to
 * try again, on a native agent too (whose input goes out exactly once): the
 * loop in server.ts asks `nativeInputDispatched` before it decides.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
    AGENT_START_MAX_ATTEMPTS,
    agentStartRetryDelayMs,
    isAgentRetryableCode,
    type AgentErrorCode,
    type AgentPrepareProgress,
    type AgentPrepareStage,
} from '../shared/lib/agentLifecycle';
import { AcpAgentExitedError, AcpAgentSpawnError, acpErrorMessage } from './acp-startup-error';
import { acpInitTimeoutMs, type AcpLauncher } from './acp-launch';
import { isAcpInvalidParams } from './acp-session-model';

/** Where the turn stopped: before its input left, or after. */
export type AgentFailurePhase = 'prepare' | 'turn';

/**
 * An agent's failure with its contract code. `generation_error` carries the
 * code beside the text, so a client words it and offers the right action
 * instead of showing the server's own sentence.
 */
export class AgentLifecycleError extends Error {
    /** 'prepare' when the input never left, 'turn' once it did. */
    readonly phase: AgentFailurePhase;
    /** How many preparations were tried, once the last one failed. */
    readonly attempts: number | undefined;

    constructor(
        readonly code: AgentErrorCode,
        message: string,
        options: { cause?: unknown; phase?: AgentFailurePhase; attempts?: number } = {}
    ) {
        super(message);
        this.name = 'AgentLifecycleError';
        this.cause = options.cause;
        this.phase = options.phase ?? 'prepare';
        this.attempts = options.attempts;
    }

    /** Whether another try is allowed: a retryable code, and not past the last try. */
    get retryable(): boolean {
        return isAgentRetryableCode(this.code);
    }

    /** The same failure, noting it was tried `attempts` times. */
    withAttempts(attempts: number): AgentLifecycleError {
        return new AgentLifecycleError(this.code, this.message, { cause: this.cause, phase: this.phase, attempts });
    }

    /** The `generation_error.agent` object for this failure. */
    detail(): { code: AgentErrorCode; phase: AgentFailurePhase; attempts?: number } {
        return { code: this.code, phase: this.phase, ...(this.attempts !== undefined ? { attempts: this.attempts } : {}) };
    }
}

/** The agent's program or bridge is not on this computer: no try would change it. */
const BRIDGE_MISSING = /bridge is missing|bridge or CLI entry missing|was not found|could not be started/iu;

/** The saved session could not be brought back. */
const SESSION_LOST = /Agent cannot resume this conversation|Agent session unavailable/iu;

/** The live session is not the one the thread saved. */
const VERIFY_FAILED =
    /Agent binding changed|Agent model not confirmed|Agent could not resume|Agent permissions changed|Agent effort changed|plan state could not be verified|Unverified ZCode draft|Live Agent settings changed|Model mismatch|Effort mismatch|Permission (?:mismatch|not confirmed|unavailable|changed)|Agent busy/iu;

/**
 * What went wrong, by what was said. A spawn whose program is missing is the
 * one start failure a retry cannot fix; an error nobody worded before is a
 * start failure, bounded like the rest (the turn's input has not left).
 */
export function classifyAgentFailure(error: unknown, stage?: AgentPrepareStage): { code: AgentErrorCode; retryable: boolean; message?: string } {
    if (error instanceof AgentLifecycleError) return { code: error.code, retryable: error.retryable };
    if (stage === 'model' && isAcpInvalidParams(error)) {
        return {
            code: 'AGENT_VERIFY_FAILED',
            retryable: false,
            message: 'The agent rejected the selected model. Choose an available model in Agent settings, then retry.',
        };
    }
    const message = acpErrorMessage(error);
    if (error instanceof AcpAgentSpawnError || BRIDGE_MISSING.test(message)) return { code: 'AGENT_BRIDGE_MISSING', retryable: false };
    // What startSession reports of a process that died or never answered, whatever
    // its stderr said (AcpAgentStartError, known by acpAgentSaid).
    if ((error as { acpAgentSaid?: unknown } | null)?.acpAgentSaid === true) return { code: 'AGENT_START_FAILED', retryable: true };
    if (error instanceof AcpAgentExitedError) return { code: 'AGENT_START_FAILED', retryable: true };
    if (VERIFY_FAILED.test(message)) return { code: 'AGENT_VERIFY_FAILED', retryable: false };
    if (SESSION_LOST.test(message)) return { code: 'AGENT_SESSION_LOST', retryable: true };
    return { code: 'AGENT_START_FAILED', retryable: true };
}

/** The failure as the contract's error, with its own words kept for the details. */
export function toAgentLifecycleError(
    error: unknown,
    options: { phase?: AgentFailurePhase; attempts?: number; stage?: AgentPrepareStage } = {}
): AgentLifecycleError {
    if (error instanceof AgentLifecycleError) return options.attempts === undefined ? error : error.withAttempts(options.attempts);
    const { code, message } = classifyAgentFailure(error, options.stage);
    return new AgentLifecycleError(code, message ?? acpErrorMessage(error), { cause: error, phase: options.phase, attempts: options.attempts });
}

/** What the last tries cost, for the error's text: "after 3 attempts". */
export function describeAgentAttempts(attempts: number | undefined): string {
    return attempts && attempts > 1 ? ` after ${attempts} attempts` : '';
}

/**
 * How long a turn waits for its agent to become ready. The SDK's own request
 * timeout is the floor; a bridge that loads a CLI and starts an app-server
 * (ZCode) takes longer than a bare binary, so the budget is a multiple of the
 * one model discovery allows.
 */
export function agentInitBudgetMs(launcher: AcpLauncher): number {
    return acpInitTimeoutMs(launcher) * 4;
}

/**
 * Runs the agent's start under a budget. Past it the start is given up on:
 * `onExpired` disposes the half-started process tree, and the failure is
 * AGENT_START_TIMEOUT. The start's own promise is left to settle unseen (it
 * rejects once the tree is gone).
 */
export async function withAgentInitBudget<T>(budgetMs: number, run: () => Promise<T>, onExpired: () => Promise<void> | void): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(
            () => reject(new AgentLifecycleError('AGENT_START_TIMEOUT', `The agent did not become ready within ${Math.round(budgetMs / 1000)}s`)),
            budgetMs
        );
        timer.unref?.();
    });
    const started = run();
    started.catch(() => {});
    try {
        return await Promise.race([started, expired]);
    } catch (error) {
        if (error instanceof AgentLifecycleError && error.code === 'AGENT_START_TIMEOUT') await onExpired();
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

/** The `agent_prepare_progress` frame for a stage. */
export function agentPrepareProgress(threadId: string, stage: AgentPrepareStage, attempt = 1, maxAttempts = AGENT_START_MAX_ATTEMPTS): AgentPrepareProgress {
    return { threadId, stage, attempt, maxAttempts };
}

const currentAttempt = new AsyncLocalStorage<number>();

/** Which preparation of the turn this is, counted from 1 inside `run`. */
export function runWithAgentAttempt<T>(attempt: number, run: () => T): T {
    return currentAttempt.run(attempt, run);
}

/** The current preparation's number, 1 when none was named. */
export function agentAttempt(): number {
    return currentAttempt.getStore() ?? 1;
}

/** The wait before the next try, after `failedAttempt` failed. */
export function nextAgentAttemptDelayMs(failedAttempt: number): number {
    return agentStartRetryDelayMs(failedAttempt);
}

/**
 * A reporter that names each stage once per preparation and keeps the last
 * one, so `ready` and `failed` can clear it on the client whatever came between.
 */
export class AgentPrepareReporter {
    private last: AgentPrepareStage | undefined;
    constructor(
        private readonly threadId: string,
        private readonly emit: (progress: AgentPrepareProgress) => void
    ) {}

    stage(stage: AgentPrepareStage): void {
        if (this.last === stage) return;
        this.last = stage;
        this.emit(agentPrepareProgress(this.threadId, stage, agentAttempt()));
    }

    /** The stage the preparation was in when it failed, for the log. */
    get current(): AgentPrepareStage | undefined {
        return this.last;
    }
}
