import { beforeEach, describe, expect, it } from 'vitest';
import {
    NO_TOOL_RESULT_RECORDED,
    clearSideChannelToolResults,
    deleteSideChannelToolResult,
    getSideChannelSeq,
    getSideChannelToolResult,
    isRepeatedAcpCompletion,
    recordSideChannelToolResult,
    settleUnfinishedToolPart,
} from './toolPartSettlement';

describe('settleUnfinishedToolPart', () => {
    it('skips only identical, settled broadcasts and still delivers fixes and new subagent links', () => {
        const part = { state: 'output-available', output: [{ text: 'ok' }] };
        const done = { status: 'completed', output: [{ text: 'ok' }], isError: false };
        expect(isRepeatedAcpCompletion(part, done)).toBe(true);
        expect(isRepeatedAcpCompletion(part, { ...done, output: [{ text: 'changed' }] })).toBe(false);
        expect(isRepeatedAcpCompletion(part, { ...done, asyncAgentLaunched: true })).toBe(false);
        expect(isRepeatedAcpCompletion(part, { ...done, parentToolCallId: 'parent' })).toBe(false);
        expect(isRepeatedAcpCompletion({ ...part, errorText: 'stale' }, done)).toBe(false);
        expect(isRepeatedAcpCompletion(part, { ...done, status: 'failed', isError: true })).toBe(false);
        expect(isRepeatedAcpCompletion({ ...part, state: 'input-available' }, done)).toBe(false);
    });

    beforeEach(() => {
        for (const thread of ['test', 'A', 'B']) clearSideChannelToolResults(thread);
    });

    it('isolates overlapping sessions even when their agents use identical raw call IDs', () => {
        const fence = getSideChannelSeq();
        const denial = { output: 'private denial', isError: true, denied: true, approvalDecision: { action: 'deny' } };
        recordSideChannelToolResult('A', '1', denial);
        expect(getSideChannelToolResult('B', '1_dup_1', fence)).toBeUndefined();
        recordSideChannelToolResult('B', '1', { output: 'in B', isError: false });
        expect(getSideChannelToolResult('A', '1_dup_1', fence)).toEqual(denial);
        expect(getSideChannelToolResult('B', '1', fence)?.output).toBe('in B');
        clearSideChannelToolResults('A');
        expect(getSideChannelToolResult('B', '1_dup_1', fence)?.output).toBe('in B');
    });

    it('retains a denial through consecutive notifications, then accepts the same ID in a new attempt', () => {
        const denial = { output: 'refused', isError: true, denied: true, approvalDecision: { action: 'deny' } };
        recordSideChannelToolResult('A', '1', denial);
        recordSideChannelToolResult('A', '1', { output: 'late failure', isError: true });
        recordSideChannelToolResult('A', '1', { output: 'late result', isError: false });
        expect(getSideChannelToolResult('A', '1', 0)).toEqual(denial);
        const next = getSideChannelSeq();
        clearSideChannelToolResults('A');
        recordSideChannelToolResult('A', '1', { output: 'fresh', isError: false });
        expect(getSideChannelToolResult('A', '1_dup_2', next)?.output).toBe('fresh');
    });

    // Field report: eleven Bash parts in one message, output-available with
    // output "" — the end-of-turn fixups turned "no result arrived" into "ran
    // and printed nothing", so the user could not tell whether anything ran.
    it.each(['input-available', 'input-streaming'])('never settles a part with no result as an empty success (%s)', state => {
        const part: Record<string, unknown> = { type: 'tool-Bash', toolCallId: 'call_1', state, input: { command: 'ls' } };
        const settled = settleUnfinishedToolPart(part);
        expect(settled.state).toBe('output-error');
        expect(settled.errorText).toBe(NO_TOOL_RESULT_RECORDED);
        expect('output' in settled).toBe(false);
        expect(settled.input).toEqual({ command: 'ls' });
    });

    it('treats an empty-string output as no result', () => {
        const settled = settleUnfinishedToolPart({ type: 'tool-Skill', toolCallId: 'c', state: 'input-available', output: '' });
        expect(settled.state).toBe('output-error');
    });

    it('takes the result an ACP agent reported through tool_call_update', () => {
        recordSideChannelToolResult('test', 'toolu_1', { output: { stdout: 'hello', exitCode: 0 }, isError: false });
        const side = getSideChannelToolResult('test', 'toolu_1');
        const settled = settleUnfinishedToolPart({ type: 'tool-Bash', toolCallId: 'toolu_1', state: 'input-available' }, side);
        expect(settled).toMatchObject({ state: 'output-available', output: { stdout: 'hello', exitCode: 0 } });
    });

    it('maps a failed side-channel result to output-error with its text', () => {
        const settled = settleUnfinishedToolPart({ state: 'input-available' }, { output: 'permission refused', isError: true });
        expect(settled).toMatchObject({ state: 'output-error', errorText: 'permission refused' });
    });

    it('keeps a denial and its audit record when the provider sends no stream result', () => {
        const approvalDecision = { action: 'deny' as const, decidedAt: 17 };
        const side = { isError: true, output: 'not permitted', denied: true, approvalDecision };
        const part = settleUnfinishedToolPart({ state: 'input-available' }, side);
        expect(part).toMatchObject({ state: 'permission-denied', errorText: 'Permission denied (not permitted)', approvalDecision });
        expect(settleUnfinishedToolPart(part, { output: 'late', isError: false })).toBe(part);
    });

    it('replaces only an ACP registration error with the agent’s definitive result', () => {
        const errorText = "AI_NoSuchToolError: Model tried to call unavailable tool 'acp.acp_provider_agent_dynamic_tool'. No tools are available.";
        const part = { state: 'output-error', errorText };
        expect(settleUnfinishedToolPart(part)).toBe(part);
        expect(settleUnfinishedToolPart(part, { output: 'done', isError: false })).toEqual({ state: 'output-available', output: 'done' });
        expect(settleUnfinishedToolPart(part, { output: 'exit 1', isError: true })).toEqual({ state: 'output-error', errorText: 'exit 1' });
        for (const actual of [
            { state: 'permission-denied', errorText },
            { state: 'output-error', errorText: 'denied' },
            { state: 'output-error', errorText: errorText.replace('acp.acp_provider_agent_dynamic_tool', 'Read') },
        ]) {
            expect(settleUnfinishedToolPart(actual, { output: 'late', isError: false })).toBe(actual);
        }
    });

    it('finds a side-channel result for a deduplicated stream id', () => {
        recordSideChannelToolResult('test', 'toolu_2', { output: 'x', isError: false });
        expect(getSideChannelToolResult('test', 'toolu_2_dup_3')).toEqual({ output: 'x', isError: false });
    });

    it('keeps an output the part already carries', () => {
        const settled = settleUnfinishedToolPart({ state: 'input-available', output: 'partial' });
        expect(settled).toEqual({ state: 'output-available', output: 'partial' });
    });

    it('leaves settled and approval parts alone', () => {
        for (const state of ['output-available', 'output-error', 'approval-requested', 'permission-denied']) {
            const part = { state, output: '' };
            expect(settleUnfinishedToolPart(part)).toBe(part);
        }
    });

    it('bounds the side-channel store', () => {
        for (let i = 0; i < 2_100; i++) recordSideChannelToolResult('test', `id_${i}`, { output: i, isError: false });
        expect(getSideChannelToolResult('test', 'id_0')).toBeUndefined();
        expect(getSideChannelToolResult('test', 'id_2099')).toEqual({ output: 2099, isError: false });
    });

    it('filters stale cached results by minSeq and supports deletion of reused tool call ids', () => {
        const beforeSeq = getSideChannelSeq();
        recordSideChannelToolResult('test', 'reused_1', { output: 'first', isError: false });
        const afterFirst = getSideChannelSeq();
        expect(afterFirst).toBeGreaterThan(beforeSeq);

        // Entries recorded at or before minSeq are ignored for both exact and _dup_N ids.
        expect(getSideChannelToolResult('test', 'reused_1', afterFirst)).toBeUndefined();
        expect(getSideChannelToolResult('test', 'reused_1_dup_1', afterFirst)).toBeUndefined();
        expect(getSideChannelToolResult('test', 'reused_1_dup_1', afterFirst - 1)).toEqual({ output: 'first', isError: false });

        // A newer write advances seq and becomes visible past the fence.
        recordSideChannelToolResult('test', 'reused_1', { output: 'second', isError: false });
        expect(getSideChannelToolResult('test', 'reused_1_dup_1', afterFirst)).toEqual({ output: 'second', isError: false });

        // deleteSideChannelToolResult removes both the suffixed key and its base key.
        recordSideChannelToolResult('test', 'reused_2', { output: 'base', isError: false });
        recordSideChannelToolResult('test', 'reused_2_dup_1', { output: 'dup', isError: false });
        deleteSideChannelToolResult('test', 'reused_2_dup_1');
        expect(getSideChannelToolResult('test', 'reused_2')).toBeUndefined();
        expect(getSideChannelToolResult('test', 'reused_2_dup_1')).toBeUndefined();

        // clearSideChannelToolResults drops entries without resetting the monotonic sequence.
        const beforeClear = getSideChannelSeq();
        clearSideChannelToolResults('test');
        expect(getSideChannelSeq()).toBe(beforeClear);
        expect(getSideChannelToolResult('test', 'reused_1')).toBeUndefined();
    });
});
