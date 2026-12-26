import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { MAX_GOAL_OBJECTIVE_CHARS, SESSION_GOAL_CAPABILITY, WIRE_MINOR, capabilitiesFor, negotiate, parseRequest } from '../src/index.ts';

test('goal capability is advertised from minor 35 only', () => {
    assert.equal(WIRE_MINOR, 37);
    assert.equal(capabilitiesFor(34).includes(SESSION_GOAL_CAPABILITY), false);
    assert.equal(capabilitiesFor(35).includes(SESSION_GOAL_CAPABILITY), true);
    assert.deepEqual(negotiate([{ major: 1, minor: 99 }]), { major: 1, minor: 37 });
});

test('setGoal splits objective actions from control actions', () => {
    assert.deepEqual(
        parseRequest('setGoal', {
            command_id: 'c',
            session_id: 's',
            action: 'create',
            objective: '  完成离线缓存重构  ',
            extra: true,
        }),
        { command_id: 'c', session_id: 's', action: 'create', objective: '完成离线缓存重构' }
    );
    assert.deepEqual(parseRequest('setGoal', { command_id: 'c', session_id: 's', action: 'pause' }), { command_id: 'c', session_id: 's', action: 'pause' });
    // 控制动作带目标内容是请求畸形，不能静默吞掉目标正文。
    assert.throws(() => parseRequest('setGoal', { command_id: 'c', session_id: 's', action: 'pause', objective: 'x' }), { code: 'INVALID_REQUEST' });
});

test('setGoal rejects missing, empty, oversized and unknown inputs', () => {
    assert.throws(() => parseRequest('setGoal', { command_id: 'c', session_id: 's', action: 'create' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseRequest('setGoal', { command_id: 'c', session_id: 's', action: 'edit', objective: '   ' }), { code: 'INVALID_REQUEST' });
    assert.throws(
        () =>
            parseRequest('setGoal', {
                command_id: 'c',
                session_id: 's',
                action: 'create',
                objective: 'x'.repeat(MAX_GOAL_OBJECTIVE_CHARS + 1),
            }),
        { code: 'INVALID_REQUEST' }
    );
    assert.throws(() => parseRequest('setGoal', { command_id: 'c', session_id: 's', action: 'complete' }), { code: 'INVALID_REQUEST' });
});

test('schema names the goal snapshot, request and result', async () => {
    const schema = JSON.parse(await readFile(new URL('../schema/mobile.v1.schema.json', import.meta.url), 'utf8')) as {
        $defs: Record<string, unknown>;
    };
    assert.ok(schema.$defs.goalState !== undefined);
    assert.ok(schema.$defs.setGoal !== undefined);
    assert.ok(schema.$defs.setGoalResult !== undefined);
    assert.ok(schema.$defs.goalBlockReason !== undefined);
});
