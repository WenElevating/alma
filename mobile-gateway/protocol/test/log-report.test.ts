// 报告上报（wire minor 15）：四阶段请求形状、上限与拒绝理由。
//
// 这里只验"线上形状"：宿主侧的分片拼装/落盘在
// `packages/dsh-remote/test/log-report-*.test.ts` 里验，手机侧的打包与状态机
// 在 Flutter 测试里验。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOG_REPORT_MAX_BYTES, LOG_REPORT_MAX_CHUNK_BYTES, LOG_REPORT_SCHEMA, MAX_CONTROL_BYTES, parseLogReportArgs } from '../src/index.ts';

const sha = (fill: string) => fill.repeat(64).slice(0, 64);

const manifest = {
    schema: LOG_REPORT_SCHEMA,
    idempotency_key: 'idem-0000-1111',
    created_at: '2026-11-14T09:00:00.000Z',
    reason: 'sync-lag',
    sections: [
        { name: 'app.log', encoding: 'utf8', bytes: 1024, sha256: sha('a'), chunks: 1, lines: 8 },
        { name: 'state.json', encoding: 'utf8', bytes: 12, sha256: sha('b'), chunks: 1 },
    ],
    app: { version: '0.6.5+60', protocol: '1.15', platform: 'android', debug: false, platform_version: 'Android 15' },
    state: { link: 'lan', last_frame_age_ms: 7300 },
    redactions: ['deny-keys'],
    truncated: false,
};

test('begin：合法自述原样通过，app 的扩展键与 state 一起保留', () => {
    const parsed = parseLogReportArgs({ phase: 'begin', manifest });
    assert.equal(parsed.phase, 'begin');
    if (parsed.phase !== 'begin') return;
    assert.deepEqual(
        parsed.manifest.sections.map(section => section.name),
        ['app.log', 'state.json']
    );
    assert.equal(parsed.manifest.reason, 'sync-lag');
    assert.equal(parsed.manifest.app.platform_version, 'Android 15');
    assert.deepEqual(parsed.manifest.state, { link: 'lan', last_frame_age_ms: 7300 });
    assert.deepEqual(parsed.manifest.redactions, ['deny-keys']);
    // 未给的字段不出现在结果里（与其它解析器风格一致）。
    const minimal = { ...manifest, state: undefined, redactions: undefined, truncated: undefined };
    const again = parseLogReportArgs({ phase: 'begin', manifest: minimal });
    if (again.phase !== 'begin') return;
    assert.equal('state' in again.manifest, false);
    assert.equal('redactions' in again.manifest, false);
    assert.equal('truncated' in again.manifest, false);
});

test('begin：schema/幂等键/时间/起因/分区名一律严格校验', () => {
    const bad = (patch: Record<string, unknown>) => ({ phase: 'begin', manifest: { ...manifest, ...patch } });
    assert.throws(() => parseLogReportArgs(bad({ schema: 2 })), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs(bad({ idempotency_key: '短' })), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs(bad({ idempotency_key: 'has space here' })), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs(bad({ created_at: '不是时间' })), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs(bad({ reason: 'whatever' })), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs(bad({ sections: [] })), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs(bad({ sections: 'app.log' })), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs({ phase: 'begin', manifest: null }), { code: 'INVALID_REQUEST' });
});

test('begin：分区名是防路径穿越的第一道', () => {
    const section = { name: '../escape', encoding: 'utf8', bytes: 1, sha256: sha('a'), chunks: 1 };
    assert.throws(() => parseLogReportArgs({ phase: 'begin', manifest: { ...manifest, sections: [section] } }), { code: 'INVALID_REQUEST' });
    for (const name of ['App.log', '.hidden', 'a/b', '', 'x'.repeat(65)]) {
        assert.throws(
            () => parseLogReportArgs({ phase: 'begin', manifest: { ...manifest, sections: [{ ...section, name }] } }),
            { code: 'INVALID_REQUEST' },
            `分区名 ${name} 必须被拒`
        );
    }
});

test('begin：分区重复、分片数或总字节超上限都拒绝', () => {
    const twice = [manifest.sections[0], { ...manifest.sections[1], name: 'app.log' }];
    assert.throws(() => parseLogReportArgs({ phase: 'begin', manifest: { ...manifest, sections: twice } }), { code: 'INVALID_REQUEST' });
    const many = Array.from({ length: 9 }, (_, index) => ({ ...manifest.sections[1], name: `s${index}` }));
    assert.throws(() => parseLogReportArgs({ phase: 'begin', manifest: { ...manifest, sections: many } }), { code: 'PAYLOAD_TOO_LARGE' });
    const big = [{ ...manifest.sections[1], bytes: LOG_REPORT_MAX_BYTES + 1 }];
    assert.throws(() => parseLogReportArgs({ phase: 'begin', manifest: { ...manifest, sections: big } }), { code: 'PAYLOAD_TOO_LARGE' });
    const tooManyChunks = [{ ...manifest.sections[1], chunks: 129 }];
    assert.throws(() => parseLogReportArgs({ phase: 'begin', manifest: { ...manifest, sections: tooManyChunks } }), { code: 'PAYLOAD_TOO_LARGE' });
    // 两段各自合法、加起来超预算：按总量拒。
    const half = Math.floor(LOG_REPORT_MAX_BYTES / 2) + 1024;
    const sum = [
        { ...manifest.sections[1], name: 'a', bytes: half },
        { ...manifest.sections[1], name: 'b', bytes: half },
    ];
    assert.throws(() => parseLogReportArgs({ phase: 'begin', manifest: { ...manifest, sections: sum } }), { code: 'PAYLOAD_TOO_LARGE' });
});

test('chunk：utf8 分片只认整段文本，text 与 base64 必须二选一', () => {
    const base = { phase: 'chunk', report_id: 'report-1', section: 'app.log', index: 0, sha256: sha('c') };
    const parsed = parseLogReportArgs({ ...base, text: '{"code":"sync.link"}\n' });
    assert.equal(parsed.phase, 'chunk');
    if (parsed.phase !== 'chunk') return;
    assert.equal(parsed.text, '{"code":"sync.link"}\n');
    assert.equal('base64' in parsed, false);
    assert.throws(() => parseLogReportArgs(base), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs({ ...base, text: 'x', base64: 'eA==' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs({ ...base, text: 1 }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs({ ...base, text: 'x', index: -1 }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs({ ...base, text: 'x', index: 128 }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs({ ...base, text: 'x', sha256: 'not-a-hash' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs({ ...base, text: 'x', section: 'App.LOG' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs({ ...base, text: 'x', report_id: 'has space' }), { code: 'INVALID_REQUEST' });
});

test('chunk：单片超 96 KiB 按 PAYLOAD_TOO_LARGE 拒，不靠控制帧兜底', () => {
    const base = { phase: 'chunk', report_id: 'report-1', section: 'app.log', index: 0, sha256: sha('d') };
    const justOver = 'x'.repeat(LOG_REPORT_MAX_CHUNK_BYTES + 1);
    assert.throws(() => parseLogReportArgs({ ...base, text: justOver }), { code: 'PAYLOAD_TOO_LARGE' });
    const justUnder = 'x'.repeat(LOG_REPORT_MAX_CHUNK_BYTES);
    assert.equal(parseLogReportArgs({ ...base, text: justUnder }).phase, 'chunk');
    // base64 按解码后大小判：4/3 膨胀后刚好超限的那一片要被拒。
    const encoded = 'A'.repeat(Math.ceil(LOG_REPORT_MAX_CHUNK_BYTES / 3) * 4 + 8);
    assert.throws(() => parseLogReportArgs({ ...base, base64: encoded }), { code: 'PAYLOAD_TOO_LARGE' });
});

test('chunk：整帧超控制帧预算时先按 PAYLOAD_TOO_LARGE 拒', () => {
    const padded = { phase: 'chunk', report_id: 'report-1', section: 'app.log', index: 0, sha256: sha('e'), text: 'x', pad: 'y'.repeat(MAX_CONTROL_BYTES) };
    assert.throws(() => parseLogReportArgs(padded), { code: 'PAYLOAD_TOO_LARGE' });
});

test('commit / abort：只认 report_id；未知 phase 与畸形体一律 INVALID_REQUEST', () => {
    assert.deepEqual(parseLogReportArgs({ phase: 'commit', report_id: 'report-1' }), { phase: 'commit', report_id: 'report-1' });
    assert.deepEqual(parseLogReportArgs({ phase: 'abort', report_id: 'report-1' }), { phase: 'abort', report_id: 'report-1' });
    assert.throws(() => parseLogReportArgs({ phase: 'commit' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs({ phase: 'abort', report_id: '' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs({ phase: 'delete', report_id: 'report-1' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs({ report_id: 'report-1' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs(null), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogReportArgs(['begin']), { code: 'INVALID_REQUEST' });
});
