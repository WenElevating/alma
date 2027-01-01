import { describe, expect, it, vi } from 'vitest';
import { compactCapability, nativeStatus, runLiveCompact } from './agent-native-compact';

const binding = { command: 'codex-acp', sessionId: 's', providerId: 'p', cwd: '/w' };
const tool = { title: 'Compact conversation', toolCallId: 'turn-item' };
const start = { ...tool, sessionUpdate: 'tool_call', kind: 'think', status: 'in_progress' };
const complete = { toolCallId: tool.toolCallId, sessionUpdate: 'tool_call_update', status: 'completed' };

function fixture() {
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }));
    const extMethod = vi.fn(async () => ({ sessionId: 's', code: 'compacted', compactedCount: 3 }));
    const raw = {
        sessionId: 's',
        sessionResponse: { sessionId: 's', _meta: { almaCompact: true } },
        agentProcess: { exitCode: null as number | null, signalCode: null, killed: false },
        client: { __almaSessionUpdatePatched: true },
        connection: { prompt, extMethod },
    };
    const owner = {
        provider: { languageModel: () => raw },
        config: { cwd: '/w', agentContextMode: 'native', command: 'codex-acp' },
        handlerSetUp: true,
        activePrompts: 0,
        availableCommands: [{ name: 'compact' }],
        lastActiveAt: 0,
    };
    return { owner, prompt, extMethod, raw };
}

describe('managed native manual compact', () => {
    it('rejects a dead process before dispatch even if its client still advertises compact', async () => {
        const { owner, prompt, raw } = fixture();
        raw.agentProcess.exitCode = 0;
        expect(await runLiveCompact(binding, owner)).toEqual({ code: 'native_unavailable' });
        expect(prompt).not.toHaveBeenCalled();
    });

    it('cannot confirm a receipt after switching connections with the same session id', async () => {
        const { owner, prompt, raw } = fixture();
        prompt.mockImplementationOnce(async () => {
            nativeStatus(owner, start);
            raw.connection = { ...raw.connection };
            nativeStatus(owner, complete);
            return { stopReason: 'end_turn' };
        });
        expect(await runLiveCompact(binding, owner)).toEqual({ code: 'outcome_unknown' });
    });

    it('never substitutes an Alma summary or plain chat for an unavailable command or mismatched binding', async () => {
        const { owner, prompt, raw } = fixture();
        expect(compactCapability('alma', binding, owner).strategy).toBe('summary');
        expect(compactCapability('native', { ...binding, command: 'pi' }, owner).available).toBe(false);
        raw.sessionId = 'other';
        expect(compactCapability('native', binding, owner).available).toBe(false);
        raw.sessionId = 's';
        owner.availableCommands = [];
        expect(await runLiveCompact(binding, owner)).toMatchObject({ code: 'native_unavailable' });
        expect(prompt).not.toHaveBeenCalled();
    });

    it('needs a structured completion on the same Codex owner before accepting end_turn', async () => {
        const { owner, prompt } = fixture();
        expect(await runLiveCompact(binding, owner)).toMatchObject({ code: 'outcome_unknown' });
        prompt.mockImplementationOnce(async () => {
            nativeStatus(owner, { sessionUpdate: 'compaction_update', status: 'completed', compactionId: 'stale' });
            return { stopReason: 'end_turn' };
        });
        expect(await runLiveCompact(binding, owner)).toMatchObject({ code: 'outcome_unknown' });
        prompt.mockImplementationOnce(async () => {
            nativeStatus(owner, {
                sessionUpdate: 'tool_call',
                status: 'in_progress',
                toolCallId: 'x',
                _meta: { jetbrains: { air: { contextCompaction: { version: 1 } } } },
            });
            nativeStatus(owner, { sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'other' });
            nativeStatus(owner, { sessionUpdate: 'tool_call_update', status: 'completed', toolCallId: 'x' });
            return { stopReason: 'end_turn' };
        });
        expect(await runLiveCompact(binding, owner)).toMatchObject({ code: 'compacted' });
        expect(prompt).toHaveBeenCalledWith({ sessionId: 's', prompt: [{ type: 'text', text: '/compact' }] });
        expect(owner.activePrompts).toBe(0);
    });

    it('recognizes Codex ACP v1 frames with a title only on the start frame during a manual compact', async () => {
        const { owner, prompt } = fixture();
        const report = (update: typeof start | typeof complete) => nativeStatus(owner, update);
        expect(report(start)).toBeUndefined();
        prompt.mockImplementationOnce(async () => {
            expect(report(start)).toBe('started');
            expect(report(complete)).toBe('completed');
            return { stopReason: 'end_turn' };
        });
        expect(await runLiveCompact(binding, owner)).toEqual({ code: 'compacted' });
        expect(report(complete)).toBeUndefined();
    });

    it.each([
        [{ ...start, kind: 'execute' }, complete, 'end_turn'],
        [{ ...start, title: 'Other' }, complete, 'end_turn'],
        [start, { ...complete, toolCallId: 'other' }, 'end_turn'],
        [start, { ...complete, title: 'Other' }, 'end_turn'],
        [start, { ...complete, sessionUpdate: 'tool_call' }, 'end_turn'],
        [start, { sessionUpdate: 'compaction_update', compactionId: tool.toolCallId, status: 'completed' }, 'end_turn'],
        [complete, start, 'end_turn'],
        [start, complete, 'cancelled'],
    ] as const)('does not trust unrelated, stale or interrupted v1 reports %#', async (first, second, stopReason) => {
        const { owner, prompt } = fixture();
        prompt.mockImplementationOnce(async () => {
            nativeStatus(owner, first);
            nativeStatus(owner, second);
            return { stopReason };
        });
        expect(await runLiveCompact(binding, owner)).toEqual({ code: 'outcome_unknown' });
    });

    it('uses only an owned and advertised DSH extension, never a prompt', async () => {
        const { owner, prompt, extMethod, raw } = fixture();
        const saved = { ...binding, command: 'dsh' };
        owner.config.command = 'dsh';
        expect(await runLiveCompact(saved, owner)).toMatchObject({ code: 'compacted', compactedCount: 3 });
        expect(extMethod).toHaveBeenCalledExactlyOnceWith('_alma/dsh/compact', { sessionId: 's' });
        raw.sessionResponse._meta.almaCompact = false;
        expect(await runLiveCompact(saved, owner)).toMatchObject({ code: 'native_unavailable' });
        expect(prompt).not.toHaveBeenCalled();
    });

    it('ignores foreign results and never overlaps another prompt', async () => {
        const { owner, extMethod } = fixture();
        owner.config.command = 'dsh';
        const saved = { ...binding, command: 'dsh' };
        owner.activePrompts = 1;
        expect((await runLiveCompact(saved, owner)).code).toBe('busy');
        expect(extMethod).not.toHaveBeenCalled();
        owner.activePrompts = 0;
        extMethod.mockResolvedValueOnce({ sessionId: 'other', code: 'compacted', compactedCount: 9 });
        expect((await runLiveCompact(saved, owner)).code).toBe('outcome_unknown');
    });
});
