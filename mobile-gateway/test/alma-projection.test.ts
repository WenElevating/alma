/**
 * Alma 投影层单元测试：parts → RawRecord、message_delta → 临时帧、物化日志
 * 的 seq/replace/分页/follow 语义。全部为纯内存测试，不启动服务器。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AlmaMessageRow, AlmaPart } from '../src/integrations/alma/client/types.ts';
import { deltaFrames } from '../src/integrations/alma/projection/deltas.ts';
import { SessionLog } from '../src/integrations/alma/projection/log.ts';
import { compactionRecord, isCompactionCheckpoint, projectMessage, todoRecord, turnEndRecord } from '../src/integrations/alma/projection/parts.ts';
import { projectEvent } from '../src/events/event-projector.ts';

/**
 * 构造一条测试消息行。
 *
 * @param role - 角色。
 * @param parts - 消息 parts。
 * @param id - 消息 id。
 * @param time - 毫秒时间。
 * @returns 消息行。
 */
function row(role: string, parts: AlmaPart[], id = 'm-1', time = 1_000): AlmaMessageRow {
    return {
        id: `row-${id}`,
        threadId: 't-1',
        messageId: id,
        role,
        parts,
        metadata: {},
        timestamp: time,
    };
}

/**
 * 构造一个 part。
 *
 * @param input - 字段覆盖。
 * @returns 完整 part。
 */
function part(input: Partial<AlmaPart> & { type: string }): AlmaPart {
    return {
        type: input.type,
        text: input.text ?? '',
        toolCallId: input.toolCallId ?? '',
        toolName: input.toolName ?? '',
        input: input.input ?? null,
        state: input.state ?? '',
        output: input.output ?? null,
        errorText: input.errorText ?? '',
        mediaType: input.mediaType ?? '',
        url: input.url ?? '',
        filename: input.filename ?? '',
        attachmentId: input.attachmentId ?? '',
        bytes: input.bytes ?? 0,
        width: input.width ?? 0,
        height: input.height ?? 0,
        parentToolCallId: input.parentToolCallId ?? '',
    };
}

test('ExitPlanMode 历史消息投影出计划正文与标题', () => {
    const plan = ['# 诊断日志上报', '', '## Context', '', '完整计划'].join(String.fromCharCode(10));
    const projected = projectMessage(
        row(
            'assistant',
            [part({ type: 'tool-ExitPlanMode', toolName: 'ExitPlanMode', toolCallId: 'call_plan', state: 'input-available', input: { plan } })],
            'a-1',
            3_000
        )
    );
    const call = projected.records.find(r => r.event.type === 'tool/call');
    assert.ok(call);
    const event = projectEvent(call, 's-1', 'g-1', 64 * 1024);
    assert.equal(event.event_type, 'tool/call');
    assert.equal(event.payload.name, 'exit_plan_mode');
    assert.equal(event.payload.category, 'planReview');
    assert.equal(event.payload.plan_text, plan);
    assert.equal(event.payload.plan_title, '诊断日志上报');
    assert.equal(event.payload.plan_chars, [...plan].length);
});

test('用户消息投影为带宿主 id 的 user/message', () => {
    const projected = projectMessage(row('user', [part({ type: 'text', text: '你好' })], 'u-1', 2_000));
    assert.equal(projected.records.length, 1);
    const record = projected.records[0]!;
    assert.equal(record.event.type, 'user/message');
    assert.equal(record.event.time, 2_000);
    assert.deepEqual(record.event.data, {
        id: 'u-1',
        content: [{ type: 'text', text: '你好' }],
        source: { kind: 'user' },
    });
});

test('网关上传的图片 part 投影为带引用的 image block', () => {
    const id = `sha256:${'a'.repeat(64)}`;
    const projected = projectMessage(
        row(
            'user',
            [
                part({ type: 'text', text: '看图' }),
                part({ type: 'file', mediaType: 'image/png', filename: 'shot.png', attachmentId: id, bytes: 123, width: 640, height: 480 }),
            ],
            'u-img',
            2_100
        )
    );
    assert.deepEqual(projected.records[0]!.event.data, {
        id: 'u-img',
        content: [
            { type: 'text', text: '看图' },
            {
                type: 'image',
                width: 640,
                height: 480,
                attachment: { attachmentId: id, mediaType: 'image/png', bytes: 123, width: 640, height: 480, name: 'shot.png' },
            },
        ],
        source: { kind: 'user' },
    });
});

test('助手消息按 part 顺序投影文本/思考/工具调用与结果', () => {
    const message = row(
        'assistant',
        [
            part({ type: 'reasoning', text: '先思考' }),
            part({ type: 'text', text: '执行命令' }),
            part({ type: 'tool-Bash', toolName: 'Bash', toolCallId: 'call-1', input: { command: 'ls' }, state: 'output-available', output: 'a.txt' }),
            part({ type: 'text', text: '完成' }),
        ],
        'a-1',
        3_000
    );
    const projected = projectMessage(message);
    assert.deepEqual(
        projected.records.map(record => record.event.type),
        ['assistant/message', 'tool/call', 'tool/result', 'assistant/message']
    );
    assert.deepEqual(projected.records[0]!.event.data, {
        message: {
            content: [
                { type: 'reasoning', text: '先思考' },
                { type: 'text', text: '执行命令' },
            ],
        },
    });
    const call = projected.records[1]!.event.data as Record<string, unknown>;
    assert.equal(call.name, 'bash');
    assert.equal(call.callId, 'call-1');
    assert.equal(call.arguments, '{"command":"ls"}');
    const result = projected.records[2]!.event.data as Record<string, unknown>;
    assert.deepEqual(result, {
        message: {
            toolCallId: 'call-1',
            isError: false,
            content: [{ type: 'text', text: 'a.txt' }],
        },
    });
    assert.deepEqual(projected.records[3]!.event.data, {
        message: { content: [{ type: 'text', text: '完成' }] },
    });
});

test('未完成的工具调用只投影 tool/call，错误结果标记 isError', () => {
    const pending = projectMessage(
        row('assistant', [part({ type: 'tool-Write', toolName: 'Write', toolCallId: 'call-2', input: { file_path: 'a.txt' }, state: 'approval-requested' })])
    );
    assert.deepEqual(
        pending.records.map(record => record.event.type),
        ['tool/call']
    );

    const failed = projectMessage(
        row('assistant', [part({ type: 'tool-Write', toolName: 'Write', toolCallId: 'call-3', state: 'output-error', errorText: '权限不足' })])
    );
    assert.deepEqual(
        failed.records.map(record => record.event.type),
        ['tool/call', 'tool/result']
    );
    const result = failed.records[1]!.event.data as { message: { isError: boolean; content: { text: string }[] } };
    assert.equal(result.message.isError, true);
    assert.equal(result.message.content[0]!.text, '权限不足');
});

test('空消息与系统角色不产生记录', () => {
    assert.equal(projectMessage(row('user', [])).records.length, 0);
    assert.equal(projectMessage(row('system', [part({ type: 'text', text: 'hidden' })])).records.length, 0);
    assert.equal(projectMessage(row('assistant', [part({ type: 'text', text: '' })])).records.length, 0);
});

test('物化日志：seq 连续、轮次包裹、历史分页与 follow 基线', async () => {
    const log = new SessionLog({ maxRecords: 100 });
    log.materialize([
        row('user', [part({ type: 'text', text: '你好' })], 'u-1', 1_000),
        row('assistant', [part({ type: 'text', text: '你好，我是助手' })], 'a-1', 2_000),
    ]);
    assert.deepEqual(
        log.records.map(record => record.event.seq),
        [1, 2, 3, 4]
    );
    assert.deepEqual(
        log.records.map(record => record.event.type),
        ['turn/start', 'user/message', 'assistant/message', 'turn/end']
    );
    assert.equal(log.lastSeq, 4);

    const page = log.history({ max_messages: 2 });
    assert.deepEqual(
        page.records.map(record => record.event.seq),
        [3, 4]
    );
    assert.equal(page.hasMore, true);

    const controller = new AbortController();
    const iterator = log.follow(controller.signal)[Symbol.asyncIterator]();
    const snapshot = await iterator.next();
    assert.equal(snapshot.done, false);
    assert.equal(snapshot.value!.type, 'snapshot');
    if (snapshot.value!.type === 'snapshot') {
        assert.equal(snapshot.value!.cursor, 4);
        assert.equal(snapshot.value!.records.length, 4);
    }

    log.applyMessageAdded(row('user', [part({ type: 'text', text: '继续' })], 'u-2', 3_000));
    const start = await iterator.next();
    assert.equal(start.value!.type, 'event');
    if (start.value!.type === 'event') {
        assert.equal(start.value!.event.type, 'turn/start');
        assert.equal(start.value!.event.seq, 5);
    }
    const live = await iterator.next();
    assert.equal(live.value!.type, 'event');
    if (live.value!.type === 'event') {
        assert.equal(live.value!.event.type, 'user/message');
        assert.equal(live.value!.event.seq, 6);
    }
    controller.abort();
    await iterator.return?.();
});

test('空日志 follow 基线游标为 0，新记录从 seq 1 续接', async () => {
    const log = new SessionLog({ maxRecords: 100 });
    log.materialize([], false);
    assert.equal(log.lastSeq, 0);
    const controller = new AbortController();
    const iterator = log.follow(controller.signal)[Symbol.asyncIterator]();
    const snapshot = await iterator.next();
    assert.equal(snapshot.value!.type, 'snapshot');
    if (snapshot.value!.type === 'snapshot') {
        assert.equal(snapshot.value!.cursor, 0);
        assert.equal(snapshot.value!.records.length, 0);
    }
    // 核心 events.follow 要求首条事件 seq === 基线游标 + 1。
    log.applyMessageAdded(row('user', [part({ type: 'text', text: '你好' })], 'u-1', 1_000));
    const start = await iterator.next();
    assert.equal(start.value!.type, 'event');
    if (start.value!.type === 'event') {
        assert.equal(start.value!.event.seq, 1);
        assert.equal(start.value!.event.type, 'turn/start');
    }
    controller.abort();
    await iterator.return?.();
});

test('thread_generating 先开的空轮次被首条用户消息复用，不产生空 turn/end', () => {
    const log = new SessionLog({ maxRecords: 100 });
    log.beginTurn(1_000);
    assert.deepEqual(
        log.records.map(record => record.event.type),
        ['turn/start']
    );
    log.applyMessageAdded(row('user', [part({ type: 'text', text: '你好' })], 'u-1', 2_000));
    assert.deepEqual(
        log.records.map(record => record.event.type),
        ['turn/start', 'user/message']
    );
    assert.equal(log.openTurn, true);
    // 已有内容的轮次遇到新用户消息仍先结束旧轮次再开新轮次。
    log.applyMessageAdded(row('assistant', [part({ type: 'text', text: '回答' })], 'a-1', 3_000));
    log.applyMessageAdded(row('user', [part({ type: 'text', text: '继续' })], 'u-2', 4_000));
    assert.deepEqual(
        log.records.map(record => record.event.type),
        ['turn/start', 'user/message', 'assistant/message', 'turn/end', 'turn/start', 'user/message']
    );
});

test('follow 产出临时流帧且不占 seq', async () => {
    const log = new SessionLog({ maxRecords: 100 });
    log.materialize([row('user', [part({ type: 'text', text: '你好' })], 'u-1', 1_000)], true);
    const controller = new AbortController();
    const iterator = log.follow(controller.signal)[Symbol.asyncIterator]();
    await iterator.next();
    log.pushEphemeral({ type: 'chunk', attemptId: 'a-1', chunk: { type: 'text-delta', index: 0, text: '流式' } });
    const frame = await iterator.next();
    assert.equal(frame.value!.type, 'assistant-stream');
    if (frame.value!.type === 'assistant-stream') {
        assert.deepEqual(frame.value!.frame, { type: 'chunk', attemptId: 'a-1', chunk: { type: 'text-delta', index: 0, text: '流式' } });
    }
    assert.equal(log.lastSeq, 2);
    controller.abort();
    await iterator.return?.();
});

test('message_updated 以 replace 区间追加并去重', () => {
    const log = new SessionLog({ maxRecords: 100 });
    log.materialize(
        [
            row('user', [part({ type: 'text', text: '你好' })], 'u-1', 1_000),
            row('assistant', [part({ type: 'tool-Bash', toolName: 'Bash', toolCallId: 'c1', state: 'approval-requested' })], 'a-1', 2_000),
        ],
        true
    );
    const before = log.length;
    const pending = row('assistant', [part({ type: 'tool-Bash', toolName: 'Bash', toolCallId: 'c1', state: 'approval-requested' })], 'a-1', 2_000);
    log.applyMessageUpdated(pending);
    assert.equal(log.length, before, '相同指纹的更新不应追加记录');

    const done = row('assistant', [part({ type: 'tool-Bash', toolName: 'Bash', toolCallId: 'c1', state: 'output-available', output: 'ok' })], 'a-1', 2_000);
    log.applyMessageUpdated(done);
    const appended = log.records.slice(before);
    assert.deepEqual(
        appended.map(record => record.event.type),
        ['tool/call', 'tool/result']
    );
    const surfaceOp = appended[0]!.event.surfaceOp as { op: string; startSeq: number; endSeq: number };
    assert.equal(surfaceOp.op, 'replace');
    assert.ok(surfaceOp.startSeq <= surfaceOp.endSeq);
    assert.ok(surfaceOp.endSeq < appended[0]!.event.seq);
});

test('first part carries real text before text_append and never exposes tools', () => {
    const frames = deltaFrames({
        messageId: 'm',
        deltas: [
            { type: 'part_add', partIndex: 1, part: { type: 'reasoning', text: '准备' } },
            { type: 'part_add', partIndex: 2, part: { type: 'text', text: '首字' } },
            { type: 'part_add', partIndex: 3, part: { type: 'tool-Read', text: 'secret' } },
            { type: 'text_append', partIndex: 3, partType: 'tool-Read', text: 'secret' },
            { type: 'text_append', partIndex: 2, partType: 'text', text: '后续' },
        ],
    });
    assert.deepEqual(
        frames.map(f => f.chunk),
        [
            { type: 'reasoning-delta', index: 1, text: '准备' },
            { type: 'text-delta', index: 2, text: '首字' },
            { type: 'text-delta', index: 2, text: '后续' },
        ]
    );
});

test('message_delta 只翻译文本/思考增量', () => {
    const frames = deltaFrames({
        messageId: 'a-1',
        threadId: 't-1',
        deltas: [
            { type: 'text_append', partIndex: 1, partType: 'text', text: '你' },
            { type: 'text_append', partIndex: 2, partType: 'reasoning', text: '想' },
            { type: 'text_append', partIndex: 3, partType: 'text', text: '' },
            { type: 'tool_output_streaming', partIndex: 0, toolCallId: 'c1', stream: { stdout: 'x' } },
        ],
    });
    assert.deepEqual(frames, [
        { type: 'chunk', attemptId: 'a-1', chunk: { type: 'text-delta', index: 1, text: '你' } },
        { type: 'chunk', attemptId: 'a-1', chunk: { type: 'reasoning-delta', index: 2, text: '想' } },
    ]);
});

test('压缩 checkpoint、todo 快照与 turn/end 记录形状', () => {
    const compact = compactionRecord('已压缩 3 条', 10);
    assert.deepEqual(compact.event.data, {
        content: [{ type: 'text', text: '已压缩 3 条' }],
        source: { kind: 'compact-checkpoint' },
    });
    const todo = todoRecord([{ content: '写测试', status: 'in_progress' }], 11);
    assert.deepEqual(todo.event.data, { todos: [{ content: '写测试', status: 'in_progress' }] });
    const end = turnEndRecord('interrupted', 12);
    assert.deepEqual(end.event.data, { reason: { kind: 'interrupted' } });
});

/** 桌面存的压缩指示消息行：原生压缩没有摘要，摘要压缩带 compactionSummary。 */
function indicatorRow(id: string, time: number, metadata: Record<string, unknown> = {}): AlmaMessageRow {
    return {
        ...row('assistant', [part({ type: 'text', text: 'Context compacted by ZCode (221707 → 26891 tokens)' })], id, time),
        metadata: { isCompactionIndicator: true, compactionNative: true, compactedMessageCount: 0, ...metadata },
    };
}

test('历史里的压缩指示消息投影为 compact-checkpoint，而不是助手正文', () => {
    const native = projectMessage(indicatorRow('compaction-1', 5_000));
    assert.deepEqual(
        native.records.map(record => [record.event.type, record.event.data]),
        [['user/message', { content: [], source: { kind: 'compact-checkpoint' } }]]
    );
    const summarised = projectMessage(indicatorRow('compaction-2', 6_000, { compactionSummary: '  讨论了三件事。  ' }));
    assert.deepEqual(summarised.records[0]!.event.data, {
        content: [{ type: 'text', text: '讨论了三件事。' }],
        source: { kind: 'compact-checkpoint' },
    });
    // 发到线上与实时 context_compacted 同形：手机 reducer 按 source 字符串画压缩线。
    assert.equal(projectEvent(native.records[0]!, 't-1', 'g-1', 64 * 1024).payload.source, 'compact-checkpoint');
    // 超长摘要限长；普通助手消息不受影响。
    const long = projectMessage(indicatorRow('compaction-3', 7_000, { compactionSummary: '长'.repeat(2500) }));
    const text = (long.records[0]!.event.data as { content: { text: string }[] }).content[0]!.text;
    assert.equal(text.length, 2001);
    assert.equal(projectMessage(row('assistant', [part({ type: 'text', text: '回答' })], 'a-1')).records[0]!.event.type, 'assistant/message');
});

test('物化日志：压缩线留在历史原位置、不包轮次，相邻两条指示都保留', () => {
    const log = new SessionLog({ maxRecords: 100 });
    log.materialize([
        row('user', [part({ type: 'text', text: '你好' })], 'u-1', 1_000),
        row('assistant', [part({ type: 'text', text: '回答' })], 'a-1', 2_000),
        indicatorRow('compaction-1', 5_000),
        row('user', [part({ type: 'text', text: '继续' })], 'u-2', 6_000),
    ]);
    assert.deepEqual(
        log.records.map(record => record.event.type),
        ['turn/start', 'user/message', 'assistant/message', 'user/message', 'turn/end', 'turn/start', 'user/message', 'turn/end']
    );
    assert.equal(isCompactionCheckpoint(log.records[3]), true);
    const rerun = new SessionLog({ maxRecords: 100 });
    rerun.materialize([row('user', [part({ type: 'text', text: '你好' })], 'u-1', 1_000), indicatorRow('c-1', 2_000), indicatorRow('c-2', 3_000)]);
    assert.deepEqual(
        rerun.records.map(record => record.event.type),
        ['turn/start', 'user/message', 'user/message', 'user/message', 'turn/end']
    );
});

test('实时通道：同一次压缩的指示消息与 context_compacted 只画一条线', () => {
    const log = new SessionLog({ maxRecords: 100 });
    log.materialize([row('user', [part({ type: 'text', text: '你好' })], 'u-1', 1_000)], true);
    const baseline = ['turn/start', 'user/message'];
    // Node 路径：指示消息先到，事件随后；同一指示的重复更新也不再追加。
    log.applyMessageAdded(indicatorRow('c-1', 60_000));
    log.appendCompaction('', 60_100);
    log.applyMessageUpdated(indicatorRow('c-1', 60_000));
    assert.deepEqual(
        log.records.map(record => record.event.type),
        [...baseline, 'user/message']
    );
    // 只有事件（Go 落库路径）照常画线；间隔够久的下一次压缩是另一条线。
    log.appendCompaction('', 120_000);
    assert.deepEqual(
        log.records.map(record => record.event.type),
        [...baseline, 'user/message', 'user/message']
    );
    // 事件先到、指示消息随后：同样只留一条。
    log.appendCompaction('', 300_000);
    log.applyMessageAdded(indicatorRow('c-2', 300_050));
    assert.deepEqual(
        log.records.map(record => record.event.type),
        [...baseline, 'user/message', 'user/message', 'user/message']
    );
});

test('历史页指纹大小与正文长度无关，索引不保留消息明文', async () => {
    const { fingerprintOf } = await import('../src/integrations/alma/projection/ids.ts');
    const digest = fingerprintOf([{ event: { type: 'message', data: 'private'.repeat(5000) } }]);
    assert.match(digest, /^[0-9a-f]{64}$/u);
});
