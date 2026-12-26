import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRequest, negotiate, ProtocolError, byteLength } from '../src/index.ts';
import {
    parseTeamTasksRequest,
    TEAM_CAPABILITY,
    capabilitiesFor,
    capabilities,
    WIRE_MINOR,
    DELIVERABLE_META_CAPABILITY,
    WORKSPACE_TEXT_FILES_CAPABILITY,
    HOST_IDENTITY_CAPABILITY,
    STREAM_HEARTBEAT_CAPABILITY,
    DIRECTORY_PAGE_SIZE_CAPABILITY,
    DIRECTORY_PAGE_MAX_SIZE,
} from '../src/index.ts';
import { readReceipt } from './fixtures/legacy-consumer.ts';

test('negotiates supported major and refuses incompatible peers', () => {
    assert.deepEqual(negotiate([{ major: 1, minor: 2 }]), { major: 1, minor: 2 });
    // 客户端说得比我们高：取本构建的最高 minor（minor 5 起有计划模式）。
    assert.deepEqual(negotiate([{ major: 1, minor: 9 }]), { major: 1, minor: 9 });
    assert.throws(() => negotiate([{ major: 2, minor: 0 }]), { code: 'UNSUPPORTED_PROTOCOL' });
});
test('validates commands, strips extensions, rejects malformed and oversized input', () => {
    const parsed = parseRequest('prompt', { command_id: 'cmd', session_id: 'session', text: 'hello', mode: 'queue', future: true });
    assert.deepEqual(parsed, { command_id: 'cmd', session_id: 'session', text: 'hello', mode: 'queue' });
    assert.throws(() => parseRequest('prompt', { command_id: 'c', session_id: 's', text: '', mode: 'queue' }), ProtocolError);
    assert.throws(() => parseRequest('create', { command_id: 'c', workspace_id: '../outside', cwd: '/tmp' }), ProtocolError);
    assert.throws(() => parseRequest('prompt', { command_id: 'c', session_id: 's', text: '中'.repeat(100000) }), { code: 'PAYLOAD_TOO_LARGE' });
    assert.equal(byteLength('中'), 3);
});
test('approval decisions require authoritative conditional identity', () => {
    assert.throws(() => parseRequest('decide', { command_id: 'c', approval_id: 'a', decision: 'allow_once' }), ProtocolError);
    assert.throws(
        () => parseRequest('decide', { command_id: 'c', approval_id: 'a', session_id: 's', version: 'v', action_hash: 'h', decision: 'always' }),
        ProtocolError
    );
    // 不可绑定的卡片没有 action_hash：缺省与字面 null 等价（0.6.29 客户端会省略这个键）。
    const denied = { command_id: 'c', session_id: 's', approval_id: 'a', version: 'v', decision: 'deny' };
    assert.equal(parseRequest('decide', denied).action_hash, null);
    assert.equal(parseRequest('decide', { ...denied, action_hash: null }).action_hash, null);
    // 类型错误仍然拒绝：只有缺省/null 是"没有绑定"，不是任意值都能当 null。
    assert.throws(() => parseRequest('decide', { ...denied, action_hash: 7 }), ProtocolError);
});
test('independent older consumer ignores additive receipt fields', () => {
    assert.deepEqual(readReceipt({ command_id: 'c', state: 'accepted', result: {}, error: null, future_minor: { extra: true } }), { id: 'c', accepted: true });
});

test('plan review and plan mode commands validate strictly', () => {
    const answer = parseRequest('answerPlan', { command_id: 'c', session_id: 's', question_id: 'q', version: 'v', decision: 'approve', extra: 1 });
    assert.deepEqual(answer, { command_id: 'c', session_id: 's', question_id: 'q', version: 'v', decision: 'approve' });
    // 计划模式开关：缺省 false（老客户端的"退出"语义），只有字面 true 才进入。
    assert.deepEqual(parseRequest('setPlanMode', { command_id: 'c', session_id: 's', extra: 1 }), { command_id: 'c', session_id: 's', active: false });
    assert.deepEqual(parseRequest('setPlanMode', { command_id: 'c', session_id: 's', active: true }), { command_id: 'c', session_id: 's', active: true });
    assert.deepEqual(parseRequest('setPlanMode', { command_id: 'c', session_id: 's', active: 'yes' }), { command_id: 'c', session_id: 's', active: false });
    // 只接受两个决策值；缺身份字段一律拒绝。
    assert.throws(() => parseRequest('answerPlan', { command_id: 'c', session_id: 's', question_id: 'q', version: 'v', decision: 'always' }), {
        code: 'INVALID_REQUEST',
    });
    assert.throws(() => parseRequest('answerPlan', { command_id: 'c', session_id: 's', version: 'v', decision: 'approve' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseRequest('answerPlan', { command_id: 'c', session_id: 's', question_id: 'q', decision: 'approve' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseRequest('setPlanMode', { command_id: 'c' }), { code: 'INVALID_REQUEST' });
    // 超长身份字段（version 上限 64）不进入宿主。
    assert.throws(() => parseRequest('answerPlan', { command_id: 'c', session_id: 's', question_id: 'q', version: 'v'.repeat(65), decision: 'approve' }), {
        code: 'INVALID_REQUEST',
    });
});

test('team mode command and read requests validate strictly', () => {
    // 团队协作开关（wire minor 28）：缺省即关闭；只有字面布尔被接受。
    assert.deepEqual(parseRequest('setTeamMode', { command_id: 'c', session_id: 's' }), { command_id: 'c', session_id: 's', enabled: false });
    assert.deepEqual(parseRequest('setTeamMode', { command_id: 'c', session_id: 's', enabled: true, extra: 1 }), {
        command_id: 'c',
        session_id: 's',
        enabled: true,
    });
    assert.deepEqual(parseRequest('setTeamMode', { command_id: 'c', session_id: 's', enabled: false }), { command_id: 'c', session_id: 's', enabled: false });
    // 字符串/数字不做静默降级：这一位直接决定宿主是否共享任务板，猜错代价比报错大。
    assert.throws(() => parseRequest('setTeamMode', { command_id: 'c', session_id: 's', enabled: 'true' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseRequest('setTeamMode', { command_id: 'c', session_id: 's', enabled: 1 }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseRequest('setTeamMode', { session_id: 's' }), { code: 'INVALID_REQUEST' });
    // 任务读取只认会话 id，畸形 id 不进入宿主。
    assert.deepEqual(parseTeamTasksRequest({ session_id: 'session', extra: 1 }), { session_id: 'session' });
    assert.throws(() => parseTeamTasksRequest({ session_id: '../x' }), { code: 'INVALID_REQUEST' });
});

test('team capability is advertised from minor 28 only', () => {
    assert.equal(WIRE_MINOR, 37);
    assert.equal(capabilitiesFor(28).includes(TEAM_CAPABILITY), true);
    // minor 27 的宿主不该看到这一位：手机据此整项隐藏入口。
    assert.equal(capabilitiesFor(27).includes(TEAM_CAPABILITY), false);
    assert.equal(capabilities.includes(TEAM_CAPABILITY), true);
});

test('deliverable metadata and text preview are advertised from minor 31 only', () => {
    // minor 30 的宿主不该看到这两位：手机据此退回"无体积、只能看图"的形态。
    assert.equal(capabilitiesFor(30).includes(DELIVERABLE_META_CAPABILITY), false);
    assert.equal(capabilitiesFor(30).includes(WORKSPACE_TEXT_FILES_CAPABILITY), false);
    assert.equal(capabilitiesFor(31).includes(DELIVERABLE_META_CAPABILITY), true);
    assert.equal(capabilitiesFor(31).includes(WORKSPACE_TEXT_FILES_CAPABILITY), true);
    assert.equal(capabilities.includes(DELIVERABLE_META_CAPABILITY), true);
    assert.equal(capabilities.includes(WORKSPACE_TEXT_FILES_CAPABILITY), true);
});

test('host identity is advertised from minor 32 only', () => {
    // minor 31 的宿主不会下发 host 块：手机必须继续回落到入口地址。
    assert.equal(capabilitiesFor(31).includes(HOST_IDENTITY_CAPABILITY), false);
    assert.equal(capabilitiesFor(32).includes(HOST_IDENTITY_CAPABILITY), true);
    assert.equal(capabilities.includes(HOST_IDENTITY_CAPABILITY), true);
});

test('stream heartbeat is advertised from minor 33 only', () => {
    // minor 32 的宿主没有客户端心跳，手机不能带 stream_id 或发心跳 RPC。
    assert.equal(capabilitiesFor(32).includes(STREAM_HEARTBEAT_CAPABILITY), false);
    assert.equal(capabilitiesFor(33).includes(STREAM_HEARTBEAT_CAPABILITY), true);
    assert.equal(capabilities.includes(STREAM_HEARTBEAT_CAPABILITY), true);
});

test('directory page size is advertised from minor 34 only', () => {
    // minor 33 的宿主把超过 100 的 page_size 按 INVALID_REQUEST 拒绝：手机必须按
    // hello 里读到的上限要页，不能自己决定用多大的页。
    assert.equal(capabilitiesFor(33).includes(DIRECTORY_PAGE_SIZE_CAPABILITY), false);
    assert.equal(capabilitiesFor(34).includes(DIRECTORY_PAGE_SIZE_CAPABILITY), true);
    assert.equal(capabilities.includes(DIRECTORY_PAGE_SIZE_CAPABILITY), true);
    assert.equal(DIRECTORY_PAGE_MAX_SIZE, 500);
    assert.deepEqual(negotiate([{ major: 1, minor: 99 }]), { major: 1, minor: 37 });
});
