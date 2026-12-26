// 压缩命令（wire minor 14）：请求形状与能力档位。
//
// 这里断言的是"形状"而不是"压缩做得对不对"：宿主侧行为在
// `packages/dsh-remote/test/compaction-*.test.ts` 里验，客户端行为在 Flutter 测试里验。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CONTROL_BYTES, SESSION_COMPACT_CAPABILITY, WIRE_MINOR, capabilitiesFor, negotiate, parseRequest } from '../src/index.ts';

test('压缩请求：只认 command_id + session_id，多余字段一律丢弃', () => {
    assert.deepEqual(parseRequest('compact', { command_id: 'c1', session_id: 's1' }), { command_id: 'c1', session_id: 's1' });
    // 线上不接受"压多少/压哪段"这类参数：宿主唯一的手动压缩入口就没有这些开关。
    assert.deepEqual(parseRequest('compact', { command_id: 'c1', session_id: 's1', args: 'now', range: 3, force: true }), {
        command_id: 'c1',
        session_id: 's1',
    });
});

test('压缩请求：缺 command_id / session_id 或形状畸形一律 INVALID_REQUEST', () => {
    assert.throws(() => parseRequest('compact', {}), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseRequest('compact', { session_id: 's1' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseRequest('compact', { command_id: 'c1' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseRequest('compact', { command_id: 'c 1', session_id: 's1' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseRequest('compact', { command_id: 'c1', session_id: '' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseRequest('compact', null), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseRequest('compact', ['c1', 's1']), { code: 'INVALID_REQUEST' });
});

test('压缩请求也受控制帧字节预算约束', () => {
    const huge = { command_id: 'c1', session_id: 's1', pad: 'x'.repeat(MAX_CONTROL_BYTES) };
    assert.throws(() => parseRequest('compact', huge), { code: 'PAYLOAD_TOO_LARGE' });
});

test('压缩能力位：minor 14 才出现，且不改变 13 及以下的能力集合', () => {
    // 断言"这一档存在"而不是钉死构建的最高档：后续 minor 继续加能力时这条不该红。
    assert.ok(WIRE_MINOR >= 14, `WIRE_MINOR 至少 14，实际 ${WIRE_MINOR}`);
    assert.deepEqual(negotiate([{ major: 1, minor: 14 }]), { major: 1, minor: 14 });
    // 老客户端（minor 13）协商回 13：看不到压缩能力，行为与之前完全一致。
    assert.deepEqual(negotiate([{ major: 1, minor: 13 }]), { major: 1, minor: 13 });
    assert.equal(capabilitiesFor(13).includes(SESSION_COMPACT_CAPABILITY), false);
    assert.equal(capabilitiesFor(14).includes(SESSION_COMPACT_CAPABILITY), true);
    const older = new Set(capabilitiesFor(13));
    for (const name of older) assert.equal(capabilitiesFor(14).includes(name), true, `minor 14 丢了 ${name}`);
    assert.deepEqual(
        [...capabilitiesFor(14)].filter(name => !older.has(name)),
        [SESSION_COMPACT_CAPABILITY]
    );
});
