import { createHash } from 'node:crypto';
import type { TimelineItem } from '../../protocol/src/index.ts';
import { projectEvent } from '../events/event-projector.ts';
import { truncateText } from '../events/plan-text.ts';
import type { RawRecord } from '../sessions/ports.ts';
import type { CachedTimelineRow } from './cache-types.ts';

/** Respect UTF-8 field budgets while retaining complete characters and unchanged short identities. */
function boundedText(value: string, bytes: number): string {
    let selected = truncateText(value, bytes);
    while (Buffer.byteLength(selected) > bytes) {
        selected = truncateText(selected, selected.length - 1);
    }
    return selected;
}

/** Extract safe visible content before transport-size redaction can remove a message. */
export function projectTimelineRecord(raw: RawRecord, sessionId: string, generation: string): CachedTimelineRow | null {
    // Timeline applies its UTF-8 body limit after the same allowlist; JSON escaping must not erase a supported row.
    const projected = projectEvent(raw, sessionId, generation, Number.POSITIVE_INFINITY);
    if (projected.schema_state !== 'known') {
        return null;
    }
    const payload = projected.payload;
    const source = typeof payload.source === 'string' ? payload.source : 'user';
    const hidden = ['time-context', 'runtime-context', 'skill-catalog', 'agent-instructions', 'tool-jobs', 'plan-mode', 'goal', 'tool-goal'];
    if (projected.event_type === 'user/message' && hidden.includes(source)) {
        return null;
    }
    const replacement = typeof payload.surface_op === 'object' && payload.surface_op !== null;
    if (replacement && source !== 'compact-checkpoint') {
        return null;
    }
    const visible = [
        'user/message',
        'assistant/message',
        'tool/call',
        'tool/result',
        'turn/end',
        'job/registered',
        'job/settled',
        'deliverables/presented',
        'llm/retry',
    ];
    if (!visible.includes(projected.event_type)) {
        return null;
    }
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    const text = blocks
        .flatMap(
            /** Keep only the existing allowlisted human-readable text blocks. */ block => {
                if (block !== null && typeof block === 'object' && 'text' in block && typeof block.text === 'string') {
                    return [block.text];
                }
                return [];
            }
        )
        .join('\n');
    const processText =
        typeof payload.plan_text === 'string'
            ? payload.plan_text
            : typeof payload.detail === 'string'
              ? payload.detail
              : typeof payload.label === 'string'
                ? payload.label
                : typeof payload.name === 'string'
                  ? payload.name
                  : projected.event_type;
    const body = source === 'compact-checkpoint' ? '宿主已压缩模型上下文；原始聊天记录仍可阅读。' : text || processText;
    const byteLength = Buffer.byteLength(body);
    const oversized = byteLength > 8 * 1024 * 1024;
    const safeBody = oversized ? '这条消息超过手机阅读上限，请在桌面宿主中查看。' : body;
    const bodyHash = createHash('sha256').update(safeBody).digest('hex');
    const revision = createHash('sha256')
        .update(JSON.stringify([projected.event_type, payload, safeBody]))
        .digest('hex');
    const rowId = `event:${raw.event.seq}`;
    const kind: TimelineItem['kind'] = replacement
        ? 'system'
        : projected.event_type === 'user/message'
          ? source === 'user'
              ? 'user'
              : 'system'
          : projected.event_type === 'assistant/message'
            ? 'answer'
            : 'process';
    const item: TimelineItem = {
        row_id: rowId,
        sort_seq: raw.event.seq,
        part: 0,
        kind,
        revision,
        source_seqs: [raw.event.seq],
        preview: truncateText(safeBody, 160),
        time: raw.event.time,
        ...(oversized
            ? { body_omitted: 'oversized' as const }
            : {
                  body: {
                      body_id: rowId,
                      revision,
                      sha256: bodyHash,
                      byte_length: Buffer.byteLength(safeBody),
                      ...(Buffer.byteLength(safeBody) <= 2048 ? { inline_text: safeBody } : {}),
                  },
              }),
        ...(typeof payload.turn === 'string' || typeof payload.turn === 'number' ? { turn_id: String(payload.turn) } : {}),
    };
    if (projected.event_type === 'turn/end' && payload.reason !== null && typeof payload.reason === 'object' && 'kind' in payload.reason) {
        const reason = payload.reason.kind;
        if (reason === 'completed' || reason === 'failed' || reason === 'interrupted' || reason === 'aborted') {
            item.outcome = { seq: raw.event.seq, at: raw.event.time, kind: reason };
            item.preview = { completed: '已完成', failed: '执行失败', interrupted: '已中断', aborted: '已取消' }[reason];
        }
    }
    if (kind === 'process' || Array.isArray(payload.reasoning)) {
        const process: NonNullable<TimelineItem['process']> = { event_type: projected.event_type };
        if (typeof payload.name === 'string') {
            process.name = boundedText(payload.name, 128);
        }
        const callId = payload.callId ?? payload.call_id;
        if (typeof callId === 'string') {
            process.call_id = boundedText(callId, 128);
        }
        if (typeof payload.category === 'string') {
            process.category = boundedText(payload.category, 64);
        }
        if (typeof payload.detail === 'string') {
            process.detail = truncateText(payload.detail, 1000);
        }
        if (Array.isArray(payload.reasoning)) {
            const reasoning = payload.reasoning
                .flatMap(
                    /** Reasoning was already allowlisted and bounded by the public projector. */ block => {
                        if (block !== null && typeof block === 'object' && 'text' in block && typeof block.text === 'string') {
                            return [block.text];
                        }
                        return [];
                    }
                )
                .join('\n');
            process.reasoning = truncateText(reasoning, 4000);
        }
        process.state = projected.event_type === 'tool/call' ? 'running' : payload.is_error === true ? 'failed' : 'done';
        item.process = process;
    }
    if (
        payload.subagent !== null &&
        typeof payload.subagent === 'object' &&
        'session_id' in payload.subagent &&
        typeof payload.subagent.session_id === 'string'
    ) {
        item.subagent = { session_id: payload.subagent.session_id };
        if ('summary' in payload.subagent && typeof payload.subagent.summary === 'string') {
            item.subagent.summary = payload.subagent.summary;
        }
        if ('stop_reason' in payload.subagent && typeof payload.subagent.stop_reason === 'string') {
            item.subagent.stop_reason = payload.subagent.stop_reason;
        }
    }
    if (Array.isArray(payload.images)) {
        item.images = payload.images.map(
            /** Add the authorization event identity to already allowlisted image references. */ image => ({
                ...(image as import('../../protocol/src/index.ts').ImageContentBlock),
                event_seq: raw.event.seq,
            })
        );
    }
    return { item, text: safeBody };
}
