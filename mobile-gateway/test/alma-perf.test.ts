/**
 * Alma 投影层轻量性能回归：批量消息投影与物化日志的时间/内存上界。
 *
 * 阈值刻意宽松（避免 CI 抖动），只拦截数量级退化：2000 条消息（含工具调用）
 * 的投影与物化应在 5 秒内完成，seq 保持连续。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AlmaMessageRow } from '../src/integrations/alma/client/types.ts';
import { projectMessage } from '../src/integrations/alma/projection/parts.ts';
import { SessionLog } from '../src/integrations/alma/projection/log.ts';

/**
 * 构造一条用户或助手消息。
 *
 * @param index - 序号。
 * @param role - 角色。
 * @returns 消息行。
 */
function row(index: number, role: 'user' | 'assistant'): AlmaMessageRow {
    const parts =
        role === 'user'
            ? [{ type: 'text', text: `问题 ${index}` }]
            : [
                  { type: 'reasoning', text: `思考 ${index}` },
                  { type: 'text', text: `回答 ${index}` },
                  { type: 'tool-Bash', toolName: 'Bash', toolCallId: `call-${index}`, input: { command: 'ls' }, state: 'output-available', output: 'ok' },
              ];
    return {
        id: `row-${index}`,
        threadId: 't-1',
        messageId: `m-${index}`,
        role,
        parts: parts.map(part => ({
            type: part.type,
            text: 'text' in part ? (part.text ?? '') : '',
            toolCallId: 'toolCallId' in part ? (part.toolCallId ?? '') : '',
            toolName: 'toolName' in part ? (part.toolName ?? '') : '',
            input: 'input' in part ? part.input : null,
            state: 'state' in part ? (part.state ?? '') : '',
            output: 'output' in part ? part.output : null,
            errorText: '',
            mediaType: '',
            url: '',
            filename: '',
            attachmentId: '',
            bytes: 0,
            width: 0,
            height: 0,
            parentToolCallId: '',
        })),
        metadata: {},
        timestamp: 1_000 + index,
    };
}

test('2000 条消息的投影与物化在宽松预算内完成且 seq 连续', () => {
    const messages: AlmaMessageRow[] = [];
    for (let index = 0; index < 1000; index++) {
        messages.push(row(index * 2, 'user'));
        messages.push(row(index * 2 + 1, 'assistant'));
    }
    const started = performance.now();
    for (const message of messages) projectMessage(message);
    const log = new SessionLog({ maxRecords: 10_000 });
    log.materialize(messages);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 5_000, `projection+materialize took ${elapsed.toFixed(0)}ms`);
    assert.equal(log.records.length, 6000);
    for (let index = 0; index < log.records.length; index++) {
        assert.equal(log.records[index]!.event.seq, index + 1);
    }
});
