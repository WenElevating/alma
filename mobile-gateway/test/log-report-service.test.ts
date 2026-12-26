// 报告服务：阶段分发、回执形状、日志记账与错误传播。
//
// 存储行为在 `log-report-store.test.ts` 里验；这里用假存储，只验"服务这一层做了什么"。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOG_REPORT_MAX_CHUNK_BYTES, LOG_REPORT_SCHEMA, ProtocolError, type LogReportManifest } from '../protocol/src/index.ts';
import { LogReportService } from '../src/reporting/report-service.ts';
import type { LogReportStore, StoredReport } from '../src/reporting/ports.ts';

const context = { device_id: 'device-1', revision: 1, signal: new AbortController().signal };

const manifest: LogReportManifest = {
    schema: LOG_REPORT_SCHEMA,
    idempotency_key: 'idem-0000-1111',
    created_at: '2026-11-14T09:00:00.000Z',
    reason: 'sync-lag',
    sections: [
        { name: 'app.log', encoding: 'utf8', bytes: 100, sha256: 'a'.repeat(64), chunks: 2, lines: 3 },
        { name: 'state', encoding: 'utf8', bytes: 20, sha256: 'b'.repeat(64), chunks: 1 },
    ],
    app: { version: '0.6.5+60', protocol: '1.15', platform: 'android', debug: false },
    state: { link: 'lan' },
    truncated: false,
};

const stored: StoredReport = {
    report_id: 'report-1',
    written_to: 'C:\\logs\\reports\\report-1',
    bytes: 120,
    sections: [
        { name: 'app.log', bytes: 100 },
        { name: 'state', bytes: 20 },
    ],
};

/** Records storage identities and side effects without performing any filesystem operations. */
function fixture(
    options: {
        received?: { section: string; index: number }[];
        commit?: StoredReport | ProtocolError;
        pruneRejects?: boolean;
        beginRejects?: ProtocolError;
        manifestRejects?: ProtocolError;
        hostWindow?: number;
        hostExcerpt?: { text: string; bytes: number; lines: number; truncated: boolean } | null;
        hostFails?: boolean;
    } = {}
) {
    const calls: { kind: string; args: unknown }[] = [];
    const entries: { level: string; code: string; data?: Record<string, unknown> }[] = [];
    const deadline = { sinceMs: 0, maxBytes: 0 };
    const store: LogReportStore = {
        /** Records the trusted device separately from the submitted manifest. */
        async begin(deviceId, input) {
            calls.push({ kind: 'begin', args: { deviceId, input } });
            if (options.beginRejects !== undefined) {
                throw options.beginRejects;
            }
            return { report_id: 'report-1', received: options.received ?? [] };
        },
        /** Records the device authorized to write a specific report chunk. */
        async putChunk(deviceId, reportId, chunk) {
            calls.push({ kind: 'putChunk', args: { deviceId, reportId, chunk } });
        },
        /** Models ownership denial before the service may acquire host log appendices. */
        async manifest(deviceId, reportId) {
            calls.push({ kind: 'manifest', args: { deviceId, reportId } });
            if (options.manifestRejects !== undefined) {
                throw options.manifestRejects;
            }
            return { ...manifest, ...(options.hostWindow === undefined ? {} : { host_window_minutes: options.hostWindow }) };
        },
        /** Records the owner identity retained through final report assembly. */
        async commit(deviceId, reportId, commitOptions) {
            calls.push({ kind: 'commit', args: { deviceId, reportId, commitOptions } });
            if (options.commit instanceof ProtocolError) {
                throw options.commit;
            }
            return options.commit ?? stored;
        },
        /** Records the owner whose report is being cancelled. */
        async abort(deviceId, reportId) {
            calls.push({ kind: 'abort', args: { deviceId, reportId } });
        },
        /** Records global maintenance only after a successful authorized commit. */
        async prune() {
            calls.push({ kind: 'prune', args: null });
            if (options.pruneRejects === true) {
                throw new Error('disk full');
            }
            return { removed: 2, remaining: 18 };
        },
    };
    const logs = {
        record: (input: { level: string; code: string; data?: Record<string, unknown> }) => {
            entries.push(input);
            return input;
        },
    };
    const hostLogs = {
        async read(sinceMs: number, maxBytes: number) {
            deadline.sinceMs = sinceMs;
            deadline.maxBytes = maxBytes;
            calls.push({ kind: 'hostLogs', args: { sinceMs, maxBytes } });
            if (options.hostFails === true) throw new Error('读不到宿主日志');
            return options.hostExcerpt ?? null;
        },
    };
    const service = new LogReportService(store, { logs: logs as never, hostLogs, now: () => Date.UTC(2026, 10, 14, 9, 10) });
    return { service, calls, entries, deadline };
}

test('begin：回执带单片上限与已收分片，并记一条 log.report.start', async () => {
    const { service, calls, entries } = fixture({ received: [{ section: 'app.log', index: 0 }] });
    const result = await service.report(context, { phase: 'begin', manifest });
    assert.deepEqual(result, {
        report_id: 'report-1',
        max_chunk_bytes: LOG_REPORT_MAX_CHUNK_BYTES,
        received: [{ section: 'app.log', index: 0 }],
    });
    assert.equal(calls[0]?.kind, 'begin');
    assert.deepEqual(calls[0]?.args, { deviceId: context.device_id, input: manifest });
    const start = entries.find(entry => entry.code === 'log.report.start');
    assert.ok(start !== undefined);
    assert.equal(start!.level, 'info');
    assert.deepEqual(start!.data?.sections, ['app.log', 'state']);
    assert.equal(start!.data?.bytes, 120);
    assert.equal(start!.data?.chunks, 3);
    assert.equal(start!.data?.resumed, 1, '续传时 resumed 应为已收片数');
});

test('chunk：原样透传，且不携带未给出的编码字段', async () => {
    const { service, calls } = fixture();
    const text = await service.report(context, {
        phase: 'chunk',
        report_id: 'report-1',
        section: 'app.log',
        index: 1,
        sha256: 'c'.repeat(64),
        text: '{"a":1}\n',
    });
    assert.deepEqual(text, { received: 1 });
    assert.deepEqual(calls[0]?.args, {
        deviceId: context.device_id,
        reportId: 'report-1',
        chunk: { section: 'app.log', index: 1, sha256: 'c'.repeat(64), text: '{"a":1}\n' },
    });
    const { service: second, calls: secondCalls } = fixture();
    await second.report(context, { phase: 'chunk', report_id: 'report-1', section: 'state', index: 0, sha256: 'd'.repeat(64), base64: 'AAEC' });
    const first = secondCalls[0];
    assert.ok(first !== undefined, '应当发出一次 chunk');
    const chunk = (first.args as { chunk: Record<string, unknown> }).chunk;
    assert.equal('text' in chunk, false);
    assert.equal(chunk.base64, 'AAEC');
});

test('commit：提交后顺手裁剪，并记一条 log.report.received', async () => {
    const { service, calls, entries } = fixture();
    const result = await service.report(context, { phase: 'commit', report_id: 'report-1' });
    assert.deepEqual(result, stored);
    assert.deepEqual(
        calls.map(call => call.kind),
        ['manifest', 'commit', 'prune']
    );
    assert.deepEqual(calls[0]?.args, { deviceId: context.device_id, reportId: 'report-1' });
    assert.deepEqual(calls[1]?.args, { deviceId: context.device_id, reportId: 'report-1', commitOptions: { appendices: [] } });
    const received = entries.find(entry => entry.code === 'log.report.received');
    assert.ok(received !== undefined);
    assert.equal(received!.data?.pruned, 2);
    assert.equal(received!.data?.bytes, 120);
    assert.equal(received!.data?.host_log, false, '没声明窗口时不该带宿主日志');
});

test('commit：声明了宿主日志窗口就按窗口读，并作为 host.log 段补进报告', async () => {
    const excerpt = { text: '{"code":"rpc.served"}\n', bytes: 21, lines: 1, truncated: false };
    const { service, calls } = fixture({ hostWindow: 10, hostExcerpt: excerpt });
    await service.report(context, { phase: 'commit', report_id: 'report-1' });
    const hostCall = calls.find(call => call.kind === 'hostLogs');
    assert.ok(hostCall !== undefined, '应当读一次宿主日志');
    assert.deepEqual(hostCall!.args, { sinceMs: Date.UTC(2026, 10, 14, 9, 10) - 10 * 60_000, maxBytes: 4 * 1024 * 1024 });
    const commit = calls.find(call => call.kind === 'commit');
    const appendices = (commit!.args as { commitOptions: { appendices: { name: string; content: Buffer }[] } }).commitOptions.appendices;
    assert.equal(appendices.length, 1);
    assert.equal(appendices[0]!.name, 'host.log');
    assert.equal(appendices[0]!.content.toString('utf8'), excerpt.text);
});

test('commit：窗口为 0 或读不到宿主日志时，报告照样成立', async () => {
    const zero = fixture({ hostWindow: 0, hostExcerpt: { text: 'x', bytes: 1, lines: 1, truncated: false } });
    await zero.service.report(context, { phase: 'commit', report_id: 'report-1' });
    assert.equal(
        zero.calls.some(call => call.kind === 'hostLogs'),
        false,
        '窗口为 0 不该读宿主日志'
    );
    const empty = zero.calls.find(call => call.kind === 'commit');
    assert.deepEqual((empty!.args as { commitOptions: { appendices: unknown[] } }).commitOptions.appendices, []);

    const failing = fixture({ hostWindow: 10, hostFails: true });
    const result = await failing.service.report(context, { phase: 'commit', report_id: 'report-1' });
    assert.deepEqual(result, stored, '读宿主日志失败不能把整份报告变成失败');
    const commit = failing.calls.find(call => call.kind === 'commit');
    assert.deepEqual((commit!.args as { commitOptions: { appendices: unknown[] } }).commitOptions.appendices, []);
});

test('commit：裁剪失败不能让已经落好的报告变成失败', async () => {
    const { service, entries } = fixture({ pruneRejects: true });
    const result = await service.report(context, { phase: 'commit', report_id: 'report-1' });
    assert.deepEqual(result, stored);
    assert.ok(entries.some(entry => entry.code === 'log.report.received'));
});

test('abort：幂等标记进日志，回执带 aborted', async () => {
    const { service, calls, entries } = fixture();
    assert.deepEqual(await service.report(context, { phase: 'abort', report_id: 'report-1' }), { aborted: true });
    assert.deepEqual(
        calls.map(call => call.kind),
        ['abort']
    );
    assert.deepEqual(calls[0]?.args, { deviceId: context.device_id, reportId: 'report-1' });
    const failed = entries.find(entry => entry.code === 'log.report.failed');
    assert.equal(failed?.data?.aborted, true);
});

/** Ownership failure must stop before host log collection, commit, and global retention maintenance. */
test('commit ownership denial never reads host logs, commits, or prunes', async () => {
    const { service, calls } = fixture({
        manifestRejects: new ProtocolError('FORBIDDEN'),
        hostWindow: 10,
        hostExcerpt: { text: 'synthetic-host-log', bytes: 18, lines: 1, truncated: false },
    });
    await assert.rejects(
        /** Exercises the normal commit entry with a denied report manifest. */
        () => service.report(context, { phase: 'commit', report_id: 'report-1' }),
        { code: 'FORBIDDEN' }
    );
    assert.deepEqual(calls, [{ kind: 'manifest', args: { deviceId: context.device_id, reportId: 'report-1' } }]);
});

test('错误：协议码原样抛出，日志留一条带 phase 与 code 的 warn', async () => {
    const { service, entries } = fixture({ beginRejects: new ProtocolError('REPORT_UNAVAILABLE', '没有日志目录') });
    await assert.rejects(() => service.report(context, { phase: 'begin', manifest }), { code: 'REPORT_UNAVAILABLE' });
    const failed = entries.find(entry => entry.code === 'log.report.failed');
    assert.ok(failed !== undefined);
    assert.equal(failed!.level, 'warn');
    assert.equal(failed!.data?.phase, 'begin');
    assert.equal(failed!.data?.code, 'REPORT_UNAVAILABLE');
    assert.equal(failed!.data?.detail, '没有日志目录');
});

test('错误：缺片（REPORT_INCOMPLETE）带上 report_id 便于对账', async () => {
    const { service, entries } = fixture({ commit: new ProtocolError('REPORT_INCOMPLETE', '缺分片：app.log#1') });
    await assert.rejects(() => service.report(context, { phase: 'commit', report_id: 'report-1' }), { code: 'REPORT_INCOMPLETE' });
    const failed = entries.find(entry => entry.code === 'log.report.failed');
    assert.equal(failed?.data?.report_id, 'report-1');
    assert.equal(failed?.data?.detail, '缺分片：app.log#1');
});

test('记账失败不影响上报本身；没有日志中枢时也能跑', async () => {
    const { service } = fixture();
    const reportId = async (target: LogReportService) => {
        const result = await target.report(context, { phase: 'begin', manifest });
        assert.ok('report_id' in result);
        return result.report_id;
    };
    const naked = new LogReportService({
        begin: async () => ({ report_id: 'r', received: [] }),
        putChunk: async () => undefined,
        manifest: async () => manifest,
        commit: async () => stored,
        abort: async () => undefined,
        prune: async () => ({ removed: 0, remaining: 0 }),
    });
    assert.equal(await reportId(naked), 'r');
    assert.equal(await reportId(service), 'report-1');
    const throwing = new LogReportService(
        {
            begin: async () => ({ report_id: 'r2', received: [] }),
            putChunk: async () => undefined,
            manifest: async () => manifest,
            commit: async () => stored,
            abort: async () => undefined,
            prune: async () => ({ removed: 0, remaining: 0 }),
        },
        {
            logs: {
                record: () => {
                    throw new Error('日志中枢坏了');
                },
            } as never,
        }
    );
    assert.equal(await reportId(throwing), 'r2');
});
