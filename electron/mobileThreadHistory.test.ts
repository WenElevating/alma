import { describe, expect, it } from 'vitest';
import type { ChatMessage } from './database-schema';
import { mobileHistoryDetail, mobileHistoryPage, threadReadOptions } from './mobileThreadHistory';
import { windowActivePath } from './threadWindow';

const huge = '完成🚀'.repeat(30_000);
const text = (text: string) => ({ type: 'text' as const, text });
const tool = { type: 'dynamic-tool', toolName: 'Bash', toolCallId: 'call-1', input: { command: 'echo' }, state: 'output-available', output: { result: huge } };
const reasoning = { type: 'reasoning', text: huge, state: 'done' };
function row(id: string, role: 'assistant' | 'user', parts: unknown[], metadata = {}): ChatMessage {
    return {
        id,
        threadId: 't',
        parentId: null,
        slotId: id,
        depth: 0,
        parentToolCallId: null,
        metadata,
        message: { id: 'model-' + id, role, parts } as ChatMessage['message'],
        timestamp: '2026-12-12T01:02:03Z',
        createdAt: '',
        updatedAt: '',
    };
}
function page(messages: ChatMessage[], offset = 0) {
    return { id: 't', messages, messagesOffset: offset, messagesTotal: offset + messages.length, updatedAt: '', isGenerating: false };
}

describe('mobile-v1 history', () => {
    it('leaves old clients, unknown views and disabled pages on the existing window API', () => {
        expect(threadReadOptions({}, true)).toEqual({ mobile: false, window: undefined });
        expect(threadReadOptions({ view: 'other', tail: '9', detail: 'a' }, true)).toEqual({ mobile: false, window: { tail: 9 } });
        expect(threadReadOptions({ view: 'mobile-v1', tail: '9' }, false)).toEqual({ mobile: false, window: { tail: 9 } });
        expect(threadReadOptions({ view: 'mobile-v1' }, true)).toEqual({ mobile: true, window: { tail: 100 } });
        expect(threadReadOptions({ view: 'mobile-v1', before: 'a', limit: '7' }, true)).toEqual({ mobile: true, window: { before: 'a', limit: 7 } });
    });

    it('rejects ambiguous detail requests and never substitutes an unrelated tail for a missing row', () => {
        for (const detail of ['', ['a', 'b'], {}]) {
            expect(threadReadOptions({ view: 'mobile-v1', detail, tail: '1' }, true)).toBeNull();
        }
        const read = threadReadOptions({ view: 'mobile-v1', detail: 'a', tail: '1' }, false)!;
        expect(read).toEqual({ mobile: true, window: { detail: 'a' } });
        expect(windowActivePath(['u', 'b'], read.window!)).toBeNull();
    });

    it('defers bulky completed output and reasoning while preserving input, order, identities, and lossless detail', () => {
        const user = row('u', 'user', [text('question')], { optimisticId: 'sent-as' });
        const answer = row('a', 'assistant', [reasoning, tool, text('answer')], { versionIndex: 1 });
        const history = { ...page([user, answer]), metadata: { activePath: Array(10_000).fill('irrelevant-on-a-page') } };
        const compact = mobileHistoryPage(history);
        expect(compact).toMatchObject({ id: 't', mobileView: 'mobile-v1', messagesOffset: 0, messagesTotal: 2 });
        expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(128 * 1024);
        expect(compact.messages[0]).toEqual(user);
        expect(compact.messages[1]).toMatchObject({
            id: 'a',
            mobileDeferred: true,
            metadata: { versionIndex: 1 },
            message: {
                id: 'model-a',
                parts: [
                    { type: 'reasoning', mobileDeferred: true, text: expect.stringMatching(/^完成🚀/) },
                    { type: 'dynamic-tool', mobileDeferred: true, input: tool.input, toolCallId: 'call-1', state: 'output-available' },
                    text('answer'),
                ],
            },
        });
        expect(mobileHistoryDetail(page([answer]), 'a')).toEqual({ id: 't', mobileView: 'mobile-v1', messages: [answer] });
        expect(answer.message.parts).toEqual([reasoning, tool, text('answer')]);
        expect(mobileHistoryDetail(page([answer]), 'b')).toBeNull();
        expect(mobileHistoryDetail(page([user, answer]), 'a')).toBeNull();
        expect(mobileHistoryDetail(page([{ ...answer, threadId: 'other' }]), 'a')).toBeNull();
    });

    it('never shortens a live row or permission, approval, plan, user or answer content to meet the budget', () => {
        const user = row('u', 'user', [text(huge)]);
        const answer = row('a', 'assistant', [
            { ...tool, toolName: 'ExitPlanMode', input: { plan: huge } },
            { ...tool, type: 'tool-exit_plan_mode' },
            { ...tool, toolName: 'Agent', output: { result: huge, agentId: 'agent_1' } },
            { ...tool, type: 'tool-Task', output: { result: huge, agentId: 'agent_2' } },
            { ...tool, toolName: 'AskUserQuestion' },
            { ...tool, type: 'tool-AttemptCompletion', output: { result: huge } },
            { ...tool, approval: { id: 'approval-1' } },
            { ...tool, state: 'approval-requested' },
            { ...tool, state: 'output-error', errorText: 'permission denied' },
            text(huge),
        ]);
        const live = row('live', 'assistant', [tool, reasoning], { streamEpoch: 'epoch', streamSeq: 42 });
        expect(mobileHistoryPage(page([user, answer, live])).messages).toEqual([user, answer, live]);
        const noWatermark = row('new', 'assistant', [tool, { ...reasoning, state: 'streaming' }]);
        expect(mobileHistoryPage({ ...page([user, noWatermark]), isGenerating: true }).messages).toEqual([user, noWatermark]);
    });

    it('uses actual ACP text in previews without sending JSON fragments or splitting an emoji', () => {
        const output = [{ type: 'content', content: { type: 'text', text: 'x'.repeat(159) + '🚀' + huge } }];
        const compact = mobileHistoryPage(page([row('a', 'assistant', [{ ...tool, output }])]));
        expect(compact.messages[0].message.parts[0]).toMatchObject({ mobileDeferred: true, output: 'x'.repeat(159) + '…' });
    });

    it('fits UTF-8 bytes by whole turns and pages back to the very first row with no gaps or duplicates', () => {
        const rows = [
            row('u1', 'user', [text('first')]),
            row('a1', 'assistant', [text('甲'.repeat(30_000))]),
            row('u2', 'user', [text('second')]),
            row('a2', 'assistant', [text('乙'.repeat(30_000))]),
            row('s2', 'user', [text('steer')], { steering: true }),
            row('a3', 'assistant', [text('last')]),
        ];
        const tail = mobileHistoryPage(page(rows));
        expect(tail.messages.map(m => m.id)).toEqual(['u2', 'a2', 's2', 'a3']);
        expect(tail.messagesOffset).toBe(2);
        expect(Buffer.byteLength(JSON.stringify(tail))).toBeLessThanOrEqual(128 * 1024);
        const older = mobileHistoryPage(page(rows.slice(0, 2)));
        expect([...older.messages, ...tail.messages]).toEqual(rows);
        expect(mobileHistoryPage(page(rows.slice(1), 1)).messagesOffset).toBe(2);
        expect(mobileHistoryPage(page([])).messages).toEqual([]);
    });
});
