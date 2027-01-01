import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { CompactOperations, nativeIndicatorId, parseCompactRequest } from './compact-operations';

const request = { operationId: 'a'.repeat(32), kind: 'compact' as const, expectedSettingsRevision: 7 };
function fixture() {
    const db = new DatabaseSync(':memory:');
    const open = () => new CompactOperations(db as never);
    return { db, journal: open(), open };
}

describe('persistent compaction receipts', () => {
    it('bounds request material, forbids caller-supplied sessions and versions of the wrong type', () => {
        expect(parseCompactRequest(request)).toEqual(request);
        for (const patch of [{ operationId: 'x' }, { expectedSettingsRevision: '7' }, { kind: 'other' }, { sessionId: 'other' }]) {
            expect(parseCompactRequest({ ...request, ...patch })).toBeUndefined();
        }
    });
    it('deduplicates, protects other pairings and rejects competing work before completion', () => {
        const { journal } = fixture();
        const op = journal.accept('t', 'owner', request);
        expect(op).toMatchObject({ state: 'accepted', seq: 1 });
        expect(journal.read('t', 'other', request.operationId)).toBeUndefined();
        expect(journal.read('else', 'owner', request.operationId)).toBeUndefined();
        expect(journal.accept('t', 'owner', { ...request, operationId: 'b'.repeat(32) })).toBe('BUSY');
        expect(journal.accept('t', 'owner', { ...request, expectedSettingsRevision: 9 })).toBe('OPERATION_CONFLICT');
        expect(journal.start('t', 'owner', request.operationId)).toMatchObject({ state: 'running', seq: 2 });
        expect(journal.start('t', 'owner', request.operationId)).toBeUndefined();
        journal.finish('t', 'owner', request.operationId, { success: true, native: true, compactedCount: 0, summary: 'sensitive' });
        const prior = journal.accept('t', 'owner', request);
        expect(prior).toMatchObject({ state: 'succeeded', seq: 3, result: { native: true, compactedCount: 0 } });
        expect(JSON.stringify(prior)).not.toContain('sensitive');
        expect(journal.finish('t', 'owner', request.operationId, { success: false })).toBeUndefined();
    });
    it.each([true, false])('recovers only its matching durable native marker (present at restart: %s)', beforeRestart => {
        const { db, journal, open } = fixture();
        const key = ['t', 'owner', request.operationId] as const;
        journal.accept('t', 'owner', request);
        journal.start(...key);
        db.exec('CREATE TABLE chat_messages(id TEXT PRIMARY KEY, thread_id TEXT, metadata TEXT)');
        const insert = db.prepare('INSERT INTO chat_messages VALUES (?, ?, ?)');
        const marker = () => insert.run('t--' + nativeIndicatorId(...key), 't', '{"compactionNative":true}');
        insert.run('t--' + nativeIndicatorId('t', 'other', request.operationId), 't', '{"compactionNative":true}');
        if (beforeRestart) marker();
        const restarted = open();
        if (!beforeRestart) {
            expect(restarted.read(...key)).toMatchObject({ state: 'unknown', seq: 3 });
            marker();
        }
        expect(restarted.read(...key)).toMatchObject({ state: 'succeeded', seq: beforeRestart ? 3 : 4, result: { native: true } });
        expect(restarted.blocked('t')).toBe(false);
        expect(journal.finish(...key, { success: false })).toBeUndefined();
    });
    it('does not retry either side of a crash and fences late writers', () => {
        const { journal, open } = fixture();
        journal.accept('t', 'owner', request);
        journal.accept('u', 'owner', request);
        journal.start('t', 'owner', request.operationId);
        const restarted = open();
        expect(restarted.read('u', 'owner', request.operationId)).toMatchObject({ state: 'failed', code: 'not_dispatched' });
        expect(restarted.read('t', 'owner', request.operationId)).toMatchObject({ state: 'unknown', code: 'outcome_unknown' });
        expect(restarted.blocked('t')).toBe(true);
        expect(journal.finish('t', 'owner', request.operationId, { success: true })).toBeUndefined();
        expect(restarted.start('t', 'owner', request.operationId)).toBeUndefined();
    });
});
