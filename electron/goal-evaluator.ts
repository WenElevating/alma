/**
 * Who judges a goal.
 *
 * A goal is the work of the thread that pursues it, and the thread is judged
 * by the model that thread runs on. For a thread on an ACP agent (Claude Code,
 * Codex, ZCode…) that is the agent's own model, asked in a session of its own
 * (the summariser's: acp-summary-model.ts — started for the call, stopped after
 * it, empty of the conversation it judges). The small "tool model" every other
 * thread is judged by excludes ACP providers (tool-model.ts), so on a computer
 * with only agents there was no judge at all and every goal paused, after its
 * retries, as "Evaluator unavailable".
 */
import { agentMode } from './agent-context';
import { parseModelString } from './model-utils';

export type GoalEvaluatorSource = 'agent' | 'tool-model';

export interface GoalEvaluator {
    /** providerId:modelId, as the thread's model is written. */
    model: string;
    providerId: string;
    modelId: string;
    source: GoalEvaluatorSource;
}

/**
 * The judge for a thread's goal: its own agent's model when the thread is on
 * an agent, else the effective tool model. null when there is none: the goal
 * is then "unavailable", and decideAfterTurn retries and pauses it.
 */
export function resolveGoalEvaluator(
    thread: { model?: string | null; metadata?: unknown } | null | undefined,
    toolModel: string | null | undefined
): GoalEvaluator | null {
    const own = agentMode(thread?.metadata) ? parseModelString(thread?.model ?? '') : null;
    if (own) return evaluatorOf(own, 'agent');
    const tool = toolModel ? parseModelString(toolModel) : null;
    return tool ? evaluatorOf(tool, 'tool-model') : null;
}

function evaluatorOf(parsed: { providerId: string; modelId: string }, source: GoalEvaluatorSource): GoalEvaluator {
    return { model: `${parsed.providerId}:${parsed.modelId}`, providerId: parsed.providerId, modelId: parsed.modelId, source };
}

/** How long a judge may take: it reads a transcript tail and answers one line. */
export const GOAL_JUDGE_TIMEOUT_MS = 90_000;

/**
 * Asks the judge and gives up after GOAL_JUDGE_TIMEOUT_MS: an agent that
 * never answers is no reason to hold the thread's evaluation open.
 */
export async function askGoalJudge(answer: () => Promise<string>): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`The judge did not answer within ${Math.round(GOAL_JUDGE_TIMEOUT_MS / 1000)}s`)), GOAL_JUDGE_TIMEOUT_MS);
        timer.unref?.();
    });
    const started = answer();
    // Asked once; a late failure after the timeout is not an unhandled rejection.
    started.catch(() => {});
    try {
        return await Promise.race([started, expired]);
    } finally {
        clearTimeout(timer);
    }
}
