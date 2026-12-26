import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { capabilitiesFor, directoryFrameBytes, MAX_DIRECTORY_FRAME_BYTES, negotiate, parseDirectoryFrame, parseDirectoryRequest } from '../src/index.ts';

const vectors = JSON.parse(readFileSync(new URL('./fixtures/directory-v2.json', import.meta.url), 'utf8')) as {
    valid: { name: string; frame: unknown }[];
    invalid: { name: string; frame: unknown }[];
};
const schema = JSON.parse(readFileSync(new URL('../schema/mobile.v1.schema.json', import.meta.url), 'utf8')) as { $defs: Record<string, unknown> };

/** Evaluate the schema constructs used by directory fixtures without another dependency. */
function accepts(node: unknown, value: unknown): boolean {
    if (typeof node !== 'object' || node === null) {
        return false;
    }
    const s = node as Record<string, unknown>;
    if (typeof s.$ref === 'string') {
        return accepts(schema.$defs[s.$ref.replace('#/$defs/', '')], value);
    }
    if (Array.isArray(s.oneOf) && s.oneOf.filter(entry => accepts(entry, value)).length !== 1) {
        return false;
    }
    if (s.const !== undefined && s.const !== value) {
        return false;
    }
    if (Array.isArray(s.enum) && !s.enum.includes(value)) {
        return false;
    }
    if (s.type === 'object') {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            return false;
        }
        const record = value as Record<string, unknown>;
        if (Array.isArray(s.required) && s.required.some(key => typeof key === 'string' && !(key in record))) {
            return false;
        }
        const properties = s.properties as Record<string, unknown> | undefined;
        return Object.entries(properties ?? {}).every(([key, field]) => !(key in record) || accepts(field, record[key]));
    }
    if (s.type === 'array') {
        return Array.isArray(value) && (typeof s.maxItems !== 'number' || value.length <= s.maxItems) && value.every(item => accepts(s.items, item));
    }
    if (s.type === 'string') {
        return (
            typeof value === 'string' &&
            (typeof s.minLength !== 'number' || Array.from(value).length >= s.minLength) &&
            (typeof s.maxLength !== 'number' || Array.from(value).length <= s.maxLength)
        );
    }
    if (s.type === 'integer') {
        return (
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            (typeof s.minimum !== 'number' || value >= s.minimum) &&
            (typeof s.maximum !== 'number' || value <= s.maximum)
        );
    }
    if (s.type === 'boolean') {
        return typeof value === 'boolean';
    }
    return true;
}

/** Directory v2 is opt-in and never appears in a legacy negotiation. */
test('directory v2 requires minor 22 and a generation-bound cursor', () => {
    assert.equal(capabilitiesFor(21).includes('session-directory-v2'), false);
    assert.equal(capabilitiesFor(22).includes('session-directory-v2'), true);
    assert.deepEqual(negotiate([{ major: 1, minor: 99 }]), { major: 1, minor: 37 });
    assert.deepEqual(parseDirectoryRequest({ v: 2, generation: 'g', cursor: 4 }), { v: 2, generation: 'g', cursor: 4 });
    assert.deepEqual(parseDirectoryRequest({ stream_id: 'dir-1' }), { stream_id: 'dir-1' });
    assert.deepEqual(parseDirectoryRequest({ v: 2, generation: 'g', cursor: 4, stream_id: 'dir-1' }), { v: 2, generation: 'g', cursor: 4, stream_id: 'dir-1' });
    assert.throws(() => parseDirectoryRequest({ stream_id: '' }));
    assert.throws(() => parseDirectoryRequest({ stream_id: 'x'.repeat(201) }));
    assert.throws(() => parseDirectoryRequest({ v: 2, cursor: 4 }));
});

/** The same fixtures are read by Flutter so parser and schema cannot drift independently. */
test('directory TS runtime and schema accept and reject the shared Dart vectors', () => {
    for (const vector of vectors.valid) {
        assert.ok(parseDirectoryFrame(vector.frame), vector.name);
        assert.equal(accepts(schema.$defs.directoryFrame, vector.frame), true, vector.name);
    }
    for (const vector of vectors.invalid) {
        assert.throws(() => parseDirectoryFrame(vector.frame), vector.name);
        assert.equal(accepts(schema.$defs.directoryFrame, vector.frame), false, vector.name);
    }
});

/** Only a complete generation/cursor pair may request continuation. */
test('directory requests reject unsupported versions and incomplete v2 cursors', () => {
    assert.throws(() => parseDirectoryRequest({ v: 3 }));
    assert.throws(() => parseDirectoryRequest({ v: 2, generation: 'g' }));
    assert.throws(() => parseDirectoryRequest({ generation: 'g', cursor: 2 }));
    assert.throws(() => parseDirectoryRequest(null));
    assert.throws(() => parseDirectoryRequest([]));
});

/** The exact 64 KiB inner-frame limit counts UTF-8 rather than string code units. */
test('directory frame accepts exactly 64 KiB and rejects one extra UTF-8 byte', () => {
    const frame = { type: 'directory.current', v: 2, generation: 'g', seq: 1, padding: '鲸'.repeat(100) };
    frame.padding += 'x'.repeat(MAX_DIRECTORY_FRAME_BYTES - directoryFrameBytes(frame));
    assert.equal(directoryFrameBytes(frame), MAX_DIRECTORY_FRAME_BYTES);
    assert.ok(parseDirectoryFrame(frame));
    frame.padding += 'x';
    assert.throws(() => parseDirectoryFrame(frame), { code: 'SLOW_CONSUMER' });
});
