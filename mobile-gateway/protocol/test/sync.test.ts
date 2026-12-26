import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    parseSyncCursor,
    parseSyncRequest,
    parseAckRequest,
    isSyncFrame,
    RESET_REASONS,
    capabilitiesFor,
    negotiate,
    ProtocolError,
    SYNC_HEARTBEAT_CAPABILITY,
} from '../src/index.ts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(readFileSync(join(here, '../schema/mobile.v1.schema.json'), 'utf8'));

const cursor = { log_generation: 'gen-1', coverage_id: 'cov-1', coverage_start_seq: 0, applied_through_seq: 41 };

/** Minimal draft-2020-12 subset validator covering the constructs the protocol schema uses. */
function validateSchema(defs: Record<string, unknown>, node: unknown, value: unknown): string | null {
    if (typeof node !== 'object' || node === null) return 'invalid schema node';
    const s = node as Record<string, unknown>;
    if (typeof s.$ref === 'string') {
        const name = s.$ref.replace('#/$defs/', '');
        if (!(name in defs)) return `unknown $ref ${s.$ref}`;
        return validateSchema(defs, defs[name], value);
    }
    if (Array.isArray(s.oneOf)) {
        const successes = (s.oneOf as unknown[]).filter(entry => validateSchema(defs, entry, value) === null).length;
        if (successes !== 1) return 'oneOf failed';
    }
    if (Array.isArray(s.type)) {
        for (const t of s.type) if (validateSchema(defs, { ...s, type: t }, value) === null) return null;
        return 'type mismatch';
    }
    if (s.const !== undefined) return deepEqual(s.const, value) ? null : 'const mismatch';
    if (s.enum !== undefined) return (s.enum as unknown[]).some(entry => deepEqual(entry, value)) ? null : 'enum mismatch';
    if (s.type === undefined && s.oneOf === undefined && s.$ref === undefined && s.properties === undefined) return null;
    if (s.type === 'object') {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'not an object';
        const record = value as Record<string, unknown>;
        for (const key of (s.required as string[] | undefined) ?? []) {
            if (!(key in record)) return `missing ${key}`;
        }
        const properties = (s.properties ?? {}) as Record<string, unknown>;
        for (const [key, property] of Object.entries(properties)) {
            if (key in record) {
                const problem = validateSchema(defs, property, record[key]);
                if (problem !== null) return `${key}: ${problem}`;
            }
        }
        if (s.additionalProperties === false) {
            for (const key of Object.keys(record)) {
                if (!(key in properties)) return `unexpected ${key}`;
            }
        }
        if (s.not !== undefined && validateSchema(defs, s.not, value) === null) return 'excluded by not';
        if (s.const !== undefined && !deepEqual(s.const, value)) return 'const mismatch';
        return null;
    }
    if (s.type === 'string') {
        if (typeof value !== 'string') return 'not a string';
        if (typeof s.minLength === 'number' && value.length < s.minLength) return 'too short';
        if (typeof s.maxLength === 'number' && value.length > s.maxLength) return 'too long';
        if (typeof s.pattern === 'string' && !new RegExp(s.pattern).test(value)) return 'pattern mismatch';
        return null;
    }
    if (s.type === 'array') {
        if (!Array.isArray(value)) return 'not an array';
        if (s.items !== undefined) {
            for (const item of value) {
                const problem = validateSchema(defs, s.items, item);
                if (problem !== null) return `item: ${problem}`;
            }
        }
        return null;
    }
    if (s.type === 'integer') {
        if (!Number.isSafeInteger(value)) return 'not an integer';
        if (typeof s.minimum === 'number' && (value as number) < s.minimum) return 'below minimum';
        if (typeof s.maximum === 'number' && (value as number) > s.maximum) return 'above maximum';
        return null;
    }
    if (s.type === 'boolean') return typeof value === 'boolean' ? null : 'not a boolean';
    if (s.type === 'number') return typeof value === 'number' && Number.isFinite(value) ? null : 'not a number';
    if (s.enum !== undefined) return (s.enum as unknown[]).some(entry => deepEqual(entry, value)) ? null : 'enum mismatch';
    if (s.type === undefined && s.oneOf !== undefined) {
        const results = (s.oneOf as unknown[]).map(entry => validateSchema(defs, entry, value));
        return results.some(problem => problem === null) ? null : `oneOf failed: ${results.join('; ')}`;
    }
    return 'unhandled schema construct';
}
const schemaOk = (def: string, value: unknown) => validateSchema(schema.$defs as Record<string, unknown>, schema.$defs[def], value);
const schemaFail = (def: string, value: unknown) => validateSchema(schema.$defs as Record<string, unknown>, schema.$defs[def], value);
function deepEqual(a: unknown, b: unknown): boolean {
    try {
        assert.deepStrictEqual(a, b);
        return true;
    } catch {
        return false;
    }
}

test('sync cursor accepts contiguous windows and the dedicated empty-baseline -1', () => {
    assert.deepEqual(parseSyncCursor(cursor), cursor);
    assert.deepEqual(parseSyncCursor({ ...cursor, applied_through_seq: -1 }), { ...cursor, applied_through_seq: -1 });
    assert.deepEqual(parseSyncCursor({ ...cursor, coverage_start_seq: 5, applied_through_seq: 5 }), {
        ...cursor,
        coverage_start_seq: 5,
        applied_through_seq: 5,
    });
    assert.throws(() => parseSyncCursor({ ...cursor, applied_through_seq: -5 }), ProtocolError);
    assert.throws(() => parseSyncCursor({ ...cursor, applied_through_seq: -1, coverage_start_seq: 3 }), ProtocolError);
    assert.throws(() => parseSyncCursor({ ...cursor, coverage_start_seq: 42, applied_through_seq: 41 }), ProtocolError);
    assert.throws(() => parseSyncCursor({ ...cursor, coverage_start_seq: -1 }), ProtocolError);
    assert.throws(() => parseSyncCursor({ ...cursor, applied_through_seq: 1.5 }), ProtocolError);
    assert.throws(() => parseSyncCursor({ ...cursor, log_generation: '' }), ProtocolError);
    assert.throws(() => parseSyncCursor({ ...cursor, coverage_id: undefined }), ProtocolError);
});

test('sync and ack requests validate consumer identity and cursor presence', () => {
    assert.deepEqual(parseSyncRequest({ session_id: 's1', consumer_id: 'tab-a' }), { session_id: 's1', consumer_id: 'tab-a' });
    assert.deepEqual(parseSyncRequest({ session_id: 's1', consumer_id: 'tab-a', cursor }), { session_id: 's1', consumer_id: 'tab-a', cursor });
    assert.throws(() => parseSyncRequest({ session_id: 's1' }), ProtocolError);
    assert.throws(() => parseSyncRequest({ session_id: 's1', consumer_id: 'bad consumer!' }), ProtocolError);
    assert.throws(() => parseSyncRequest({ session_id: 's1', consumer_id: 'tab-a', cursor: { ...cursor, applied_through_seq: -9 } }), ProtocolError);
    assert.deepEqual(parseAckRequest({ session_id: 's1', consumer_id: 'tab-a', subscription_id: 'sub-1', cursor }), {
        session_id: 's1',
        consumer_id: 'tab-a',
        subscription_id: 'sub-1',
        cursor,
    });
    assert.throws(() => parseAckRequest({ session_id: 's1', consumer_id: 'tab-a', cursor }), ProtocolError);
    assert.throws(() => parseAckRequest({ session_id: 's1', consumer_id: 'tab-a', subscription_id: '', cursor }), ProtocolError);
    assert.throws(() => parseAckRequest({ session_id: 's1', consumer_id: 'tab-a', subscription_id: 'sub-1' }), ProtocolError);
});

test('oversized sync and ack payloads are rejected by the control byte budget', () => {
    const huge = 'x'.repeat(300 * 1024);
    assert.throws(() => parseSyncRequest({ session_id: 's1', consumer_id: huge }), ProtocolError);
    assert.throws(() => parseAckRequest({ session_id: 's1', consumer_id: 'tab-a', subscription_id: huge, cursor }), ProtocolError);
});

test('reset reasons are a fixed closed set and unknown frames are rejected', () => {
    assert.deepEqual([...RESET_REASONS].sort(), [
        'continuity_unproven',
        'cursor_out_of_range',
        'generation_changed',
        'history_unavailable',
        'host_restarted',
        'replay_limit',
    ]);
    const started = {
        type: 'session.sync_started',
        session_id: 's1',
        subscription_id: 'sub-1',
        log_generation: 'gen-1',
        coverage_id: 'cov-1',
        coverage_start_seq: 0,
        mode: 'resume',
        target_seq: 41,
    };
    const caught = { type: 'session.caught_up', session_id: 's1', subscription_id: 'sub-1', cursor: 41 };
    const reset = { type: 'session.reset_required', session_id: 's1', reason: 'host_restarted' };
    const event = {
        type: 'session.event',
        session_id: 's1',
        log_generation: 'gen-1',
        seq: 3,
        time: 1,
        event_type: 'turn/start',
        schema_state: 'known',
        payload: {},
    };
    const baseline = { type: 'session.baseline', session_id: 's1', log_generation: 'gen-1', cursor: 2, records: [event], has_more: false };
    const heartbeat = { type: 'session.heartbeat', session_id: 's1', at: 1 };
    assert.equal(isSyncFrame(started), true);
    assert.equal(isSyncFrame({ ...started, mode: 'baseline', target_seq: -1 }), true);
    assert.equal(isSyncFrame(caught), true);
    assert.equal(isSyncFrame({ ...caught, cursor: -1 }), true);
    assert.equal(isSyncFrame(reset), true);
    assert.equal(isSyncFrame(event), true);
    assert.equal(isSyncFrame(baseline), true);
    assert.equal(isSyncFrame(heartbeat), true);
    assert.equal(isSyncFrame({ ...started, mode: 'rewind' }), false);
    assert.equal(isSyncFrame({ ...started, target_seq: -2 }), false);
    assert.equal(isSyncFrame({ ...caught, cursor: -2 }), false);
    assert.equal(isSyncFrame({ ...reset, reason: 'resync' }), false);
    assert.equal(isSyncFrame({ type: 'session.snapshot', session_id: 's1' }), false);
    assert.equal(isSyncFrame({ ...event, seq: -1 }), false);
    // 心跳帧的边界：session_id 与 at 必须合法，未知类型依旧拒绝。
    assert.equal(isSyncFrame({ ...heartbeat, session_id: '' }), false);
    assert.equal(isSyncFrame({ ...heartbeat, at: Number.NaN }), false);
});

test('sync heartbeat is opt-in per request and negotiated from minor 30', () => {
    // 请求参数：只有显式 true 才携带；false / 字符串等同未请求。
    assert.deepEqual(parseSyncRequest({ session_id: 's1', consumer_id: 'tab-a', heartbeat: true }), {
        session_id: 's1',
        consumer_id: 'tab-a',
        heartbeat: true,
    });
    assert.deepEqual(parseSyncRequest({ session_id: 's1', consumer_id: 'tab-a', heartbeat: false }), { session_id: 's1', consumer_id: 'tab-a' });
    assert.deepEqual(parseSyncRequest({ session_id: 's1', consumer_id: 'tab-a', heartbeat: 'yes' }), { session_id: 's1', consumer_id: 'tab-a' });
    // 能力位：minor 29 没有、minor 30 有；老客户端不请求就收不到心跳帧。
    assert.equal(capabilitiesFor(29).includes(SYNC_HEARTBEAT_CAPABILITY), false);
    assert.equal(capabilitiesFor(30).includes(SYNC_HEARTBEAT_CAPABILITY), true);
    assert.deepEqual(negotiate([{ major: 1, minor: 99 }]), { major: 1, minor: 37 });
});

test('minor 0/1 negotiation takes the intersection and gates sync capabilities', () => {
    assert.deepEqual(negotiate([{ major: 1, minor: 0 }]), { major: 1, minor: 0 });
    assert.deepEqual(negotiate([{ major: 1, minor: 1 }]), { major: 1, minor: 1 });
    assert.deepEqual(negotiate([{ major: 1, minor: 2 }]), { major: 1, minor: 2 });
    assert.deepEqual(
        negotiate([
            { major: 1, minor: 9 },
            { major: 1, minor: 0 },
        ]),
        { major: 1, minor: 9 }
    );
    assert.deepEqual(
        negotiate([
            { major: 1, minor: 0 },
            { major: 2, minor: 0 },
        ]),
        { major: 1, minor: 0 }
    );
    assert.throws(() => negotiate([{ major: 2, minor: 0 }]), { code: 'UNSUPPORTED_PROTOCOL' });
    const legacy = ['device-auth', 'session-control', 'session-settings', 'permission-presets', 'approval-conditional', 'follow-baseline'];
    assert.deepEqual(capabilitiesFor(0), legacy);
    assert.deepEqual(capabilitiesFor(1), [...legacy, 'session-sync', 'cursor-ack']);
    // minor 2 起有诊断日志；minor 3 才追加待审批计数。
    assert.equal(capabilitiesFor(2).includes('approval-count'), false);
    assert.equal(capabilitiesFor(3).includes('approval-count'), true);
    // 旧图片附件能力已停发，低 minor 也不能再协商到它。
    assert.equal(capabilitiesFor(3).includes('attachment-images'), false);
    assert.equal(capabilitiesFor(4).includes('attachment-images'), false);
    // minor 5 才追加计划模式能力。
    assert.equal(capabilitiesFor(4).includes('plan-mode'), false);
    assert.equal(capabilitiesFor(5).includes('plan-mode'), true);
});

test('runtime validation and JSON Schema accept and reject the same vectors', () => {
    const accepts: [string, unknown][] = [
        ['syncCursor', cursor],
        ['syncCursor', { ...cursor, applied_through_seq: -1 }],
        ['syncRequest', { session_id: 's1', consumer_id: 'tab-a' }],
        ['syncRequest', { session_id: 's1', consumer_id: 'tab-a', cursor }],
        ['syncRequest', { session_id: 's1', consumer_id: 'tab-a', heartbeat: true }],
        ['ackRequest', { session_id: 's1', consumer_id: 'tab-a', subscription_id: 'sub-1', cursor }],
        [
            'syncStarted',
            {
                type: 'session.sync_started',
                session_id: 's1',
                subscription_id: 'sub-1',
                log_generation: 'gen-1',
                coverage_id: 'cov-1',
                coverage_start_seq: 0,
                mode: 'baseline',
                target_seq: -1,
            },
        ],
        [
            'syncStarted',
            {
                type: 'session.sync_started',
                session_id: 's1',
                subscription_id: 'sub-1',
                log_generation: 'gen-1',
                coverage_id: 'cov-1',
                coverage_start_seq: 3,
                mode: 'resume',
                target_seq: 41,
                heartbeat_ms: 15000,
            },
        ],
        ['caughtUp', { type: 'session.caught_up', session_id: 's1', subscription_id: 'sub-1', cursor: -1 }],
        ['resetRequired', { type: 'session.reset_required', session_id: 's1', reason: 'replay_limit' }],
    ];
    const rejects: [string, unknown][] = [
        ['syncCursor', { ...cursor, applied_through_seq: -5 }],
        ['syncCursor', { ...cursor, coverage_start_seq: -1 }],
        ['syncRequest', { session_id: 's1' }],
        ['syncRequest', { session_id: 's1', consumer_id: 'bad consumer!' }],
        ['ackRequest', { session_id: 's1', consumer_id: 'tab-a', cursor }],
        [
            'syncStarted',
            {
                type: 'session.sync_started',
                session_id: 's1',
                subscription_id: 'sub-1',
                log_generation: 'gen-1',
                coverage_id: 'cov-1',
                coverage_start_seq: 0,
                mode: 'rewind',
                target_seq: 0,
            },
        ],
        ['caughtUp', { type: 'session.caught_up', session_id: 's1', subscription_id: 'sub-1', cursor: -2 }],
        ['resetRequired', { type: 'session.reset_required', session_id: 's1', reason: 'resync' }],
    ];
    for (const [def, value] of accepts) {
        assert.equal(schemaOk(def, value), null, `schema must accept ${def}: ${JSON.stringify(value)}`);
    }
    for (const [def, value] of rejects) {
        assert.notEqual(schemaFail(def, value), null, `schema must reject ${def}: ${JSON.stringify(value)}`);
    }
    const started = {
        type: 'session.sync_started',
        session_id: 's1',
        subscription_id: 'sub-1',
        log_generation: 'gen-1',
        coverage_id: 'cov-1',
        coverage_start_seq: 0,
        mode: 'baseline',
        target_seq: 1,
    };
    const event = { type: 'session.event', session_id: 's1', log_generation: 'gen-1', seq: 1, event_type: 'turn/start', schema_state: 'known', payload: {} };
    const baseline = { type: 'session.baseline', session_id: 's1', log_generation: 'gen-1', cursor: 1, records: [event], has_more: false };
    const assistant = { type: 'assistant.stream', session_id: 's1', payload: { text: 'partial' }, ephemeral: true };
    const sharedValidFrames: unknown[] = [
        event,
        baseline,
        assistant,
        started,
        { type: 'session.caught_up', session_id: 's1', subscription_id: 'sub-1', cursor: 1 },
        { type: 'session.reset_required', session_id: 's1', reason: 'host_restarted' },
        { type: 'session.heartbeat', session_id: 's1', at: 1 },
    ];
    for (const [def, value] of [
        ['event', event],
        ['sessionBaseline', baseline],
        ['assistantStream', assistant],
        ...sharedValidFrames.map(value => ['syncFrame', value] as [string, unknown]),
    ] as [string, unknown][]) {
        assert.equal(schemaOk(def, value), null, `schema must accept ${def}: ${JSON.stringify(value)}`);
        assert.equal(isSyncFrame(value), true, `runtime must accept ${def}: ${JSON.stringify(value)}`);
    }
    const sharedInvalidFrames: { def: string; value: unknown }[] = [
        { def: 'assistantStream', value: { ...assistant, payload: [] } },
        { def: 'sessionBaseline', value: { ...baseline, session_id: '' } },
        { def: 'sessionBaseline', value: { ...baseline, records: [{ ...event, payload: [] }] } },
        { def: 'event', value: { ...event, time: 'not-a-number' } },
    ];
    for (const { def, value } of sharedInvalidFrames) {
        assert.notEqual(schemaFail(def, value), null, `schema must reject ${def}: ${JSON.stringify(value)}`);
        assert.notEqual(schemaFail('syncFrame', value), null, `sync frame schema must reject ${JSON.stringify(value)}`);
        assert.equal(isSyncFrame(value), false, `runtime must reject ${JSON.stringify(value)}`);
    }
    const sharedInvalid: { def: string; value: unknown; runtime: () => unknown }[] = [
        {
            def: 'syncCursor',
            value: { ...cursor, coverage_start_seq: 3, applied_through_seq: -1 },
            runtime: () => {
                parseSyncCursor({ ...cursor, coverage_start_seq: 3, applied_through_seq: -1 });
                return true;
            },
        },
        {
            def: 'syncCursor',
            value: { ...cursor, applied_through_seq: Number.MAX_SAFE_INTEGER + 1 },
            runtime: () => {
                parseSyncCursor({ ...cursor, applied_through_seq: Number.MAX_SAFE_INTEGER + 1 });
                return true;
            },
        },
        { def: 'syncStarted', value: { ...started, session_id: '' }, runtime: () => isSyncFrame({ ...started, session_id: '' }) },
        {
            def: 'syncStarted',
            value: { ...started, target_seq: Number.MAX_SAFE_INTEGER + 1 },
            runtime: () => isSyncFrame({ ...started, target_seq: Number.MAX_SAFE_INTEGER + 1 }),
        },
    ];
    for (const vector of sharedInvalid) {
        let runtimeAccepted = false;
        try {
            runtimeAccepted = vector.runtime() !== false;
        } catch {
            /* The validator may throw on invalid input. */
        }
        assert.equal(runtimeAccepted, false, `runtime must reject ${vector.def}: ${JSON.stringify(vector.value)}`);
        assert.notEqual(schemaFail(vector.def, vector.value), null, `schema must reject ${vector.def}: ${JSON.stringify(vector.value)}`);
    }
});
