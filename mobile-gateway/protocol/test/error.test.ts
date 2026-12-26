import assert from 'node:assert/strict';
import test from 'node:test';
import { fail, ProtocolError } from '../src/index.ts';

/** Expired views retain the established error code and expose an actionable recovery reason. */
test('protocol failures carry a bounded timeline recovery reason', () => {
    assert.throws(
        /** Exercise the same throwing helper used by the timeline service. */
        () => fail('INVALID_REQUEST', { reason: 'timeline_view_expired' }),
        { code: 'INVALID_REQUEST', message: 'INVALID_REQUEST', details: { reason: 'timeline_view_expired' } }
    );
});

/** Existing callers keep custom messages and do not acquire recovery metadata. */
test('ordinary protocol failures preserve their existing shape', () => {
    const error = new ProtocolError('INVALID_REQUEST', 'custom message');
    assert.equal(error.code, 'INVALID_REQUEST');
    assert.equal(error.message, 'custom message');
    assert.equal(error.details, undefined);
    assert.throws(
        /** Business parameter errors must not become a signal to refresh a view. */
        () => fail('INVALID_REQUEST'),
        { code: 'INVALID_REQUEST', message: 'INVALID_REQUEST' }
    );
});
