/**
 * What a tool part becomes when a turn ends while it never reported a result.
 *
 * Three places used to "settle" such a part by marking it output-available with
 * `output: ''`: the end of the ACP stream, the post-generation safety net and the
 * subagent executor. That turned "Alma never received this tool's result" into
 * "this tool ran and printed nothing" — a user looking at eleven Bash calls with
 * empty output cannot tell whether any of them ran. A part with no result is
 * settled as what it is: either the result Alma did receive through a side
 * channel, or an explicit error saying no result was recorded.
 */

import { isDeepStrictEqual } from 'node:util';

export const NO_TOOL_RESULT_RECORDED = 'No result was recorded for this tool call (the turn ended before its output reached Alma).';

/** A stream result and an ACP notification can carry the same completion.
 * Compare just the affected part before rewriting and broadcasting a large
 * row. Late parentage, async launches and error corrections must still flow. */
export function isRepeatedAcpCompletion(
    part: Record<string, unknown>,
    update: { status: string; isError: boolean; output: unknown; parentToolCallId?: string; asyncAgentLaunched?: boolean }
): boolean {
    return (
        update.status === 'completed' &&
        !update.isError &&
        part.state === 'output-available' &&
        !part.errorText &&
        (!update.parentToolCallId || update.parentToolCallId === part.parentToolCallId) &&
        (!update.asyncAgentLaunched || part.asyncAgentLaunched === true) &&
        isDeepStrictEqual(part.output, update.output)
    );
}

// The SDK reports a missing wrapper before the agent sends the real result.
// A missing ordinary tool, a failed command and a denial are real failures.
export function isAcpRegistrationError(text: unknown): boolean {
    return typeof text === 'string' && /^(?:AI_NoSuchToolError: )?Model tried to call unavailable tool 'acp\.acp_provider_agent_dynamic_tool'\./.test(text);
}

export function keepAcpToolFailure(state: unknown, errorText: unknown): boolean {
    return state === 'permission-denied' || (state === 'output-error' && errorText !== NO_TOOL_RESULT_RECORDED && !isAcpRegistrationError(errorText));
}

type SideChannelResult = { output: unknown; isError: boolean; denied?: boolean; approvalDecision?: unknown };
type SideChannelEntry = { threadId: string; result: SideChannelResult; seq: number };

// ACP agents (Claude Code, Codex) run their tools themselves and may report the
// result only through a `tool_call_update` session notification, not through the
// stream. That handler writes the result into the stored message, but the stream
// keeps its own copy of every tool part and rewrites the row from it on each
// yield, so the stored result was overwritten by the stream's still-running part
// and the end-of-stream fixup then filled in `''`. The stream reads results from
// here instead, so the one it persists is the one the agent reported.
const MAX_SIDE_CHANNEL_RESULTS = 2_000;
let sideChannelSeq = 0;
const sideChannelResults = new Map<string, SideChannelEntry>();

// Agents often count calls from "1" independently. Keep the global memory
// bound, but address entries by an unambiguous (thread, call) pair.
function sideKey(threadId: string, toolCallId: string): string {
    return JSON.stringify([threadId, toolCallId]);
}

function baseToolCallId(toolCallId: string): string {
    return toolCallId.replace(/_dup_\d+$/, '');
}

export function getSideChannelSeq(): number {
    return sideChannelSeq;
}

export function recordSideChannelToolResult(threadId: string, toolCallId: string, result: SideChannelResult): boolean {
    if (!toolCallId) return false;
    const key = sideKey(threadId, toolCallId);
    const previous = sideChannelResults.get(key)?.result;
    // A provider can report failed/completed immediately after a denial,
    // before either the DB or the next stream snapshot has seen the decision.
    if (previous?.denied || (previous?.isError && !result.isError)) return false;
    sideChannelSeq++;
    sideChannelResults.delete(key);
    sideChannelResults.set(key, { threadId, result, seq: sideChannelSeq });
    while (sideChannelResults.size > MAX_SIDE_CHANNEL_RESULTS) {
        const oldest = sideChannelResults.keys().next().value;
        if (oldest === undefined) break;
        sideChannelResults.delete(oldest);
    }
    return true;
}

export function deleteSideChannelToolResult(threadId: string, toolCallId: string): void {
    if (!toolCallId) return;
    sideChannelResults.delete(sideKey(threadId, toolCallId));
    const base = baseToolCallId(toolCallId);
    if (base !== toolCallId) {
        sideChannelResults.delete(sideKey(threadId, base));
    }
}

export function getSideChannelToolResult(threadId: string, toolCallId: string, minSeq = 0): SideChannelResult | undefined {
    const exact = sideChannelResults.get(sideKey(threadId, toolCallId));
    if (exact && exact.seq > minSeq) return exact.result;
    const base = baseToolCallId(toolCallId);
    if (base !== toolCallId) {
        const baseEntry = sideChannelResults.get(sideKey(threadId, base));
        if (baseEntry && baseEntry.seq > minSeq) return baseEntry.result;
    }
    return undefined;
}

export function clearSideChannelToolResults(threadId: string): void {
    for (const [key, entry] of sideChannelResults) {
        if (entry.threadId === threadId) sideChannelResults.delete(key);
    }
}

export function isUnfinishedToolState(state: unknown): boolean {
    return state === 'input-streaming' || state === 'input-available';
}

function hasOutput(output: unknown): boolean {
    return output !== undefined && output !== null && output !== '';
}

/**
 * Settle a tool part whose turn has ended. Parts that already reached a terminal
 * (or approval) state are returned unchanged. An unfinished part takes the
 * side-channel result when one is known, keeps an output it already carries,
 * and otherwise becomes an output-error naming the missing result. Only
 * missing-result and ACP registration diagnostics can yield to a late result.
 */
export function settleUnfinishedToolPart<T extends Record<string, unknown>>(part: T, sideChannel?: SideChannelResult): T {
    const provisional = sideChannel && part.state === 'output-error' && !keepAcpToolFailure(part.state, part.errorText);
    if (!isUnfinishedToolState(part.state) && !provisional) return part;

    if (sideChannel) {
        if (sideChannel.denied) {
            const reason = typeof sideChannel.output === 'string' ? sideChannel.output : 'Permission denied';
            return { ...part, state: 'permission-denied', errorText: `Permission denied (${reason})`, approvalDecision: sideChannel.approvalDecision };
        }
        if (sideChannel.isError) {
            const errorText = typeof sideChannel.output === 'string' && sideChannel.output ? sideChannel.output : 'Tool execution failed';
            return { ...part, state: 'output-error', errorText };
        }
        const settled = { ...part, state: 'output-available', output: sideChannel.output ?? '' };
        delete settled.errorText;
        return settled;
    }

    if (hasOutput(part.output)) {
        return { ...part, state: 'output-available' };
    }

    const { output: _dropped, ...rest } = part;
    void _dropped;
    return { ...rest, state: 'output-error', errorText: NO_TOOL_RESULT_RECORDED } as unknown as T;
}
