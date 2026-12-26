import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as protocol from '../src/index.ts';

const schema = JSON.parse(readFileSync(new URL('../schema/timeline.v1.schema.json', import.meta.url), 'utf8')) as { $defs: Record<string, unknown> };

/** Evaluate the structural schema vocabulary without adding a runtime dependency. */
function accepts(node: unknown, value: unknown): boolean {
    const s = node as Record<string, unknown>;
    if (typeof s.$ref === 'string') {
        return accepts(schema.$defs[s.$ref.replace('#/$defs/', '')], value);
    }
    if (Array.isArray(s.enum) && !s.enum.includes(value)) {
        return false;
    }
    if (s.const !== undefined && s.const !== value) {
        return false;
    }
    if (s.type === 'object') {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            return false;
        }
        const record = value as Record<string, unknown>;
        const required = s.required as string[];
        if (
            required.some(
                /** Required fields cannot disappear in either language's serializer. */
                key => !(key in record)
            )
        ) {
            return false;
        }
        return Object.entries(s.properties as Record<string, unknown>).every(
            /** Unknown future minor fields are allowed; known fields retain their type. */
            ([key, property]) => !(key in record) || accepts(property, record[key])
        );
    }
    if (s.type === 'array') {
        return (
            Array.isArray(value) &&
            value.length <= Number(s.maxItems) &&
            value.every(
                /** Every entry must satisfy the schema, including optional nested metadata. */
                entry => accepts(s.items, entry)
            )
        );
    }
    if (s.type === 'integer') {
        return (
            typeof value === 'number' && Number.isSafeInteger(value) && value >= Number(s.minimum ?? 0) && value <= Number(s.maximum ?? Number.MAX_SAFE_INTEGER)
        );
    }
    if (s.type === 'string') {
        return (
            typeof value === 'string' &&
            value.length >= Number(s.minLength ?? 0) &&
            Array.from(value).length <= Number(s.maxLength ?? Number.MAX_SAFE_INTEGER) &&
            (s.pattern === undefined || new RegExp(String(s.pattern)).test(value))
        );
    }
    if (s.type === 'boolean') {
        return typeof value === 'boolean';
    }
    return true;
}

/** The timeline capability must not leak into older minor negotiations. */
test('timeline has an explicit minor 29 capability', () => {
    assert.equal(protocol.WIRE_MINOR, 37);
    assert.equal(protocol.capabilitiesFor(28).includes('session-timeline-v1'), false);
    assert.equal(protocol.capabilitiesFor(29).includes('session-timeline-v1'), true);
});

/** Requests bind continuation and body reads to the opened generation and view. */
test('timeline request parsers enforce pagination and body budgets', () => {
    const bound = { session_id: 's', generation: 'g', history_epoch: 'epoch', view_id: 'view' };
    assert.deepEqual(protocol.parseTimelineOpenRequest({ session_id: 's' }), { session_id: 's', limit: 40 });
    assert.deepEqual(protocol.parseTimelinePageRequest({ ...bound, cursor: 'opaque', direction: 'before' }), {
        ...bound,
        cursor: 'opaque',
        direction: 'before',
        limit: 40,
    });
    assert.equal(protocol.parseTimelineAroundRequest({ ...bound, row_id: 'row', limit: 100 }).limit, 100);
    assert.equal(protocol.parseTimelineBodyRequest({ ...bound, body_id: 'body', revision: 'r', offset: 0 }).max_bytes, 32768);
    assert.deepEqual(protocol.parseTimelineWatchRequest(bound), bound);
    for (const limit of [0, 101, 1.5, '40', null]) {
        assert.throws(() => protocol.parseTimelineOpenRequest({ session_id: 's', limit }), { code: 'INVALID_REQUEST' });
    }
    assert.throws(() => protocol.parseTimelinePageRequest({ ...bound, generation: undefined, cursor: 'c', direction: 'before' }));
    assert.throws(() => protocol.parseTimelinePageRequest({ ...bound, cursor: 'c', direction: 'sideways' }));
    assert.throws(() => protocol.parseTimelineBodyRequest({ ...bound, body_id: 'b', revision: 'r', offset: -1 }));
    assert.throws(() => protocol.parseTimelineBodyRequest({ ...bound, body_id: 'b', revision: 'r', offset: 0, max_bytes: 32769 }));
    assert.throws(() => protocol.parseTimelineOpenRequest({ session_id: '../private' }));
});

/** Shared vectors expose malformed wire state and UTF-8 body boundary failures. */
test('timeline TS and Dart share strict page body and status fixtures', () => {
    const vectors = JSON.parse(readFileSync(new URL('./fixtures/timeline-v1.json', import.meta.url), 'utf8')) as {
        valid: { kind: string; value: unknown }[];
        invalid: { kind: string; value: unknown }[];
    };
    const parsers: Record<string, (value: unknown) => unknown> = {
        page: protocol.parseTimelinePage,
        body: protocol.parseTimelineBodyChunk,
        status: protocol.parseTimelineStatusFrame,
    };
    for (const vector of vectors.valid) {
        assert.ok(parsers[vector.kind](vector.value));
        const definition = { page: 'TimelinePage', body: 'TimelineBodyChunk', status: 'TimelineStatusFrame' }[vector.kind];
        assert.equal(accepts(schema.$defs[definition!], vector.value), true);
    }
    for (const vector of vectors.invalid) {
        assert.throws(() => parsers[vector.kind](vector.value));
    }
});

/** Result budgeting counts UTF-8 and cannot silently truncate message data. */
test('timeline result byte budget rejects oversize before publication', () => {
    assert.throws(() => protocol.assertTimelineResultBudget({ text: '鲸'.repeat(70000) }), { code: 'PAYLOAD_TOO_LARGE' });
    assert.doesNotThrow(() => protocol.assertTimelineResultBudget({ text: '鲸' }));
});

/** Empty sessions use -1 watermarks while source positions remain nonnegative. */
test('timeline represents empty index and explicit oversized body omission', () => {
    const state = { session_id: 's', generation: 'g', history_epoch: 'e', view_id: 'v', watermark: -1, indexed_through: -1, build_state: 'ready' };
    assert.ok(protocol.parseTimelinePage({ ...state, items: [], ranges: [], gaps: [], has_more_before: false, has_more_after: false }));
    assert.throws(() => protocol.parseTimelineStatusFrame({ ...state, watermark: -2, type: 'timeline.status', heartbeat_ms: 5000 }));
    const item = { row_id: 'r', sort_seq: 1, part: 0, kind: 'answer', revision: '1', source_seqs: [1], preview: 'View on host', body_omitted: 'oversized' };
    assert.equal(protocol.parseTimelineItem(item).body_omitted, 'oversized');
    assert.throws(() => protocol.parseTimelineItem({ ...item, body: { body_id: 'b' } }));
});
