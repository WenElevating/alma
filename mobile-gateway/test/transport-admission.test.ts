import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TransportAdmission } from '../src/transport/admission.ts';

/** Per-device limits reserve independent control capacity and release on cancellation. */
test('device quota rejects immediately while ACK and other devices remain usable', () => {
    const admission = new TransportAdmission();
    const leases = Array.from({ length: 16 }, () => admission.acquire('phone-a', 'unary'));
    assert.throws(() => admission.acquire('phone-a', 'unary'), { code: 'RATE_LIMITED' });
    const control = admission.acquire('phone-a', 'control');
    const other = admission.acquire('phone-b', 'unary');
    leases[0].release();
    leases[0].release();
    const restored = admission.acquire('phone-a', 'unary');
    for (const lease of [...leases, control, other, restored]) {
        lease.release();
    }
    assert.equal(admission.deviceCount, 0);
});

/** Aggregate limits apply across identities and stream slots survive one producer only. */
test('process quotas and queue bytes are bounded and independently reclaimed', () => {
    const admission = new TransportAdmission();
    const streams = Array.from({ length: 32 }, (_, i) => admission.acquire(`phone-${i}`, 'stream'));
    assert.throws(() => admission.acquire('extra', 'stream'), { code: 'RATE_LIMITED' });
    const bytes = Array.from({ length: 8 }, (_, i) => admission.reserveBytes(`phone-${i}`, 4 * 1024 * 1024, undefined, 'control'));
    assert.throws(() => admission.reserveBytes('phone-0', 1), { code: 'RATE_LIMITED' });
    assert.throws(() => admission.reserveBytes('extra', 1), { code: 'RATE_LIMITED' });
    bytes[0].release();
    const restored = admission.reserveBytes('extra', 1);
    for (const lease of [...streams, ...bytes, restored]) {
        lease.release();
    }
    assert.equal(admission.deviceCount, 0);
});

/** Cancellation releases queued bytes, but running work remains held until actual settlement. */
test('aborting a request preserves its work slot until explicit settlement', () => {
    const admission = new TransportAdmission();
    const abort = new AbortController();
    const lease = admission.acquire('phone', 'stream', abort.signal);
    const bytes = admission.reserveBytes('phone', 1024, abort.signal);
    abort.abort();
    assert.equal(admission.snapshot().current.stream, 1);
    assert.equal(admission.snapshot().current.bytes, 0);
    assert.throws(() => admission.acquire('phone', 'stream', abort.signal), { name: 'AbortError' });
    bytes.release();
    lease.release();
    lease.release();
    assert.equal(admission.deviceCount, 0);
});

/** Diagnostics expose bounded aggregate counters and retain no identity dimensions. */
test('admission telemetry records peaks and rejection without retaining device labels', () => {
    const admission = new TransportAdmission();
    const bytes = admission.reserveBytes('private-device', 4 * 1024 * 1024, undefined, 'control');
    const stream = admission.acquire('private-device', 'stream');
    assert.throws(
        /** The overflow must be observable without storing the rejected request or identity. */
        () => admission.reserveBytes('private-device', 1),
        { code: 'RATE_LIMITED' }
    );
    bytes.release();
    stream.release();
    const stats = admission.snapshot();
    assert.equal(stats.active_devices, 0);
    assert.equal(stats.current.bytes, 0);
    assert.equal(stats.peak.bytes, 4 * 1024 * 1024);
    assert.equal(stats.peak.stream, 1);
    assert.equal(stats.rejected.bytes, 1);
    assert.equal(stats.limits.device.stream, 4);
    assert.equal(stats.limits.process.unary, 64);
    assert.equal(JSON.stringify(stats).includes('private-device'), false);
    stats.current.bytes = 100;
    assert.equal(admission.snapshot().current.bytes, 0);
});

/** 补齐窗口按原始字节计入独立的补齐预算，不占队列字节，也不被队列字节挤占。 */
test('replay reservations use a dedicated budget apart from ordinary queue bytes', () => {
    const admission = new TransportAdmission();
    const queue = admission.reserveBytes('phone', 3 * 1024 * 1024);
    const replay = admission.reserveReplayBytes('phone', 5 * 1024 * 1024);
    assert.equal(admission.snapshot().current.bytes, 3 * 1024 * 1024);
    assert.equal(admission.snapshot().current.replay, 5 * 1024 * 1024);
    // 下一笔会超过每设备 8 MiB 的补齐预算：被拒绝并计数，已持有的预留不受影响。
    assert.throws(() => admission.reserveReplayBytes('phone', 4 * 1024 * 1024), { code: 'RATE_LIMITED' });
    assert.equal(admission.snapshot().rejected.replay, 1);
    queue.release();
    replay.release();
    const stats = admission.snapshot();
    assert.equal(stats.current.replay, 0);
    assert.equal(stats.current.bytes, 0);
    assert.equal(stats.peak.replay, 5 * 1024 * 1024);
    assert.equal(stats.limits.device.replay, 8 * 1024 * 1024);
    assert.equal(stats.limits.process.replay, 64 * 1024 * 1024);
    assert.equal(admission.deviceCount, 0);
});

/** 补齐预算在进程范围同样有上限；取消请求会归还补齐预留。 */
test('replay budget is bounded per process and released on abort', () => {
    const admission = new TransportAdmission();
    const held = Array.from({ length: 8 }, (_, index) => admission.reserveReplayBytes(`phone-${index}`, 8 * 1024 * 1024));
    assert.equal(admission.snapshot().current.replay, 64 * 1024 * 1024);
    assert.throws(() => admission.reserveReplayBytes('phone-extra', 1), { code: 'RATE_LIMITED' });
    held[0]!.release();
    const abort = new AbortController();
    const cancelled = admission.reserveReplayBytes('phone-extra', 1024, abort.signal);
    assert.equal(admission.snapshot().current.replay, 7 * 8 * 1024 * 1024 + 1024);
    abort.abort();
    assert.equal(admission.snapshot().current.replay, 7 * 8 * 1024 * 1024);
    cancelled.release();
    for (const lease of held.slice(1)) {
        lease.release();
    }
    assert.equal(admission.snapshot().current.replay, 0);
    assert.equal(admission.snapshot().rejected.replay, 1);
    assert.equal(admission.deviceCount, 0);
});

/**
 * 目录推送有自己的每设备预算：会话流占满 4 条也不影响目录流准入，
 * 反之目录流也不会偷偷吃掉会话流的名额。
 *
 * 场景对应历史故障：列表推送与被反复进入的会话共用 4 个槽位，push 永远拿不到
 * 名额而静默退回轮询。这里把两条预算的独立性钉成契约。
 */
test('the directory lane keeps its own per-device slot apart from session streams', () => {
    const admission = new TransportAdmission();
    const sessions = Array.from({ length: 4 }, () => admission.acquire('phone', 'stream'));
    // 会话流打满后，目录流仍可准入；它不是从会话预算里借的名额。
    const directory = admission.acquire('phone', 'directory');
    const snapshot = admission.snapshot();
    assert.equal(snapshot.current.stream, 4);
    assert.equal(snapshot.current.directory, 1);
    assert.equal(snapshot.limits.device.directory, 1);
    // 每设备只允许一条目录订阅：第二条立刻被拒，且不动会话流预算。
    assert.throws(() => admission.acquire('phone', 'directory'), { code: 'RATE_LIMITED' });
    assert.equal(admission.snapshot().current.stream, 4);
    assert.equal(admission.snapshot().rejected.directory, 1);
    // 目录流释放后名额回到池子里，会话流数量不受影响。
    directory.release();
    const restored = admission.acquire('phone', 'directory');
    assert.equal(admission.snapshot().current.stream, 4);
    for (const lease of [...sessions, restored]) {
        lease.release();
    }
    assert.equal(admission.deviceCount, 0);
});

/** 进程范围的目录预算独立计数：跨设备总量受限，且不占用普通流预算。 */
test('the directory lane is bounded per process without consuming stream capacity', () => {
    const admission = new TransportAdmission();
    const directories = Array.from({ length: 4 }, (_, index) => admission.acquire(`phone-${index}`, 'directory'));
    assert.equal(admission.snapshot().current.directory, 4);
    assert.equal(admission.snapshot().current.stream, 0);
    assert.throws(() => admission.acquire('phone-extra', 'directory'), { code: 'RATE_LIMITED' });
    // 目录预算满时，普通流仍可按自己的上限准入。
    const stream = admission.acquire('phone-extra', 'stream');
    for (const lease of [...directories, stream]) {
        lease.release();
    }
    assert.equal(admission.deviceCount, 0);
});
