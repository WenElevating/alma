import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    LOG_CAPABILITY,
    LOG_CODES,
    LOG_LEVELS,
    LOG_LIMITS,
    LOG_SCHEMA_VERSION,
    WIRE_MINOR,
    ENDPOINT_CAPABILITY,
    PLAN_WRITE_CAPABILITY,
    QUEUE_CAPABILITY,
    ATTACHMENT_UPLOAD_CAPABILITY,
    WORKSPACE_IMAGE_CAPABILITY,
    USER_QUESTION_CAPABILITY,
    BLANK_SESSION_CAPABILITY,
    BLANK_SESSION_REUSE_CAPABILITY,
    SESSION_STATS_CAPABILITY,
    SESSION_COMPACT_CAPABILITY,
    LOG_REPORT_CAPABILITY,
    WORKSPACE_RELATIVE_IMAGE_CAPABILITY,
    DIRECTORY_STREAM_CAPABILITY,
    TURN_OUTCOME_CAPABILITY,
    WORKSPACE_CREATE_CAPABILITY,
    WORKSPACE_PICK_CAPABILITY,
    WORKSPACE_BROWSE_CAPABILITY,
    capabilitiesFor,
    isLogEntry,
    isLogLevel,
    isLogLevelAtLeast,
    negotiate,
    parseLogBundleArgs,
    parseLogTailArgs,
} from '../src/index.ts';

const entry = {
    v: LOG_SCHEMA_VERSION,
    seq: 1,
    at: '2026-11-11T00:00:00.000Z',
    mono: 12,
    side: 'mobile',
    level: 'info',
    code: LOG_CODES.settingsApply,
    scope: 'settings',
    trace_id: 't1',
    span_id: 's1',
    session_id: 'sess-1',
    data: { preset: 'danger-full-access' },
};

/** 历史诊断稳定事件须跨端保持同名、互异，并能作为合法移动日志导出。 */
test('历史诊断：操作、阶段与异常事件可通过日志协议导出', () => {
    const codes = [
        [LOG_CODES.historyOperationStarted, 'history.operation.started'],
        [LOG_CODES.historyOperationFinished, 'history.operation.finished'],
        [LOG_CODES.historyStageRecorded, 'history.stage.recorded'],
        [LOG_CODES.historyInvariantFailed, 'history.invariant.failed'],
    ] as const;
    assert.equal(new Set(codes.map(([code]) => code)).size, 4);
    for (const [code, expected] of codes) {
        assert.equal(code, expected);
        assert.equal(isLogEntry({ ...entry, code, scope: 'history' }), true);
        const parsed = parseLogBundleArgs({ app: { entries: [{ ...entry, code, scope: 'history' }] } });
        assert.equal(parsed.app?.entries[0]?.code, expected);
    }
});

/** 验证仍受支持的能力按 minor 追加，已停用的旧图片能力不再宣告。 */
test('能力协商：能力按 minor 逐档追加，旧图片能力停发', () => {
    assert.equal(WIRE_MINOR, 37);
    assert.equal(capabilitiesFor(0).includes(LOG_CAPABILITY), false);
    assert.equal(capabilitiesFor(1).includes(LOG_CAPABILITY), false);
    assert.equal(capabilitiesFor(2).includes(LOG_CAPABILITY), true);
    // minor 3 追加 approval-count；minor 2 不应看到它。
    assert.equal(capabilitiesFor(2).includes('approval-count'), false);
    assert.equal(capabilitiesFor(3).includes('approval-count'), true);
    // 旧图片读取能力已经停发，低 minor 不再拿到不可安全服务的入口。
    assert.equal(capabilitiesFor(3).includes('attachment-images'), false);
    assert.equal(capabilitiesFor(4).includes('attachment-images'), false);
    // minor 5 追加 plan-mode；minor 4 不应看到它。
    assert.equal(capabilitiesFor(4).includes('plan-mode'), false);
    assert.equal(capabilitiesFor(5).includes('plan-mode'), true);
    // minor 7 追加 endpoint-candidates（hello 下发候选入口）；minor 6 不应看到它。
    assert.equal(capabilitiesFor(6).includes(ENDPOINT_CAPABILITY), false);
    assert.equal(capabilitiesFor(7).includes(ENDPOINT_CAPABILITY), true);
    // 同一档追加剧计划写入：minor 6 及以下只能退出计划模式。
    assert.equal(capabilitiesFor(6).includes(PLAN_WRITE_CAPABILITY), false);
    assert.equal(capabilitiesFor(7).includes(PLAN_WRITE_CAPABILITY), true);
    // minor 8 追加待发队列：minor 7 及以下看不见队列。
    assert.equal(capabilitiesFor(7).includes(QUEUE_CAPABILITY), false);
    assert.equal(capabilitiesFor(8).includes(QUEUE_CAPABILITY), true);
    // minor 9 追加附件上传：minor 8 及以下不能收图。
    assert.equal(capabilitiesFor(8).includes(ATTACHMENT_UPLOAD_CAPABILITY), false);
    assert.equal(capabilitiesFor(9).includes(ATTACHMENT_UPLOAD_CAPABILITY), true);
    // minor 10 追加空白会话：minor 9 既看不到 blank 标记，也不能在 create 里复用。
    assert.equal(capabilitiesFor(9).includes(BLANK_SESSION_CAPABILITY), false);
    assert.equal(capabilitiesFor(9).includes(BLANK_SESSION_REUSE_CAPABILITY), false);
    assert.equal(capabilitiesFor(10).includes(BLANK_SESSION_CAPABILITY), true);
    assert.equal(capabilitiesFor(10).includes(BLANK_SESSION_REUSE_CAPABILITY), true);
    // minor 11 追加会话统计：minor 10 的详情里没有 stats。
    assert.equal(capabilitiesFor(10).includes(SESSION_STATS_CAPABILITY), false);
    assert.equal(capabilitiesFor(11).includes(SESSION_STATS_CAPABILITY), true);
    // minor 12 追加工作区图片：minor 11 只能把本地路径图显示成占位。
    assert.equal(capabilitiesFor(11).includes(WORKSPACE_IMAGE_CAPABILITY), false);
    assert.equal(capabilitiesFor(12).includes(WORKSPACE_IMAGE_CAPABILITY), true);
    // minor 13 追加回答提问：minor 12 只能看着「等待你的操作」那一行。
    assert.equal(capabilitiesFor(12).includes(USER_QUESTION_CAPABILITY), false);
    assert.equal(capabilitiesFor(13).includes(USER_QUESTION_CAPABILITY), true);
    // minor 14 追加压缩：minor 13 既没有 RPC，也不能在指令面板里启用它。
    assert.equal(capabilitiesFor(13).includes(SESSION_COMPACT_CAPABILITY), false);
    assert.equal(capabilitiesFor(14).includes(SESSION_COMPACT_CAPABILITY), true);
    // minor 15 追加报告上报：minor 14 只能取回 200 KiB 合并包，不能传落盘文件。
    assert.equal(capabilitiesFor(14).includes(LOG_REPORT_CAPABILITY), false);
    assert.equal(capabilitiesFor(15).includes(LOG_REPORT_CAPABILITY), true);
    // minor 16 追加相对路径图片：minor 15 只能把相对路径显示成占位。
    assert.equal(capabilitiesFor(15).includes(WORKSPACE_RELATIVE_IMAGE_CAPABILITY), false);
    assert.equal(capabilitiesFor(16).includes(WORKSPACE_RELATIVE_IMAGE_CAPABILITY), true);
    // minor 17 追加目录推送：minor 16 只能轮询列表。
    assert.equal(capabilitiesFor(16).includes(DIRECTORY_STREAM_CAPABILITY), false);
    assert.equal(capabilitiesFor(17).includes(DIRECTORY_STREAM_CAPABILITY), true);
    // 同理：17 只比 16 多目录推送这一位。
    assert.deepEqual(
        [...capabilitiesFor(17)].filter(name => !new Set(capabilitiesFor(16)).has(name)),
        [DIRECTORY_STREAM_CAPABILITY]
    );
    // minor 18 追加结束原因：minor 17 的行里没有 last_turn，也就没有会话结束提醒。
    assert.equal(capabilitiesFor(17).includes(TURN_OUTCOME_CAPABILITY), false);
    assert.equal(capabilitiesFor(18).includes(TURN_OUTCOME_CAPABILITY), true);
    assert.deepEqual(
        [...capabilitiesFor(18)].filter(name => !new Set(capabilitiesFor(17)).has(name)),
        [TURN_OUTCOME_CAPABILITY]
    );
    // minor 19 追加工作区管理：minor 18 看不到入口，19 才拿到两位。
    assert.equal(capabilitiesFor(18).includes(WORKSPACE_CREATE_CAPABILITY), false);
    assert.equal(capabilitiesFor(18).includes(WORKSPACE_PICK_CAPABILITY), false);
    assert.equal(capabilitiesFor(19).includes(WORKSPACE_CREATE_CAPABILITY), true);
    assert.equal(capabilitiesFor(19).includes(WORKSPACE_PICK_CAPABILITY), true);
    assert.deepEqual(
        [...capabilitiesFor(19)].filter(name => !new Set(capabilitiesFor(18)).has(name)),
        [WORKSPACE_CREATE_CAPABILITY, WORKSPACE_PICK_CAPABILITY]
    );
    // minor 20 追加手机浏览电脑目录：19 只认已登记工作区。
    assert.equal(capabilitiesFor(19).includes(WORKSPACE_BROWSE_CAPABILITY), false);
    assert.equal(capabilitiesFor(20).includes(WORKSPACE_BROWSE_CAPABILITY), true);
    assert.deepEqual(
        [...capabilitiesFor(20)].filter(name => !new Set(capabilitiesFor(19)).has(name)),
        [WORKSPACE_BROWSE_CAPABILITY]
    );
    // 老档位不因新增一档而丢能力：14 能看到 13 的全部，且只多出压缩这一位。
    const at14 = new Set(capabilitiesFor(14));
    for (const name of capabilitiesFor(13)) assert.equal(at14.has(name), true, `minor 14 丢了 ${name}`);
    assert.deepEqual(
        [...capabilitiesFor(15)].filter(name => !at14.has(name)),
        [LOG_REPORT_CAPABILITY]
    );
    // 同理：16 只比 15 多相对路径图片这一位。
    assert.deepEqual(
        [...capabilitiesFor(16)].filter(name => !new Set(capabilitiesFor(15)).has(name)),
        [WORKSPACE_RELATIVE_IMAGE_CAPABILITY]
    );
    // 老档位的能力一个字都不少。
    assert.deepEqual(capabilitiesFor(1), [
        'device-auth',
        'session-control',
        'session-settings',
        'permission-presets',
        'approval-conditional',
        'follow-baseline',
        'session-sync',
        'cursor-ack',
    ]);
    assert.deepEqual(capabilitiesFor(2), [
        'device-auth',
        'session-control',
        'session-settings',
        'permission-presets',
        'approval-conditional',
        'follow-baseline',
        'session-sync',
        'cursor-ack',
        LOG_CAPABILITY,
    ]);
    assert.deepEqual(negotiate([{ major: 1, minor: 1 }]), { major: 1, minor: 1 });
    assert.deepEqual(negotiate([{ major: 1, minor: 2 }]), { major: 1, minor: 2 });
    assert.deepEqual(negotiate([{ major: 1, minor: 9 }]), { major: 1, minor: 9 });
    assert.deepEqual(negotiate([{ major: 1, minor: 10 }]), { major: 1, minor: 10 });
});

test('级别：字面值、严重度与阈值比较', () => {
    assert.deepEqual([...LOG_LEVELS], ['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
    assert.equal(isLogLevel('warn'), true);
    assert.equal(isLogLevel('warning'), false);
    assert.equal(isLogLevelAtLeast('error', 'warn'), true);
    assert.equal(isLogLevelAtLeast('info', 'warn'), false);
});

test('isLogEntry：接受真实形状，拒绝缺字段与越界值', () => {
    assert.equal(isLogEntry(entry), true);
    assert.equal(isLogEntry({ ...entry, error: { name: 'Error', message: 'boom' } }), true);
    assert.equal(isLogEntry({ ...entry, build: { app: '0.1.15+16' } }), true);
    assert.equal(isLogEntry({ ...entry, dropped: 3 }), true);
    // 缺字段
    assert.equal(isLogEntry({ ...entry, at: undefined }), false);
    assert.equal(isLogEntry({ ...entry, code: '' }), false);
    // 侧别与级别
    assert.equal(isLogEntry({ ...entry, side: 'cloud' }), false);
    assert.equal(isLogEntry({ ...entry, level: 'fatal-ish' }), false);
    // 上限
    assert.equal(isLogEntry({ ...entry, code: 'x'.repeat(LOG_LIMITS.maxCodeLength + 1) }), false);
    assert.equal(isLogEntry({ ...entry, scope: 'x'.repeat(LOG_LIMITS.maxScopeLength + 1) }), false);
    // 时间与嵌套
    assert.equal(isLogEntry({ ...entry, at: 'not-a-time' }), false);
    assert.equal(isLogEntry({ ...entry, data: [] }), false);
    assert.equal(isLogEntry({ ...entry, error: { name: 'Error' } }), false);
    assert.equal(isLogEntry(null), false);
    assert.equal(isLogEntry('entry'), false);
});

test('parseLogTailArgs：省略即无过滤，非法值一律 INVALID_REQUEST', () => {
    assert.deepEqual(parseLogTailArgs(undefined), {});
    assert.deepEqual(parseLogTailArgs({}), {});
    assert.deepEqual(parseLogTailArgs({ after_seq: 0, level: 'warn', trace_id: 't1', session_id: 's1', max: 10 }), {
        after_seq: 0,
        level: 'warn',
        trace_id: 't1',
        session_id: 's1',
        max: 10,
    });
    assert.throws(() => parseLogTailArgs({ after_seq: -1 }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogTailArgs({ after_seq: 1.5 }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogTailArgs({ level: 'verbose' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogTailArgs({ max: 0 }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogTailArgs({ max: 5000 }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogTailArgs({ trace_id: 'bad value' }), { code: 'INVALID_REQUEST' });
});

test('parseLogBundleArgs：手机端条目必须是合法手机侧记录且不超预算', () => {
    assert.deepEqual(parseLogBundleArgs(undefined), {});
    const parsed = parseLogBundleArgs({ app: { entries: [entry], build: { app: '0.1.15+16' }, state: { route: '/sessions' } } });
    assert.equal(parsed.app?.entries.length, 1);
    assert.deepEqual(parsed.app?.build, { app: '0.1.15+16' });
    // 宿主侧记录不能冒充手机端
    assert.throws(() => parseLogBundleArgs({ app: { entries: [{ ...entry, side: 'host' }] } }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogBundleArgs({ app: { entries: [{ ...entry, seq: 'x' }] } }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseLogBundleArgs({ app: { entries: 'nope' } }), { code: 'INVALID_REQUEST' });
    const many = Array.from({ length: 2001 }, (_, index) => ({ ...entry, seq: index }));
    assert.throws(() => parseLogBundleArgs({ app: { entries: many } }), { code: 'PAYLOAD_TOO_LARGE' });
});
