import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from './database-schema';
import { mobileHistoryPage } from './mobileThreadHistory';

/** Reproduce the observed distributions without copying any user text, paths or IDs.
 * A small vocabulary simulates repeated source identifiers and log lines. */
function benchmarkHistory() {
    let seed = 567;
    const words =
        'file data result cache guard begin request controller layout path view state start stream action before after object widget parameter response details build search indexed process preview snapshot folder check test entry active message plan version wire local render header session display complete model queue offset page tool read write agent field history end update timestamp network async helper load error future item timer'.split(
            ' '
        );
    const prose = (bytes: number) => {
        let value = '';
        while (value.length < bytes) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            const suffix = seed % 3 === 0 ? (seed % 100).toString() : '';
            value += words[seed >>> 26] + suffix + ' ';
        }
        return value.slice(0, bytes);
    };
    const parts: unknown[] = [{ type: 'step-start' }];
    for (let i = 0; i < 312; i++) {
        // Multiplication by a coprime permutes the distribution so unlike tools interleave.
        const n = (i * 113) % 312;
        const name =
            n < 117 ? 'Bash' : n < 172 ? 'Read' : n < 195 ? 'Write' : n < 301 ? 'Edit' : n < 310 ? 'TodoWrite' : n === 310 ? 'ExitPlanMode' : 'TaskStop';
        const file = 'src/' + prose(58).replaceAll(' ', '/') + '.ts';
        const failed = n === 0 || (n >= 293 && n < 301);
        const input = {
            Bash: () => ({ command: prose(346), description: prose(35) }),
            Read: () => ({ file_path: file, limit: 150, offset: i }),
            Write: () => ({ file_path: file, content: prose(6878) }),
            Edit: () => ({ file_path: file, new_string: prose(492), old_string: prose(390) }),
            TodoWrite: () => ({ todos: [{ content: prose(1140), status: 'completed' }] }),
            ExitPlanMode: () => ({ allowedPrompts: [], plan: prose(13440) }),
            TaskStop: () => ({ task_id: prose(40) }),
        }[name]();
        const bytes = {
            Bash: n < 48 ? 2610 : 438,
            Read: n < 164 ? 3740 : 468,
            Write: 220,
            Edit: 228,
            TodoWrite: 2640,
            ExitPlanMode: 12152,
            TaskStop: 1955,
        }[name];
        if (i < 302 && i % 2 === 0) {
            parts.push({
                type: 'reasoning',
                state: 'done',
                text: prose(i % 5 < 2 ? 424 : 4180),
                reasoningStartedAt: 1700000000000 + i * 1045,
                reasoningDurationMs: i * 13,
            });
        }
        parts.push({
            type: 'tool-' + name,
            toolName: name,
            toolCallId: 'call-' + i,
            input,
            state: failed ? 'output-error' : 'output-available',
            ...(!failed && { output: prose(bytes) }),
            errorText: failed
                ? 'Command failed'
                : "AI_NoSuchToolError: Model tried to call unavailable tool 'acp.acp_provider_agent_dynamic_tool'. No tools are available.",
            executionStartedAt: 1700000000000 + i * 1050,
            executionDurationMs: i * 23,
        });
        if (i >= 5 && i % 3 === 2) {
            parts.push({ type: 'text', text: i === 311 ? 'Benchmark complete 567' : prose(224), state: 'done' });
        }
    }
    const id = 'benchmark-567';
    const updatedAt = '2026-01-01T00:00:00Z';
    const row = (key: string, role: 'user' | 'assistant', items: unknown[]): ChatMessage => ({
        id: key,
        threadId: id,
        parentId: null,
        slotId: key,
        depth: 0,
        parentToolCallId: null,
        metadata: {},
        message: { id: key, role, parts: items } as ChatMessage['message'],
        timestamp: updatedAt,
        createdAt: updatedAt,
        updatedAt,
    });
    return {
        id,
        updatedAt,
        isGenerating: false,
        messages: [
            row('prompt', 'user', [{ type: 'text', text: prose(1340) }]),
            row('intro', 'assistant', [{ type: 'text', text: prose(150) }]),
            row('final', 'assistant', parts),
        ],
    };
}

describe('mobile tool preview volume', () => {
    /** Export both wire payloads only for the optional Go tunnel and Flutter profile runs. */
    it('preserves every part and keeps the measured long turn on the preview path', () => {
        const history = benchmarkHistory();
        const baseline = mobileHistoryPage(history);
        const preview = mobileHistoryPage(history, true);
        const dir = process.env.ALMA_HISTORY_BENCHMARK_DIR;
        if (dir) {
            writeFileSync(join(dir, 'history-v1.json'), JSON.stringify(baseline));
            writeFileSync(join(dir, 'history-preview.json'), JSON.stringify(preview));
            // Match the observed four-row payload by size, without any transcript data.
            const sample = structuredClone(history);
            const extra = structuredClone(sample.messages[1]);
            extra.id = extra.slotId = extra.message.id = 'extra';
            const text = { type: 'text' as const, text: '' };
            extra.message.parts = [text];
            sample.messages.splice(2, 0, extra);
            const size = 345189 - Buffer.byteLength(JSON.stringify(mobileHistoryPage(sample, true)));
            let seed = 95;
            for (let i = 0; i < size; i++) {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                text.text += i < 22430 ? 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_ '[seed >>> 26] : ' ';
            }
            const shaped = mobileHistoryPage(sample, true);
            expect(shaped.messages).toHaveLength(4);
            const encoded = JSON.stringify(shaped);
            expect(Buffer.byteLength(encoded)).toBe(345189);
            writeFileSync(join(dir, 'history-shaped.json'), encoded);
        }
        const parts = preview.messages[2].message.parts;
        expect(parts).toHaveLength(567);
        expect(parts.filter(p => p.type === 'text')).toHaveLength(103);
        expect(parts.filter(p => p.type === 'reasoning')).toHaveLength(151);
        expect(parts.filter(p => p.type.startsWith('tool-'))).toHaveLength(312);
        expect(Buffer.byteLength(JSON.stringify(baseline))).toBeGreaterThan(620_000);
        expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThan(355_000);
    });
});
