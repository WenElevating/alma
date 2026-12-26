import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncService, syncGeneration } from '../src/events/sync-service.ts';
import { fail, ProtocolError, type SyncCursor, type SyncFrame, type SyncRequest } from '../protocol/src/index.ts';
import type { SyncCheckpointKey, SyncCheckpointRepository, SyncCheckpointRow } from '../src/events/ports.ts';
import type { HistoryOptions, RawFollowFrame, RawPage, SessionGateway } from '../src/sessions/ports.ts';
import type { DeviceQueueReservation } from '../src/events/ports.ts';
import { TransportAdmission } from '../src/transport/admission.ts';
import { setTimeout as delay } from 'node:timers/promises';

const missingSession = new Error('session not found');

const context = (deviceId = 'device-1'): { device_id: string; revision: number; signal: AbortSignal } => ({
    device_id: deviceId,
    revision: 1,
    signal: new AbortController().signal,
});
const generation = syncGeneration('host-1', 's1');

/** Controllable stand-in for the real Host history/follow pair. */
class FakeGateway {
    log: { type: string; seq: number; data?: unknown }[] = [];
    followFeed: { seq: number; type: string }[] = [];
    /** History reads ignore the beforeSeq cut when set, simulating a log that does not advance. */
    stallPagination = false;
    /** History pages skip these seqs, simulating a discontinuous window. */
    omit = new Set<number>();
    historyGate: Promise<void> | undefined;
    pagesRead = 0;
    followReturns = 0;
    assistantStream: unknown = undefined;
    history(address: unknown, options: HistoryOptions, signal?: AbortSignal): Promise<RawPage> {
        return (async () => {
            if (this.historyGate && signal) {
                await new Promise<void>((resolve, reject) => {
                    const cleanup = () => signal.removeEventListener('abort', onAbort);
                    const onAbort = () => {
                        cleanup();
                        reject(signal.reason);
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                    this.historyGate!.then(
                        () => {
                            cleanup();
                            resolve();
                        },
                        error => {
                            cleanup();
                            reject(error);
                        }
                    );
                    if (signal.aborted) onAbort();
                });
            } else await this.historyGate;
            if (this.stallPagination) return { records: this.log.slice(-5).map(asRecord), hasMore: false };
            const through = options.through_seq ?? this.log.at(-1)?.seq ?? -1;
            const before = options.before_seq ?? through + 1;
            const end = Math.min(through + 1, before);
            const start = Math.max(0, end - (options.max_messages ?? 50));
            const records = this.log
                .slice(start, end)
                .filter(event => !this.omit.has(event.seq))
                .map(asRecord);
            this.pagesRead++;
            return { records, hasMore: start > 0 };
        })();
    }
    corruptSnapshot: { cursor: number; records: ReturnType<typeof asRecord>[] } | null = null;
    followFailure: Error | null = null;
    async *follow(address: unknown, signal: AbortSignal): AsyncIterable<RawFollowFrame> {
        let released = false;
        const release = () => {
            if (!released) {
                released = true;
                this.followReturns++;
            }
        };
        signal.addEventListener('abort', release, { once: true });
        try {
            if (this.followFailure !== null) throw this.followFailure;
            if (this.corruptSnapshot !== null) {
                yield { type: 'snapshot', ...this.corruptSnapshot, hasMore: false };
                return;
            }
            const cursor = this.log.at(-1)?.seq ?? -1;
            yield { type: 'snapshot', cursor, records: this.log.map(asRecord), hasMore: false, assistantStream: this.assistantStream };
            for (;;) {
                if (signal.aborted) return;
                while (this.followFeed.length > 0) {
                    const next = this.followFeed.shift()!;
                    yield { type: 'event', event: { ...next, time: 1, data: {} } };
                }
                await new Promise(resolve => setTimeout(resolve, 1));
            }
        } finally {
            signal.removeEventListener('abort', release);
            release();
        }
    }
}
const asRecord = (event: { type: string; seq: number; data?: unknown }): RawPage['records'][number] =>
    ({ type: 'event', event: { type: event.type, seq: event.seq, time: 1, data: event.data ?? {} } }) as RawPage['records'][number];

class MemoryCheckpoints implements SyncCheckpointRepository {
    readonly rows = new Map<string, { key: SyncCheckpointKey; row: SyncCheckpointRow }>();
    pruneCalls = 0;
    get(key: SyncCheckpointKey): SyncCheckpointRow | null {
        return this.rows.get(stable(key))?.row ?? null;
    }
    advance(
        key: SyncCheckpointKey,
        cursor: { coverage_id: string; coverage_start_seq: number; applied_through_seq: number },
        options: { replaceCoverage: boolean }
    ): SyncCheckpointRow {
        const name = stable(key);
        const stored = this.rows.get(name)?.row;
        const next =
            stored === undefined || options.replaceCoverage
                ? { coverage_id: cursor.coverage_id, coverage_start_seq: cursor.coverage_start_seq, applied_through_seq: cursor.applied_through_seq }
                : stored;
        const row = { ...next, updated_at: 1 };
        this.rows.set(name, { key, row });
        return row;
    }
    deleteForDevice(deviceId: string): void {
        for (const [name, entry] of this.rows) if (entry.key.device_id === deviceId) this.rows.delete(name);
    }
    prune(): number {
        this.pruneCalls++;
        return 0;
    }
}
const stable = (key: SyncCheckpointKey): string => [key.device_id, key.consumer_id, key.session_id, key.log_generation].join('\u0000');

function fixture(
    gateway: FakeGateway = new FakeGateway(),
    options: {
        maxReplayEvents?: number;
        maxReplayBytes?: number;
        maxQueueBytes?: number;
        reserve?: DeviceQueueReservation;
        reserveReplay?: DeviceQueueReservation;
        heartbeatMs?: number;
    } = {}
) {
    const checkpoints = new MemoryCheckpoints();
    let readable = true;
    const service = new SyncService({
        gateway: gateway as unknown as Pick<SessionGateway, 'history' | 'follow'>,
        sessions: {
            authorizeSession: async () => ({ session_id: 's1', workspace_id: 'ws', is_subagent: false, address: { kind: 'session', session_id: 's1' } }),
        },
        access: {
            current: () => ({
                device_id: 'device',
                name: 'phone',
                scopes: ['read.session'],
                workspace_ids: ['ws'],
                created_at: 0,
                revoked_at: null,
                revision: 1,
            }),
            require: () => {
                if (!readable) fail('FORBIDDEN');
            },
        },
        checkpoints,
        hostInstanceId: 'host-1',
        maxReplayEvents: options.maxReplayEvents ?? 5000,
        maxReplayBytes: options.maxReplayBytes ?? 8 * 1024 * 1024,
        maxQueueBytes: options.maxQueueBytes ?? 1024 * 1024,
        reserve: options.reserve,
        reserveReplay: options.reserveReplay,
        ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
        historyUnavailable: error => error === missingSession,
    });
    return {
        service,
        gateway,
        checkpoints,
        revoke: () => {
            readable = false;
        },
        sync: async (request: SyncRequest) => collect(await service.sync(context(), request)),
    };
}
/** Sync streams stay open for live delivery; tests stop at caught_up or an explicit seq. */
async function collect(stream: AsyncIterable<SyncFrame>, stopAfter?: number): Promise<SyncFrame[]> {
    const frames: SyncFrame[] = [];
    const iterator = stream[Symbol.asyncIterator]();
    for (;;) {
        const next = await iterator.next();
        if (next.done) return frames;
        frames.push(next.value);
        if (next.value.type === 'session.caught_up' && stopAfter === undefined) {
            await iterator.return?.();
            return frames;
        }
        if (stopAfter !== undefined && frames.some(frame => frame.type === 'session.event' && (frame as { seq: number }).seq >= stopAfter)) {
            await iterator.return?.();
            return frames;
        }
    }
}
const events = (frames: SyncFrame[]): number[] => frames.filter(frame => frame.type === 'session.event').map(frame => (frame as { seq: number }).seq);
const startedOf = (frames: SyncFrame[]) => {
    const started = frames.find(frame => frame.type === 'session.sync_started');
    assert.ok(started);
    return started;
};
const resetOf = (frames: SyncFrame[]): string | undefined => {
    const candidate = frames.find(item => item.type === 'session.reset_required') as { reason?: string } | undefined;
    return candidate?.reason;
};
const growLog = (gateway: FakeGateway, count: number): void => {
    const base = gateway.log.at(-1)?.seq ?? -1;
    for (let index = 1; index <= count; index++) gateway.log.push({ type: index % 3 === 0 ? 'assistant/message' : 'turn/start', seq: base + index });
};
const cursorOf = (applied: number, coverageStart = 0): SyncCursor => ({
    log_generation: generation,
    coverage_id: 'cov-client',
    coverage_start_seq: coverageStart,
    applied_through_seq: applied,
});

test('baseline sync on an empty session reports the -1 watermark without a false gap', async () => {
    const { sync } = fixture();
    const frames = await sync({ session_id: 's1', consumer_id: 'tab-a' });
    const started = startedOf(frames);
    assert.equal(started.mode, 'baseline');
    assert.equal(started.target_seq, -1);
    assert.equal(started.coverage_start_seq, 0);
    assert.equal(started.log_generation, generation);
    assert.equal(resetOf(frames), undefined);
    assert.equal(
        frames.some(candidate => candidate.type === 'session.caught_up'),
        true
    );
    assert.deepEqual(events(frames), []);
});

test('baseline sync delivers the snapshot suffix as one baseline frame whose first record owns the coverage start', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 30);
    const { sync } = fixture(gateway);
    const frames = await sync({ session_id: 's1', consumer_id: 'tab-a' });
    const started = startedOf(frames);
    assert.equal(started.mode, 'baseline');
    assert.equal(started.target_seq, 29);
    const baseline = frames.find(candidate => candidate.type === 'session.baseline') as { records: { seq: number }[] };
    assert.equal(started.coverage_start_seq, baseline.records[0].seq);
    assert.equal(baseline.records.at(-1)?.seq, 29);
    assert.equal(
        frames.some(candidate => candidate.type === 'session.caught_up'),
        true
    );
});

test('resume replays the applied-to-watermark window in order and then switches to live delivery', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 40);
    const { sync } = fixture(gateway);
    const frames = await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(10) });
    const started = startedOf(frames);
    assert.equal(started.mode, 'resume');
    assert.equal(started.coverage_start_seq, 0);
    assert.equal(started.target_seq, 39);
    assert.deepEqual(
        events(frames),
        Array.from({ length: 29 }, (_, index) => 11 + index)
    );
    assert.equal(
        frames.some(candidate => candidate.type === 'session.caught_up'),
        true
    );
});

test('events appended during catch-up are buffered and delivered after caught_up without duplicates', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 40);
    const { service } = fixture(gateway);
    const iterator = (await service.sync(context(), { session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(10) }))[Symbol.asyncIterator]();
    const frames: SyncFrame[] = [];
    frames.push((await iterator.next()).value); // sync_started
    growLog(gateway, 5);
    gateway.followFeed.push(...gateway.log.slice(40).map(event => ({ seq: event.seq, type: event.type })));
    for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        frames.push(next.value);
        if (frames.some(frame => frame.type === 'session.event' && (frame as { seq: number }).seq >= 44)) {
            await iterator.return?.();
            break;
        }
    }
    const caughtUpIndex = frames.findIndex(candidate => candidate.type === 'session.caught_up');
    assert.ok(caughtUpIndex > 0);
    const sequence = events(frames);
    assert.equal(sequence.at(-1), 44, 'buffered live events must reach the appended watermark');
    assert.equal(new Set(sequence).size, sequence.length, 'no duplicate seqs may be delivered');
    const firstLiveIndex = frames.findIndex(candidate => candidate.type === 'session.event' && (candidate as { seq: number }).seq === 41);
    assert.ok(firstLiveIndex > caughtUpIndex, 'post-watermark events must follow caught_up');
});

test('a cursor from another Host generation resets with host_restarted', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 10);
    const { sync } = fixture(gateway);
    const frames = await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: { ...cursorOf(5), log_generation: 'gen-foreign' } });
    assert.equal(resetOf(frames), 'host_restarted');
    assert.equal(
        frames.some(candidate => candidate.type === 'session.event'),
        false
    );
});

test('a cursor beyond the watermark resets with cursor_out_of_range', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 10);
    const { sync } = fixture(gateway);
    assert.equal(resetOf(await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(500) })), 'cursor_out_of_range');
    assert.equal(resetOf(await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(5, 500) })), 'cursor_out_of_range');
});

test('a history window with gaps refuses the resume with continuity_unproven', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 40);
    gateway.omit = new Set([20, 21]);
    const { sync } = fixture(gateway);
    assert.equal(resetOf(await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(10) })), 'continuity_unproven');
});

test('pagination that never advances refuses the resume with continuity_unproven', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 40);
    gateway.stallPagination = true;
    const { sync } = fixture(gateway);
    assert.equal(resetOf(await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(10) })), 'continuity_unproven');
});

test('a resume window beyond the event budget resets with replay_limit', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 500);
    const { sync } = fixture(gateway, { maxReplayEvents: 100 });
    assert.equal(resetOf(await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(10) })), 'replay_limit');
});

test('the default 5000-event replay limit resets an oversized resume window', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 5002);
    const { sync } = fixture(gateway);
    assert.equal(resetOf(await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(0) })), 'replay_limit');
});

test('the default 8 MiB replay limit resets an oversized byte window', async () => {
    const gateway = new FakeGateway();
    const payload = 'x'.repeat(1024 * 1024);
    for (let seq = 0; seq < 9; seq++) gateway.log.push({ type: 'message', seq, data: payload });
    const { sync } = fixture(gateway);
    assert.equal(resetOf(await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(0) })), 'replay_limit');
});

/** 补齐窗口可以大于设备的队列字节预算：原始分页记在独立的补齐预算上。 */
test('a replay window larger than the device queue budget is delivered under the dedicated replay budget', async () => {
    const admission = new TransportAdmission();
    const gateway = new FakeGateway();
    const payload = 'x'.repeat(1024 * 1024);
    for (let seq = 0; seq < 6; seq++) gateway.log.push({ type: 'message', seq, data: payload });
    const { sync } = fixture(gateway, {
        /** 两个预算绑定同一个已认证身份，与生产装配一致。 */
        reserve: (owner, bytes) => admission.reserveBytes(owner.device_id, bytes).release,
        reserveReplay: (owner, bytes) => admission.reserveReplayBytes(owner.device_id, bytes).release,
    });
    const frames = await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(0) });
    assert.equal(resetOf(frames), undefined);
    assert.deepEqual(events(frames), [1, 2, 3, 4, 5]);
    assert.equal(
        frames.some(candidate => candidate.type === 'session.caught_up'),
        true
    );
    assert.equal(admission.snapshot().current.replay, 0);
    assert.equal(admission.snapshot().current.bytes, 0);
    assert.equal(admission.deviceCount, 0);
});

/** 补齐预留被拒时按补齐上限收尾，而不是在同步开始之后半途抛错。 */
test('a rejected replay reservation ends the resume with replay_limit instead of a thrown error', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 40);
    const { sync } = fixture(gateway, { reserveReplay: () => fail('RATE_LIMITED') });
    assert.equal(resetOf(await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(10) })), 'replay_limit');
});

/**
 * 心跳只对显式请求的客户端下发。两次拉取都**只做顺序 next()**：
 * 异步生成器的每一帧都必须被消费，与超时赛跑再调 next() 会把刚产出的帧整个丢掉，
 * 用例自身就会变成无底洞。用例 B 的心跳帧本身会让 next() 按周期返回，无需定时器。
 */
test('an idle sync stream emits heartbeats only when the request opts in', { timeout: 10000 }, async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 10);
    const { service } = fixture(gateway, { heartbeatMs: 20 });
    // 用例 A：不请求心跳。提前喂 5 条 live 事件，顺序拉 8 帧（started/baseline/caught_up + 5 事件）。
    for (let seq = 10; seq <= 14; seq++) {
        gateway.followFeed.push({ seq, type: 'user/message' });
    }
    const iteratorA = (await service.sync(context(), { session_id: 's1', consumer_id: 'tab-a' }))[Symbol.asyncIterator]();
    const framesA: SyncFrame[] = [];
    for (let index = 0; index < 8; index++) {
        const next = await iteratorA.next();
        if (next.done) break;
        framesA.push(next.value);
    }
    assert.equal(framesA.length, 8);
    assert.equal(
        framesA.some(frame => frame.type === 'session.heartbeat'),
        false
    );
    await iteratorA.return?.();
    // 用例 B：请求心跳。started/baseline/caught_up 之后是安静期，继续顺序拉 3 帧，应全为心跳。
    const iteratorB = (await service.sync(context(), { session_id: 's1', consumer_id: 'tab-b', heartbeat: true }))[Symbol.asyncIterator]();
    const framesB: SyncFrame[] = [];
    for (let index = 0; index < 6; index++) {
        const next = await iteratorB.next();
        if (next.done) break;
        framesB.push(next.value);
    }
    const startedB = startedOf(framesB) as { heartbeat_ms?: number };
    assert.equal(startedB.heartbeat_ms, 20);
    const heartbeats = framesB.slice(3).filter(frame => frame.type === 'session.heartbeat');
    assert.equal(heartbeats.length, 3);
    await iteratorB.return?.();
});

/** 源有帧可发时心跳不插队：回放期间每 5ms 都有帧，帧序保持原样，不出现心跳。 */
test('heartbeats never precede a pending frame and stop when the source ends', { timeout: 10000 }, async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 10);
    const { service } = fixture(gateway, { heartbeatMs: 5 });
    const iterator = (await service.sync(context(), { session_id: 's1', consumer_id: 'tab-c', heartbeat: true, cursor: cursorOf(5) }))[Symbol.asyncIterator]();
    const frames: SyncFrame[] = [];
    for (;;) {
        const next = await iterator.next();
        if (next.done) {
            break;
        }
        frames.push(next.value);
        if ((next.value as { seq?: number }).seq === 9) {
            break;
        }
    }
    await iterator.return?.();
    assert.equal(
        frames.some(frame => frame.type === 'session.heartbeat'),
        false
    );
    assert.deepEqual(events(frames), [6, 7, 8, 9]);
});

test('unknown and redacted events keep their identity and seq through the replay window', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 12);
    gateway.log[5]!.type = 'mystery-future-event';
    const { sync } = fixture(gateway);
    const frames = await sync({ session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(3) });
    assert.deepEqual(
        events(frames),
        Array.from({ length: 8 }, (_, index) => 4 + index),
        'every seq in the window must arrive exactly once'
    );
    const mystery = frames.find(candidate => candidate.type === 'session.event' && (candidate as { seq: number }).seq === 5) as
        | { schema_state?: string }
        | undefined;
    assert.ok(mystery?.schema_state === 'unknown' || mystery?.schema_state === 'redacted', 'unknown vocabulary must degrade explicitly, not drop');
});

test('revocation during catch-up stops the stream without reading further pages', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 1200);
    const { service, revoke, gateway: fake } = fixture(gateway);
    const iterator = (await service.sync(context(), { session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(10) }))[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    const pagesBefore = fake.pagesRead;
    revoke();
    await assert.rejects(async () => {
        for (;;) {
            const next = await iterator.next();
            if (next.done) return;
        }
    }, ProtocolError);
    assert.equal(fake.pagesRead, pagesBefore, 'no further history page may be read after revocation');
});

test('a slow consumer is disconnected instead of growing an unbounded queue', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 2000);
    const { service } = fixture(gateway, { maxQueueBytes: 16 * 1024 });
    const iterator = (await service.sync(context(), { session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(0) }))[Symbol.asyncIterator]();
    void (await iterator.next());
    void (await iterator.next());
    await new Promise(resolve => setTimeout(resolve, 150));
    await assert.rejects(
        async () => {
            for (;;) {
                const next = await iterator.next();
                if (next.done) return;
            }
        },
        (error: ProtocolError) => error.code === 'SLOW_CONSUMER'
    );
});

test('bounded live overflow cancels blocked history replay immediately', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 200);
    let releaseHistory!: () => void;
    gateway.historyGate = new Promise(resolve => {
        releaseHistory = resolve;
    });
    const { service, gateway: fake } = fixture(gateway, { maxQueueBytes: 1024 });
    const iterator = (await service.sync(context(), { session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(0) }))[Symbol.asyncIterator]();
    await iterator.next();
    const replay = iterator.next();
    void replay.catch(() => {});
    gateway.followFeed.push(...Array.from({ length: 100 }, (_, index) => ({ seq: 201 + index, type: 'message' })));
    for (let attempt = 0; attempt < 100 && fake.followReturns === 0; attempt++) await new Promise(resolve => setTimeout(resolve, 2));
    const replayOutcome = await Promise.race([
        replay.then(
            () => ({ kind: 'resolved' as const }),
            error => ({ kind: 'rejected' as const, error })
        ),
        new Promise<{ kind: 'blocked' }>(resolve => setTimeout(() => resolve({ kind: 'blocked' }), 200)),
    ]);
    releaseHistory();
    await replay.catch(() => {});
    await iterator.return?.();
    assert.equal(fake.followReturns > 0, true, 'the byte limit must release Host follow');
    assert.equal(replayOutcome.kind, 'rejected', 'the byte limit must cancel history replay before it resolves');
    if (replayOutcome.kind === 'rejected') assert.equal(replayOutcome.error.code, 'SLOW_CONSUMER');
});

test('ack validates subscription identity, sent coverage and generation before persisting', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 40);
    const { service, checkpoints } = fixture(gateway);
    const subscription = await openBaselineSubscription(service);
    const { subscription_id, coverage_id } = subscription;
    const saved = await service.ack(context(), {
        session_id: 's1',
        consumer_id: 'tab-a',
        subscription_id,
        cursor: { log_generation: generation, coverage_id, coverage_start_seq: 0, applied_through_seq: 29 },
    });
    assert.equal(saved.applied_through_seq, 29);
    const key = { device_id: 'device-1', consumer_id: 'tab-a', session_id: 's1', log_generation: generation };
    assert.equal(checkpoints.get(key)?.applied_through_seq, 29);
    for (const broken of [
        { subscription_id: 'unknown-subscription', cursor: { log_generation: generation, coverage_id, coverage_start_seq: 0, applied_through_seq: 29 } },
        { subscription_id, cursor: { log_generation: 'gen-other', coverage_id, coverage_start_seq: 0, applied_through_seq: 29 } },
        { subscription_id, cursor: { log_generation: generation, coverage_id: 'cov-other', coverage_start_seq: 0, applied_through_seq: 29 } },
        { subscription_id, cursor: { log_generation: generation, coverage_id, coverage_start_seq: 0, applied_through_seq: 1000 } },
        { subscription_id, cursor: { log_generation: generation, coverage_id, coverage_start_seq: 5, applied_through_seq: 29 } },
    ]) {
        await assert.rejects(() => service.ack(context(), { session_id: 's1', consumer_id: 'tab-a', ...broken }), ProtocolError);
    }
    await subscription.close();
});

test('repeated ACKs do not run checkpoint pruning on every request', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 10);
    const { service, checkpoints } = fixture(gateway);
    const subscription = await openBaselineSubscription(service);
    const cursor: SyncCursor = { log_generation: generation, coverage_id: subscription.coverage_id, coverage_start_seq: 0, applied_through_seq: 9 };
    const request = { session_id: 's1', consumer_id: 'tab-a', subscription_id: subscription.subscription_id, cursor };
    try {
        await service.ack(context(), request);
        await service.ack(context(), request);
        assert.equal(checkpoints.pruneCalls, 1, 'stale cleanup should be throttled outside the per-ACK hot path');
    } finally {
        await subscription.close();
    }
});

test('a stale subscription cannot advance the new subscription watermark', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 30);
    const { service } = fixture(gateway);
    const stale = await baselineSubscription(service);
    const fresh = await openBaselineSubscription(service);
    await assert.rejects(
        () =>
            service.ack(context(), {
                session_id: 's1',
                consumer_id: 'tab-a',
                subscription_id: stale.subscription_id,
                cursor: { log_generation: generation, coverage_id: fresh.coverage_id, coverage_start_seq: 0, applied_through_seq: 29 },
            }),
        ProtocolError
    );
    await service.ack(context(), {
        session_id: 's1',
        consumer_id: 'tab-a',
        subscription_id: fresh.subscription_id,
        cursor: { log_generation: generation, coverage_id: fresh.coverage_id, coverage_start_seq: 0, applied_through_seq: 29 },
    });
    await fresh.close();
});

test('replaced coverage swaps the stored window atomically instead of merging', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 30);
    const { service, checkpoints } = fixture(gateway);
    const key = { device_id: 'device-1', consumer_id: 'tab-a', session_id: 's1', log_generation: generation };
    const first = await openBaselineSubscription(service);
    await service.ack(context(), {
        session_id: 's1',
        consumer_id: 'tab-a',
        subscription_id: first.subscription_id,
        cursor: { log_generation: generation, coverage_id: first.coverage_id, coverage_start_seq: 0, applied_through_seq: 29 },
    });
    const storedAfterFirst = checkpoints.get(key);
    assert.equal(storedAfterFirst?.coverage_id, first.coverage_id);
    await first.close();
    const second = await openBaselineSubscription(service);
    assert.notEqual(second.coverage_id, first.coverage_id, 'a fresh baseline mints a new coverage identity');
    await service.ack(context(), {
        session_id: 's1',
        consumer_id: 'tab-a',
        subscription_id: second.subscription_id,
        cursor: { log_generation: generation, coverage_id: second.coverage_id, coverage_start_seq: 0, applied_through_seq: 29 },
    });
    const final = checkpoints.get(key);
    assert.equal(final?.coverage_id, second.coverage_id);
    assert.equal(final?.applied_through_seq, 29);
    await second.close();
});

/** Subscription identity is only ACK-able while its sync stream stays open. */
async function openBaselineSubscription(service: SyncService): Promise<{ subscription_id: string; coverage_id: string; close(): Promise<void> }> {
    const iterator = (await service.sync(context(), { session_id: 's1', consumer_id: 'tab-a' }))[Symbol.asyncIterator]();
    const started = (await iterator.next()).value as Record<string, unknown>;
    for (;;) {
        const next = await iterator.next();
        if (next.done || next.value.type === 'session.caught_up') break;
    }
    return {
        subscription_id: String(started.subscription_id),
        coverage_id: String(started.coverage_id),
        close: async () => {
            void iterator.return?.();
        },
    };
}

async function baselineSubscription(service: SyncService): Promise<{ subscription_id: string; coverage_id: string }> {
    const subscription = await openBaselineSubscription(service);
    await subscription.close();
    return { subscription_id: subscription.subscription_id, coverage_id: subscription.coverage_id };
}

test('a snapshot whose records do not end at the cursor resets instead of acking false coverage', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 10);
    gateway.corruptSnapshot = { cursor: 9, records: gateway.log.slice(0, 5).map(asRecord) };
    const { sync } = fixture(gateway);
    const frames = await sync({ session_id: 's1', consumer_id: 'tab-a' });
    assert.equal(resetOf(frames), 'continuity_unproven', 'a malformed snapshot must not become a coverage claim');
    assert.equal(gateway.followReturns, 1, 'a rejected opening snapshot must close the real follow iterator');
});

test('resume exposes an opening assistant stream as ephemeral data without changing the ACK watermark', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 5);
    gateway.assistantStream = { revision: 2, activeAttempt: { attemptId: 'attempt-1', stream: [{ type: 'text-chunks', texts: ['partial'] }] } };
    const { service } = fixture(gateway);
    const frames = await collect(await service.sync(context(), { session_id: 's1', consumer_id: 'tab-a', cursor: cursorOf(2) }));
    const ephemeral = frames.find(frame => frame.type === 'assistant.stream') as { ephemeral?: boolean; payload?: Record<string, unknown> } | undefined;
    assert.equal(ephemeral?.ephemeral, true);
    assert.equal(ephemeral?.payload?.type, 'baseline');
    assert.equal(frames.filter(frame => frame.type === 'session.event').length, 2);
});

test('resume keeps the client coverage identity instead of minting a new one', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 30);
    const { sync } = fixture(gateway);
    const frames = await sync({
        session_id: 's1',
        consumer_id: 'tab-a',
        cursor: { log_generation: generation, coverage_id: 'cov-client', coverage_start_seq: 0, applied_through_seq: 10 },
    });
    const started = startedOf(frames);
    assert.equal(started.mode, 'resume');
    assert.equal(started.coverage_id, 'cov-client', 'incremental resume must reuse the original coverage identity');
});

test('an unreadable session resets the sync stream with history_unavailable', async () => {
    const gateway = new FakeGateway();
    growLog(gateway, 5);
    gateway.followFailure = missingSession;
    const { sync } = fixture(gateway);
    const frames = await sync({ session_id: 's1', consumer_id: 'tab-a' });
    const resetFrame = frames.find(frame => frame.type === 'session.reset_required') as { reason?: string } | undefined;
    assert.equal(resetFrame?.reason, 'history_unavailable');
});

/** Catch-up retains live-tail data independently of its paused history read and outer pump. */
test('nested sync tail and projected output share the same device queue accounting', { timeout: 5000 }, async () => {
    const admission = new TransportAdmission();
    const gate = Promise.withResolvers<void>();
    const gateway = new FakeGateway();
    growLog(gateway, 10);
    gateway.historyGate = gate.promise;
    const { service } = fixture(gateway, {
        /** 两个在途队列绑定同一个已认证身份；补齐页走独立的补齐预算。 */
        reserve: (owner, bytes) => admission.reserveBytes(owner.device_id, bytes).release,
    });
    const abort = new AbortController();
    const revoked = new AbortController();
    const owner = { ...context(), signal: revoked.signal };
    const iterator = (await service.sync(owner, { session_id: 's1', consumer_id: 'tail-budget', cursor: cursorOf(0) }, abort.signal))[Symbol.asyncIterator]();
    try {
        await iterator.next();
        const before = admission.snapshot().current.bytes;
        for (let seq = 10; seq < 20; seq++) {
            gateway.followFeed.push({ seq, type: 'user/message' });
        }
        await delay(10);
        assert.ok(admission.snapshot().current.bytes > before);
        revoked.abort();
        assert.equal(admission.snapshot().current.bytes, 0);
    } finally {
        abort.abort();
        gate.resolve();
        await iterator.return?.();
    }
    assert.equal(admission.deviceCount, 0);
});
