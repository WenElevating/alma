import assert from 'node:assert/strict';
import test from 'node:test';
import { WORKSPACE_CHANGES_CAPABILITY, capabilitiesFor, negotiate, parseChangeDiffRequest, parseChangesRequest } from '../src/index.ts';

test('workspace changes are advertised only from minor 25', () => {
    assert.equal(capabilitiesFor(24).includes(WORKSPACE_CHANGES_CAPABILITY), false);
    assert.equal(capabilitiesFor(25).includes(WORKSPACE_CHANGES_CAPABILITY), true);
    assert.deepEqual(negotiate([{ major: 1, minor: 99 }]), { major: 1, minor: 37 });
});

test('changes request keeps workspace identity only', () => {
    assert.deepEqual(parseChangesRequest({ workspace_id: 'ws-1' }), { workspace_id: 'ws-1' });
    assert.throws(() => parseChangesRequest({ workspace_id: '' }));
    assert.throws(() => parseChangesRequest({ workspace_id: 1 }));
});

test('changeDiff request rejects host paths and malformed pagination', () => {
    assert.deepEqual(parseChangeDiffRequest({ workspace_id: 'ws-1', path: 'src/a.dart', max_lines: 40 }), {
        workspace_id: 'ws-1',
        path: 'src/a.dart',
        max_lines: 40,
    });
    assert.equal(parseChangeDiffRequest({ workspace_id: 'ws-1', path: 'src/a.dart', cursor: '2:0' }).cursor, '2:0');
    assert.throws(() => parseChangeDiffRequest({ workspace_id: 'ws-1', path: '/etc/passwd' }));
    assert.throws(() => parseChangeDiffRequest({ workspace_id: 'ws-1', path: '..\\a.dart' }));
    assert.throws(() => parseChangeDiffRequest({ workspace_id: 'ws-1', path: 'a.dart', max_lines: 401 }));
    assert.throws(() => parseChangeDiffRequest({ workspace_id: 'ws-1', path: 'a.dart', max_lines: 0 }));
});
