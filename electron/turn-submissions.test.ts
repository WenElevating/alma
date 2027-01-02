import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { TurnSubmissionReply, TurnSubmissionRequest } from '../shared/turn-submission';
import { parseTurnSubmissionRequest, submissionFingerprint, turnSubmissionBlock, TurnSubmissions } from './turn-submissions';

const owner = 'a'.repeat(32);
const otherOwner = 'b'.repeat(32);
const commandId = 'cmd-0123456789abcdef';
const sha = 'sha256:' + 'c'.repeat(64);
const filePart = {
    type: 'file' as const,
    filename: 'shot.png',
    mediaType: 'image/png' as const,
    url: 'http://localhost:23001/api/gallery/cache/upload-0123456789abcdef.png',
    attachmentId: sha,
    bytes: 1024,
    width: 800,
    height: 600,
};
const request: TurnSubmissionRequest = {
    commandId,
    threadId: 't',
    parts: [{ type: 'text', text: 'hello' }],
    intent: 'nextTurn',
    settings: { expectedSettingsRevision: 0 },
};

function hasReceipt(value: unknown): value is { receipt: TurnSubmissionReply; acquired?: boolean } {
    return typeof value === 'object' && value !== null && 'receipt' in value;
}

function took(value: unknown): { receipt: TurnSubmissionReply; acquired?: boolean } {
    if (!hasReceipt(value)) throw new Error(`expected receipt, got ${String(value)}`);
    return value;
}

function fixture(options: { resumeTtlMs?: number; retentionMs?: number; ownerLimitPerMinute?: number } = {}) {
    const db = new DatabaseSync(':memory:');
    let clock = 1_000_000;
    const now = () => clock;
    const open = (opts: typeof options = {}) => new TurnSubmissions(db as never, { now, ...options, ...opts });
    return {
        db,
        open,
        journal: open(),
        advance: (ms: number) => {
            clock += ms;
        },
        now,
    };
}

function fileFixture() {
    const dir = mkdtempSync(join(tmpdir(), 'alma-turn-submission-'));
    const file = join(dir, 'test.db');
    const connections: DatabaseSync[] = [];
    const openDb = () => {
        const db = new DatabaseSync(file);
        db.exec('PRAGMA busy_timeout = 2000');
        connections.push(db);
        return db;
    };
    const close = () => {
        for (const db of connections.reverse()) db.close();
        rmSync(dir, { recursive: true, force: true });
    };
    return { dir, file, openDb, close };
}

describe('turn submission contract', () => {
    it('lets a live turn receive a steer even while the outer HTTP and agent preparations still hold the thread', () => {
        const busy = { configuring: false, preparing: true, busy: true, live: true, managed: true };
        const steer = { ...request, intent: 'steer' as const };
        expect(turnSubmissionBlock(steer, busy)).toBeUndefined();
        expect(turnSubmissionBlock(steer, { ...busy, live: false })).toEqual({ reject: 'NO_ACTIVE_TURN' });
        expect(turnSubmissionBlock(request, busy)).toEqual({ defer: 'deferred_busy' });
        expect(turnSubmissionBlock(request, { ...busy, busy: false, live: false })).toEqual({ defer: 'deferred_busy' });
        expect(turnSubmissionBlock(request, { ...busy, preparing: false, configuring: true })).toEqual({ defer: 'deferred_busy' });
    });

    it('lets a plain thread use desktop defaults without accepting a stale agent selection', () => {
        const plain = { configuring: false, preparing: false, busy: false, live: false, managed: false };
        expect(turnSubmissionBlock({ ...request, settings: { useDesktopCurrent: true } }, plain)).toBeUndefined();
        expect(turnSubmissionBlock({ ...request, settings: undefined }, plain)).toBeUndefined();
        expect(turnSubmissionBlock(request, plain)).toEqual({ reject: 'AGENT_SETTINGS_CONFLICT' });
    });

    it('accepts only the proposed bounded shapes, part formats and settings modes', () => {
        expect(parseTurnSubmissionRequest(request)).toEqual(request);
        expect(parseTurnSubmissionRequest({ ...request, settings: { useDesktopCurrent: true } })).toBeDefined();
        expect(parseTurnSubmissionRequest({ ...request, settings: { settingsOperationId: 'op-12345678' } })).toBeDefined();
        expect(parseTurnSubmissionRequest({ ...request, settings: undefined })).toEqual({
            commandId,
            threadId: 't',
            parts: request.parts,
            intent: 'nextTurn',
        });
        expect(parseTurnSubmissionRequest({ ...request, parts: [{ ...request.parts[0] }, filePart] })).toBeDefined();
        expect(parseTurnSubmissionRequest({ ...request, parts: [filePart] })).toBeDefined();
        const invalid: unknown[] = [
            { ...request, commandId: 'bad id' },
            { ...request, threadId: '' },
            { ...request, threadId: 't\n1' },
            { ...request, intent: 'regenerate' },
            { ...request, parts: [] },
            { ...request, parts: ['text'] },
            { ...request, parts: [{ type: 'text', text: '' }] },
            { ...request, parts: [{ type: 'text', text: 'x', extra: 1 }] },
            { ...request, parts: [{ type: 'text', text: 3 }] },
            { ...request, parts: [{ type: 'image', text: 'x' }] },
            {
                ...request,
                parts: [
                    { type: 'text', text: 'x' },
                    { ...filePart, data: 'base64' },
                ],
            },
            { ...request, parts: [{ ...filePart, filename: 'a/b.png' }] },
            { ...request, parts: [{ ...filePart, filename: 'a\u0001.png' }] },
            { ...request, parts: [{ ...filePart, mediaType: 'application/pdf' }] },
            { ...request, parts: [{ ...filePart, url: '/api/other/x.png' }] },
            { ...request, parts: [{ ...filePart, url: 'http://evil.example/api/gallery/cache/x.png' }] },
            { ...request, parts: [{ ...filePart, attachmentId: 'sha256:abc' }] },
            { ...request, parts: [{ ...filePart, bytes: 0 }] },
            { ...request, parts: [{ ...filePart, bytes: 8 * 1024 * 1024 + 1 }] },
            { ...request, parts: [{ ...filePart, width: 20_000, height: 20_000 }] },
            { ...request, parts: new Array(7).fill(filePart) },
            {
                ...request,
                parts: new Array(6).fill(null).map((_, index) => ({
                    ...filePart,
                    filename: 'shot-' + index + '.png',
                    bytes: 6 * 1024 * 1024,
                })),
            },
            { ...request, parts: new Array(65).fill({ type: 'text', text: 'x' }) },
            { ...request, parts: [{ type: 'text', text: '中'.repeat(100_000) }] },
            { ...request, settings: { expectedSettingsRevision: -1 } },
            { ...request, settings: { expectedSettingsRevision: 1.5 } },
            { ...request, settings: { expectedSettingsRevision: '0' } },
            { ...request, settings: { useDesktopCurrent: false } },
            { ...request, settings: { settingsOperationId: 'bad id' } },
            { ...request, settings: { expectedSettingsRevision: 0, useDesktopCurrent: true } },
            { ...request, settings: { expectedSettingsRevision: 0, extra: 1 } },
            { ...request, settings: {} },
            { ...request, sessionId: 'other' },
        ];
        for (const value of invalid) {
            expect(parseTurnSubmissionRequest(value), JSON.stringify(value).slice(0, 120)).toBeUndefined();
        }
    });

    it('fingerprints content, attachments, intent and settings but excludes commandId and key order', () => {
        expect(submissionFingerprint({ ...request, commandId: 'cmd-ffffffff' })).toBe(submissionFingerprint(request));
        expect(submissionFingerprint({ ...request, parts: [filePart] })).not.toBe(submissionFingerprint(request));
        const a = submissionFingerprint({ ...request, parts: [{ type: 'text', text: 'a' }] });
        const reordered = Object.fromEntries([
            ['text', 'a'],
            ['type', 'text'],
        ]) as unknown as TurnSubmissionRequest['parts'][number];
        const b = submissionFingerprint({ ...request, parts: [reordered] });
        expect(a).toBe(b);
        expect(submissionFingerprint({ ...request, intent: 'steer' })).not.toBe(submissionFingerprint(request));
        expect(submissionFingerprint({ ...request, settings: { useDesktopCurrent: true } })).not.toBe(submissionFingerprint(request));
    });
});

describe('turn submission journal', () => {
    it('acquires execution exactly once per pairing, thread and commandId', () => {
        const { journal } = fixture();
        let decisions = 0;
        const first = took(
            journal.take('t', owner, request, () => {
                decisions++;
                return { accept: true };
            })
        );
        expect(first).toMatchObject({ acquired: true, receipt: { state: 'processing', seq: 1, commandId } });
        const second = took(
            journal.take('t', owner, request, () => ({
                reject: 'SHOULD_NOT_DECIDE',
            }))
        );
        expect(second).toMatchObject({ acquired: false, receipt: { state: 'processing', seq: 1 } });
        expect(second.receipt).toEqual(first.receipt);
        expect(decisions).toBe(1);
        expect(journal.take('t', owner, { ...request, parts: [{ type: 'text', text: 'changed' }] })).toBe('OPERATION_CONFLICT');
        expect(journal.read('t', otherOwner, commandId)).toBeUndefined();
        expect(journal.read('u', owner, commandId)).toBeUndefined();
        expect(took(journal.take('u', owner, { ...request, threadId: 'u' }))).toMatchObject({ acquired: true });
        expect(journal.read('t', owner, commandId)).toMatchObject({ state: 'processing', seq: 1 });
    });

    it('commits only with a real message binding and an executed/steered disposition', () => {
        const { journal, db } = fixture();
        took(journal.take('t', owner, request));
        expect(journal.commit('t', owner, commandId, { messageId: '', disposition: 'executed' })).toBeUndefined();
        expect(journal.commit('t', owner, commandId, { messageId: 'm-1', disposition: 'queued' as never })).toBeUndefined();
        expect(journal.commit('t', owner, commandId, { messageId: 'm-1', disposition: 'deferred_busy' as never })).toBeUndefined();
        expect(journal.commit('t', owner, commandId, { messageId: 'm-1', disposition: 'executed', settingsRevision: -1 })).toBeUndefined();
        expect(journal.read('t', owner, commandId)).toMatchObject({ state: 'processing', seq: 1 });
        const committed = journal.commit('t', owner, commandId, { messageId: 'm-1', settingsRevision: 3, disposition: 'steered' });
        expect(committed).toMatchObject({ state: 'committed', seq: 2, messageId: 'm-1', settingsRevision: 3, disposition: 'steered' });
        expect(committed).not.toHaveProperty('resume');
        expect(db.prepare('SELECT messageId, disposition, settingsRevision FROM agent_turn_submission_bindings').get()).toEqual({
            messageId: 'm-1',
            disposition: 'steered',
            settingsRevision: 3,
        });
        expect(journal.commit('t', owner, commandId, { messageId: 'again', disposition: 'executed' })).toBeUndefined();
        expect(journal.reject('t', owner, commandId, 'BUSY')).toBeUndefined();
        expect(took(journal.take('t', owner, request))).toMatchObject({
            acquired: false,
            receipt: { state: 'committed', seq: 2, messageId: 'm-1' },
        });
    });

    it('records a proven rejection instead of processing and never re-decides a repeat', () => {
        const { journal } = fixture();
        const result = took(journal.take('t', owner, request, () => ({ reject: 'COMPACTING' })));
        expect(result).toMatchObject({ acquired: false, receipt: { state: 'rejected', seq: 1, code: 'COMPACTING' } });
        expect(took(journal.take('t', owner, request))).toMatchObject({
            acquired: false,
            receipt: { state: 'rejected', seq: 1, code: 'COMPACTING' },
        });
        expect(journal.take('u', owner, { ...request, threadId: 'u', commandId: 'cmd-invalid-decision' }, () => ({ reject: 'bad code!' }))).toBe(
            'INVALID_OPERATION'
        );
    });

    it('leaves a deferred receipt untouched on ordinary repeats and never extends its expiry', () => {
        const { journal, advance, now } = fixture({ resumeTtlMs: 1000 });
        const first = took(journal.take('t', owner, request, () => ({ defer: 'deferred_busy' })));
        expect(first).toMatchObject({ acquired: false, receipt: { state: 'deferred', seq: 1, code: 'deferred_busy' } });
        const issued = first.receipt.resume!;
        expect(issued.token).toMatch(/.{16,}/);
        expect(issued.receiptSeq).toBe(1);
        expect(issued.expiresAt).toBe(now() + 1000);
        expect(journal.read('t', owner, commandId)).not.toHaveProperty('resume');

        advance(400);
        const repeat = took(journal.take('t', owner, request, () => ({ accept: true })));
        expect(repeat).toMatchObject({ acquired: false, receipt: { state: 'deferred', seq: 1, code: 'deferred_busy' } });
        expect(repeat.receipt).not.toHaveProperty('resume');
        const again = took(journal.take('t', owner, request));
        expect(again.receipt).toEqual(repeat.receipt);
        // The expiry is still the original one: at +1001 the credential is expired even after repeats.
        advance(601);
        expect(journal.read('t', owner, commandId)).toMatchObject({ state: 'rejected', seq: 2, code: 'resume_expired' });
        expect(journal.recoverCredential('t', owner, request, 1)).toBe('NOT_DEFERRED');
        const resume = journal.resume('t', owner, request, { receiptSeq: 1, token: issued.token }, () => ({ accept: true }));
        expect(resume).toMatchObject({ acquired: false, receipt: { state: 'rejected', seq: 2, code: 'resume_expired' } });
        expect(took(journal.take('t', owner, request))).toMatchObject({
            acquired: false,
            receipt: { state: 'rejected', seq: 2, code: 'resume_expired' },
        });
    });

    it('keeps new next-turn submissions behind the same phone’s unexpired deferral, while allowing explicit steer', () => {
        const { journal } = fixture();
        const waiting = took(journal.take('t', owner, request, () => ({ defer: 'deferred_busy' })));
        const next = { ...request, commandId: 'next' };
        expect(journal.take('t', owner, next, () => ({ accept: true }))).toMatchObject({
            acquired: false,
            receipt: { state: 'deferred', code: 'deferred_busy' },
        });
        expect(journal.take('t', owner, { ...request, commandId: 'steer', intent: 'steer' }, () => ({ accept: true }))).toMatchObject({ acquired: true });
        journal.commit('t', owner, 'steer', { messageId: 'active', disposition: 'steered' });
        expect(journal.resume('t', owner, request, waiting.receipt.resume!, () => ({ accept: true }))).toMatchObject({ acquired: true });
    });

    it('keeps the original credential valid across ordinary repeats before expiry', () => {
        const { journal, advance } = fixture({ resumeTtlMs: 1000 });
        const first = took(journal.take('t', owner, request, () => ({ defer: 'deferred_busy' })));
        const issued = first.receipt.resume!;
        advance(300);
        took(journal.take('t', owner, request));
        advance(699);
        expect(journal.resume('t', owner, request, { receiptSeq: 1, token: issued.token }, () => ({ accept: true }))).toMatchObject({
            acquired: true,
            receipt: { state: 'processing', seq: 2 },
        });
    });

    it('rotates the credential only through the explicit recovery operation, keeping the original expiry', () => {
        const { journal, advance, now } = fixture({ resumeTtlMs: 1000 });
        const first = took(journal.take('t', owner, request, () => ({ defer: 'deferred_busy' })));
        const lost = first.receipt.resume!;
        advance(300);
        const recovered = journal.recoverCredential('t', owner, request, 1);
        if (typeof recovered === 'string') throw new Error(recovered);
        const next = recovered.receipt.resume!;
        expect(next.token).not.toBe(lost.token);
        expect(next.receiptSeq).toBe(2);
        expect(next.expiresAt).toBe(now() + 700);
        expect(journal.recoverCredential('t', owner, { ...request, parts: [{ type: 'text', text: 'other' }] }, 1)).toBe('OPERATION_CONFLICT');
        expect(journal.recoverCredential('t', otherOwner, request, 1)).toBe('NOT_FOUND');
        expect(journal.recoverCredential('u', owner, { ...request, threadId: 'u' }, 1)).toBe('NOT_FOUND');
        // The lost credential is invalidated; the recovered one advances the receipt.
        expect(journal.resume('t', owner, request, { receiptSeq: 2, token: lost.token }, () => ({ accept: true }))).toMatchObject({
            acquired: false,
            receipt: { state: 'deferred', seq: 2 },
        });
        expect(journal.resume('t', owner, request, { receiptSeq: 2, token: next.token }, () => ({ accept: true }))).toMatchObject({
            acquired: true,
            receipt: { state: 'processing', seq: 3 },
        });
        expect(journal.recoverCredential('t', owner, request, 1)).toBe('NOT_DEFERRED');
    });

    it('re-enters the same decision when resuming: still busy defers again with a fresh credential', () => {
        const { journal } = fixture();
        const first = took(journal.take('t', owner, request, () => ({ defer: 'deferred_busy' })));
        const t1 = first.receipt.resume!;
        const again = journal.resume('t', owner, request, { receiptSeq: 1, token: t1.token }, () => ({ defer: 'deferred_busy' }));
        if (typeof again === 'string') throw new Error(again);
        expect(again).toMatchObject({ acquired: false, receipt: { state: 'deferred', seq: 3, code: 'deferred_busy' } });
        const t2 = again.receipt.resume!;
        expect(t2.token).not.toBe(t1.token);
        expect(t2.receiptSeq).toBe(3);
        expect(journal.resume('t', owner, request, { receiptSeq: 1, token: t1.token }, () => ({ accept: true }))).toMatchObject({
            acquired: false,
            receipt: { state: 'deferred', seq: 3 },
        });
        expect(journal.resume('t', owner, request, { receiptSeq: 3, token: t2.token }, () => ({ accept: true }))).toMatchObject({
            acquired: true,
            receipt: { state: 'processing', seq: 4 },
        });
        expect(journal.commit('t', owner, commandId, { messageId: 'm-2', disposition: 'executed' })).toMatchObject({
            state: 'committed',
            seq: 5,
            messageId: 'm-2',
        });
        expect(journal.resume('t', owner, request, { receiptSeq: 3, token: t2.token }, () => ({ accept: true }))).toMatchObject({
            acquired: false,
            receipt: { state: 'committed', seq: 5 },
        });
    });

    it('settles a resume that is rejected or whose decision throws, never leaving processing behind', () => {
        const { journal } = fixture();
        const deferred = took(journal.take('t', owner, request, () => ({ defer: 'deferred_busy' })));
        const rejected = journal.resume('t', owner, request, { receiptSeq: 1, token: deferred.receipt.resume!.token }, () => ({
            reject: 'AGENT_SETTINGS_CONFLICT',
        }));
        expect(rejected).toMatchObject({ acquired: false, receipt: { state: 'rejected', seq: 3, code: 'AGENT_SETTINGS_CONFLICT' } });

        const second = { ...request, commandId: 'cmd-second', threadId: 'u' };
        const deferred2 = took(journal.take('u', owner, second, () => ({ defer: 'deferred_busy' })));
        let calls = 0;
        const thrown = journal.resume('u', owner, second, { receiptSeq: 1, token: deferred2.receipt.resume!.token }, () => {
            calls++;
            throw new Error('adjudication failed');
        });
        if (typeof thrown === 'string') throw new Error(thrown);
        expect(calls).toBe(1);
        expect(thrown).toMatchObject({ acquired: false, receipt: { state: 'deferred', seq: 3, code: 'deferred_error' } });
        const retryToken = thrown.receipt.resume!;
        expect(journal.resume('v', owner, second, { receiptSeq: 3, token: retryToken.token }, () => ({ accept: true }))).toBe('INVALID_OPERATION');
        expect(journal.read('u', owner, second.commandId)).toMatchObject({ state: 'deferred', seq: 3, code: 'deferred_error' });
        expect(journal.resume('u', owner, second, { receiptSeq: 3, token: retryToken.token }, () => ({ accept: true }))).toMatchObject({
            acquired: true,
            receipt: { state: 'processing', seq: 4 },
        });
    });

    it('never consumes a credential while another processing record holds the thread', () => {
        const { journal } = fixture();
        took(journal.take('t', owner, request));
        const other = { ...request, commandId: 'cmd-other-owner' };
        const blocked = took(journal.take('t', otherOwner, other, () => ({ accept: true })));
        expect(blocked).toMatchObject({ acquired: false, receipt: { state: 'deferred', seq: 1, code: 'deferred_busy' } });
        expect(journal.resume('t', otherOwner, other, { receiptSeq: 1, token: blocked.receipt.resume!.token }, () => ({ accept: true }))).toMatchObject({
            acquired: false,
            receipt: { state: 'deferred', seq: 1 },
        });
        journal.commit('t', owner, commandId, { messageId: 'm-1', disposition: 'executed' });
        expect(journal.resume('t', otherOwner, other, { receiptSeq: 1, token: blocked.receipt.resume!.token }, () => ({ accept: true }))).toMatchObject({
            acquired: true,
            receipt: { state: 'processing', seq: 2 },
        });
    });

    it('recovers a crash only from the trusted binding record, never from chat_messages metadata', () => {
        const { db, journal, open } = fixture();
        journal.take('t', owner, request);
        db.exec('CREATE TABLE chat_messages(id TEXT PRIMARY KEY, thread_id TEXT, timestamp TEXT, metadata TEXT)');
        db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run(
            'm-optimistic',
            't',
            new Date().toISOString(),
            JSON.stringify({ optimisticId: commandId })
        );
        const restarted = open();
        restarted.recoverInterrupted();
        expect(restarted.read('t', owner, commandId)).toMatchObject({ state: 'unknown', seq: 2, code: 'outcome_unknown' });
        expect(journal.commit('t', owner, commandId, { messageId: 'late', disposition: 'executed' })).toBeUndefined();

        // A durable binding row is the only evidence that turns an unknown record into committed.
        db.prepare(
            'INSERT INTO agent_turn_submission_bindings (thread,owner,commandId,messageId,disposition,settingsRevision,boundAt) VALUES (?,?,?,?,?,?,?)'
        ).run('t', owner, commandId, 'm-bound', 'steered', 4, Date.now());
        expect(restarted.read('t', owner, commandId)).toMatchObject({
            state: 'committed',
            seq: 3,
            messageId: 'm-bound',
            disposition: 'steered',
            settingsRevision: 4,
        });

        // A binding for another owner/thread never proves this record.
        const other = { ...request, threadId: 'u', commandId: 'cmd-other' };
        db.prepare(
            'INSERT INTO agent_turn_submission_bindings (thread,owner,commandId,messageId,disposition,settingsRevision,boundAt) VALUES (?,?,?,?,?,?,?)'
        ).run('u', otherOwner, other.commandId, 'm-wrong-owner', 'executed', null, Date.now());
        journal.take('u', owner, other);
        const otherRestarted = open();
        otherRestarted.recoverInterrupted();
        expect(otherRestarted.read('u', owner, other.commandId)).toMatchObject({ state: 'unknown', seq: 2, code: 'outcome_unknown' });
    });

    it('expires a deferred credential at its exact boundary, retains unknown rows and prunes only settled rows', () => {
        const { journal, open, advance } = fixture({ resumeTtlMs: 1000, retentionMs: 5000 });
        const first = took(journal.take('t', owner, request, () => ({ defer: 'deferred_busy' })));
        advance(999);
        expect(journal.read('t', owner, commandId)).toMatchObject({ state: 'deferred', seq: 1 });
        advance(1);
        expect(journal.read('t', owner, commandId)).toMatchObject({ state: 'rejected', seq: 2, code: 'resume_expired' });
        expect(journal.resume('t', owner, request, { receiptSeq: 1, token: first.receipt.resume!.token }, () => ({ accept: true }))).toMatchObject({
            acquired: false,
            receipt: { state: 'rejected', seq: 2, code: 'resume_expired' },
        });

        const settled = { ...request, threadId: 'u', commandId: 'cmd-settled' };
        took(journal.take('u', owner, settled));
        journal.commit('u', owner, settled.commandId, { messageId: 'm-settled', disposition: 'executed' });
        const unknown = { ...request, threadId: 'v', commandId: 'cmd-unknown' };
        took(journal.take('v', owner, unknown));
        const restarted = open();
        restarted.recoverInterrupted();
        expect(restarted.read('v', owner, unknown.commandId)).toMatchObject({ state: 'unknown', seq: 2 });
        advance(10_000);
        const later = open();
        later.recoverInterrupted();
        expect(later.read('u', owner, settled.commandId)).toBeUndefined();
        expect(later.read('v', owner, unknown.commandId)).toMatchObject({ state: 'unknown', seq: 2, code: 'outcome_unknown' });
    });

    it('bounds owner throughput and validates identifiers before registering', () => {
        const { journal } = fixture({ ownerLimitPerMinute: 2 });
        expect(journal.take('t', owner, { ...request, threadId: 'u' })).toBe('INVALID_OPERATION');
        expect(journal.take('t', 'not-an-owner', request)).toBe('INVALID_OPERATION');
        expect(journal.take('t', owner, { ...request, commandId: 'bad id' })).toBe('INVALID_OPERATION');
        expect(took(journal.take('t', owner, request))).toMatchObject({ acquired: true });
        journal.commit('t', owner, request.commandId, { messageId: 'm-1', disposition: 'executed' });
        expect(took(journal.take('u', owner, { ...request, threadId: 'u', commandId: 'cmd-second' }))).toMatchObject({ acquired: true });
        expect(journal.take('v', owner, { ...request, threadId: 'v', commandId: 'cmd-third' })).toBe('BUSY');
    });

    it('only cancels using the current deferred credential, fencing a late resume and accepting a lost reply retry', () => {
        const { journal } = fixture();
        const deferred = took(journal.take('t', owner, request, () => ({ defer: 'deferred_busy' })));
        const credential = deferred.receipt.resume!;
        expect(journal.cancel('t', otherOwner, commandId, credential)).toBe('NOT_FOUND');
        expect(journal.cancel('t', owner, commandId, { ...credential, token: 'wrong-token' })).toBe('OPERATION_CONFLICT');
        expect(journal.cancel('t', owner, commandId, { ...credential, receiptSeq: 2 })).toBe('OPERATION_CONFLICT');
        expect(journal.read('t', owner, commandId)).toMatchObject({ state: 'deferred', seq: 1 });
        const cancelled = journal.cancel('t', owner, commandId, credential);
        expect(cancelled).toMatchObject({ state: 'rejected', seq: 2, code: 'CANCELLED' });
        expect(journal.cancel('t', owner, commandId, credential)).toEqual(cancelled);
        expect(journal.resume('t', owner, request, credential, () => ({ accept: true }))).toMatchObject({
            acquired: false,
            receipt: cancelled,
        });
        expect(journal.cancel('t', owner, 'missing', credential)).toBe('NOT_FOUND');
    });

    it('does not cancel after recovery, lease expiry, or a competing resume', () => {
        const { journal, advance } = fixture({ resumeTtlMs: 100 });
        const first = took(journal.take('t', owner, request, () => ({ defer: 'deferred_busy' }))).receipt.resume!;
        const fresh = took(journal.recoverCredential('t', owner, request, 1)).receipt.resume!;
        expect(journal.cancel('t', owner, commandId, first)).toBe('OPERATION_CONFLICT');
        expect(journal.resume('t', owner, request, fresh, () => ({ accept: true }))).toMatchObject({ acquired: true });
        expect(journal.cancel('t', owner, commandId, fresh)).toBe('OPERATION_CONFLICT');
        expect(journal.read('t', owner, commandId)).toMatchObject({ state: 'processing' });
        const later = { ...request, commandId: 'cmd-later' };
        const expired = took(journal.take('t', owner, later)).receipt.resume!;
        advance(101);
        expect(journal.cancel('t', owner, later.commandId, expired)).toBe('OPERATION_CONFLICT');
        expect(journal.read('t', owner, later.commandId)).toMatchObject({ state: 'rejected', code: 'resume_expired' });
    });
});

describe('turn submission journal on a shared SQLite file', () => {
    it('shares dedupe, binding and one-time resume across two connections and fences stale runners', () => {
        const fixtureFile = fileFixture();
        try {
            const dbA = fixtureFile.openDb();
            const dbB = fixtureFile.openDb();
            const a = new TurnSubmissions(dbA as never);
            const b = new TurnSubmissions(dbB as never);
            dbA.exec('CREATE TABLE IF NOT EXISTS chat_messages(id TEXT PRIMARY KEY, thread_id TEXT, timestamp TEXT, metadata TEXT)');

            expect(took(a.take('t', owner, request))).toMatchObject({ acquired: true, receipt: { state: 'processing', seq: 1 } });
            const duplicate = took(b.take('t', owner, request, () => ({ accept: true })));
            expect(duplicate).toMatchObject({ acquired: false, receipt: { state: 'processing', seq: 1 } });
            expect(b.commit('t', owner, commandId, { messageId: 'm-stale', disposition: 'executed' })).toBeUndefined();

            dbA.exec('BEGIN IMMEDIATE');
            dbA.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run('m-1', 't', new Date().toISOString(), '{}');
            expect(a.commit('t', owner, commandId, { messageId: 'm-1', disposition: 'executed' })).toMatchObject({
                state: 'committed',
                seq: 2,
                messageId: 'm-1',
            });
            dbA.exec('COMMIT');
            expect(b.read('t', owner, commandId)).toMatchObject({ state: 'committed', seq: 2, messageId: 'm-1' });
            expect(a.commit('t', owner, commandId, { messageId: 'm-late', disposition: 'executed' })).toBeUndefined();
            expect(b.reject('t', owner, commandId, 'BUSY')).toBeUndefined();

            const next = { ...request, commandId: 'cmd-concurrent-resume' };
            const deferred = took(a.take('t', owner, next, () => ({ defer: 'deferred_busy' })));
            const token = deferred.receipt.resume!;
            const first = a.resume('t', owner, next, { receiptSeq: token.receiptSeq, token: token.token }, () => ({ accept: true }));
            const second = b.resume('t', owner, next, { receiptSeq: token.receiptSeq, token: token.token }, () => ({ accept: true }));
            if (typeof first === 'string' || typeof second === 'string') throw new Error('unexpected error');
            expect([first.acquired, second.acquired]).toEqual([true, false]);
            expect(second.receipt).toMatchObject({ state: 'processing', seq: 2 });
            expect(b.read('t', owner, next.commandId)).toMatchObject({ state: 'processing', seq: 2 });
        } finally {
            fixtureFile.close();
        }
    });

    it('rolls the receipt back with the user row, and recovers processing as unknown after restart', () => {
        const fixtureFile = fileFixture();
        try {
            const dbA = fixtureFile.openDb();
            const journalA = new TurnSubmissions(dbA as never);
            dbA.exec('CREATE TABLE IF NOT EXISTS chat_messages(id TEXT PRIMARY KEY, thread_id TEXT, timestamp TEXT, metadata TEXT)');
            expect(took(journalA.take('t', owner, request))).toMatchObject({ acquired: true });

            dbA.exec('BEGIN IMMEDIATE');
            dbA.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run('m-rolled-back', 't', new Date().toISOString(), '{}');
            expect(journalA.commit('t', owner, commandId, { messageId: 'm-rolled-back', disposition: 'executed' })).toMatchObject({
                state: 'committed',
            });
            dbA.exec('ROLLBACK');
            expect(journalA.read('t', owner, commandId)).toMatchObject({ state: 'processing', seq: 1 });
            expect(dbA.prepare('SELECT COUNT(*) AS n FROM agent_turn_submission_bindings').get()).toEqual({ n: 0 });
            expect(dbA.prepare('SELECT COUNT(*) AS n FROM chat_messages').get()).toEqual({ n: 0 });

            const dbB = fixtureFile.openDb();
            const restarted = new TurnSubmissions(dbB as never);
            restarted.recoverInterrupted();
            expect(restarted.read('t', owner, commandId)).toMatchObject({ state: 'unknown', seq: 2, code: 'outcome_unknown' });
            expect(journalA.commit('t', owner, commandId, { messageId: 'late', disposition: 'executed' })).toBeUndefined();
        } finally {
            fixtureFile.close();
        }
    });

    it('persists the committed binding across restarts when the transaction commits', () => {
        const fixtureFile = fileFixture();
        try {
            const dbA = fixtureFile.openDb();
            const journalA = new TurnSubmissions(dbA as never);
            dbA.exec('CREATE TABLE IF NOT EXISTS chat_messages(id TEXT PRIMARY KEY, thread_id TEXT, timestamp TEXT, metadata TEXT)');
            expect(took(journalA.take('t', owner, request))).toMatchObject({ acquired: true });
            dbA.exec('BEGIN IMMEDIATE');
            dbA.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run('m-committed', 't', new Date().toISOString(), '{}');
            journalA.commit('t', owner, commandId, { messageId: 'm-committed', disposition: 'executed', settingsRevision: 0 });
            dbA.exec('COMMIT');

            const dbB = fixtureFile.openDb();
            const restarted = new TurnSubmissions(dbB as never);
            restarted.recoverInterrupted();
            expect(restarted.read('t', owner, commandId)).toMatchObject({
                state: 'committed',
                seq: 2,
                messageId: 'm-committed',
                disposition: 'executed',
                settingsRevision: 0,
            });
            expect(took(restarted.take('t', owner, request))).toMatchObject({ acquired: false, receipt: { state: 'committed' } });
            expect(dbB.prepare('SELECT COUNT(*) AS n FROM agent_turn_submission_bindings').get()).toEqual({ n: 1 });
        } finally {
            fixtureFile.close();
        }
    });

    it('keeps the same commandId isolated per pairing and never re-acquires an expired command', () => {
        const fixtureFile = fileFixture();
        try {
            const dbA = fixtureFile.openDb();
            const a = new TurnSubmissions(dbA as never, { resumeTtlMs: 100 });
            expect(took(a.take('t', owner, request))).toMatchObject({ acquired: true });
            expect(took(a.take('t', otherOwner, request))).toMatchObject({
                acquired: false,
                receipt: { state: 'deferred', code: 'deferred_busy' },
            });
            expect(took(a.take('u', otherOwner, { ...request, threadId: 'u' }))).toMatchObject({ acquired: true });
            expect(a.read('t', otherOwner, commandId)).toMatchObject({ state: 'deferred' });
            expect(a.read('u', owner, commandId)).toBeUndefined();
            // Expired deferred receipts are proven not executed, but a repeat never re-acquires them.
            const dbB = fixtureFile.openDb();
            const later = new TurnSubmissions(dbB as never, { now: () => Date.now() + 1000 });
            later.recoverInterrupted();
            expect(later.read('t', otherOwner, commandId)).toMatchObject({ state: 'rejected', code: 'resume_expired' });
            expect(took(later.take('t', otherOwner, request))).toMatchObject({
                acquired: false,
                receipt: { state: 'rejected', code: 'resume_expired' },
            });
        } finally {
            fixtureFile.close();
        }
    });
});

describe('explicit recovery lifecycle', () => {
    it('opening another instance does not settle a live executor record', () => {
        const { journal, open } = fixture();
        expect(took(journal.take('t', owner, request))).toMatchObject({ acquired: true });
        const second = open();
        expect(second.read('t', owner, commandId)).toMatchObject({ state: 'processing', seq: 1 });
        expect(second.commit('t', owner, commandId, { messageId: 'm-stale', disposition: 'executed' })).toBeUndefined();
        expect(journal.commit('t', owner, commandId, { messageId: 'm-1', disposition: 'executed' })).toMatchObject({
            state: 'committed',
            seq: 2,
            messageId: 'm-1',
        });
        expect(second.read('t', owner, commandId)).toMatchObject({ state: 'committed', seq: 2 });
    });
});

describe('credential recovery ordering', () => {
    it('an older recovery request can never overwrite the newer credential', () => {
        const { journal } = fixture({ resumeTtlMs: 1000 });
        const first = took(journal.take('t', owner, request, () => ({ defer: 'deferred_busy' })));
        const recovered = journal.recoverCredential('t', owner, request, 1);
        if (typeof recovered === 'string') throw new Error(recovered);
        expect(recovered.receipt).toMatchObject({ state: 'deferred', seq: 2 });
        const fresh = recovered.receipt.resume!;
        expect(fresh.receiptSeq).toBe(2);
        expect(journal.recoverCredential('t', owner, request, 1)).toBe('OPERATION_CONFLICT');
        expect(journal.resume('t', owner, request, { receiptSeq: 1, token: first.receipt.resume!.token }, () => ({ accept: true }))).toMatchObject({
            acquired: false,
            receipt: { state: 'deferred', seq: 2 },
        });
        expect(journal.resume('t', owner, request, { receiptSeq: fresh.receiptSeq, token: fresh.token }, () => ({ accept: true }))).toMatchObject({
            acquired: true,
            receipt: { state: 'processing', seq: 3 },
        });
    });
});

function runWorker(dir: string, args: string[]): Promise<Record<string, unknown>> {
    const workerPath = join(dir, 'worker.mjs');
    if (!existsSync(workerPath)) {
        const moduleUrl = pathToFileURL(fileURLToPath(new URL('./turn-submissions.ts', import.meta.url))).href;
        const source = [
            "import { DatabaseSync } from 'node:sqlite';",
            "import { TurnSubmissions } from '__MODULE__';",
            'const [dbFile, owner, commandId, action, startAt, seq, token] = process.argv.slice(2);',
            'const db = new DatabaseSync(dbFile);',
            "db.exec('PRAGMA busy_timeout = 8000');",
            'const journal = new TurnSubmissions(db, { resumeTtlMs: 60000 });',
            "const input = { commandId, threadId: 't', parts: [{ type: 'text', text: 'hello' }], intent: 'nextTurn', settings: { expectedSettingsRevision: 0 } };",
            'while (Date.now() < Number(startAt)) {}',
            "db.exec('BEGIN IMMEDIATE');",
            'let result;',
            'try {',
            "  if (action === 'take') result = journal.take('t', owner, input, () => ({ accept: true }));",
            "  else result = journal.resume('t', owner, input, { receiptSeq: Number(seq), token }, () => ({ accept: true }));",
            "  db.exec('COMMIT');",
            '} catch (error) {',
            "  try { db.exec('ROLLBACK'); } catch {}",
            "  result = 'ERR:' + (error && error.message ? error.message : String(error));",
            '}',
            "console.log(typeof result === 'object' ? JSON.stringify({ acquired: result.acquired, state: result.receipt.state, seq: result.receipt.seq, code: result.receipt.code ?? null }) : JSON.stringify({ error: result }));",
        ]
            .join('\n')
            .replace('__MODULE__', moduleUrl);
        writeFileSync(workerPath, source);
    }
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', workerPath, ...args], {
            cwd: fileURLToPath(new URL('..', import.meta.url)),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        child.stdout.on('data', chunk => (out += String(chunk)));
        child.stderr.on('data', chunk => (err += String(chunk)));
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error('worker timeout'));
        }, 20000);
        child.on('error', error => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('exit', code => {
            clearTimeout(timer);
            if (code !== 0) return reject(new Error('worker exit ' + code + ': ' + err));
            try {
                resolve(JSON.parse(out.trim().split('\n').pop() ?? '{}'));
            } catch {
                reject(new Error('worker output: ' + out + err));
            }
        });
    });
}

describe('real process concurrency', () => {
    it('two processes racing the same command acquire execution exactly once', async () => {
        const fx = fileFixture();
        try {
            fx.openDb();
            const start = String(Date.now() + 800);
            const results = await Promise.all([
                runWorker(fx.dir, [fx.file, owner, commandId, 'take', start, '0', 'x']),
                runWorker(fx.dir, [fx.file, owner, commandId, 'take', start, '0', 'x']),
            ]);
            expect(results.filter(r => r.acquired === true)).toHaveLength(1);
            const loser = results.find(r => r.acquired !== true);
            expect(loser).toMatchObject({ acquired: false, state: 'processing', seq: 1 });
            const db = fx.openDb();
            expect(db.prepare('SELECT COUNT(*) AS n FROM agent_turn_submissions WHERE commandId=?').get(commandId)).toEqual({ n: 1 });
        } finally {
            fx.close();
        }
    });

    it('two processes racing different commands on one thread run one and defer the other', async () => {
        const fx = fileFixture();
        try {
            fx.openDb();
            const start = String(Date.now() + 800);
            const results = await Promise.all([
                runWorker(fx.dir, [fx.file, owner, 'cmd-race-a', 'take', start, '0', 'x']),
                runWorker(fx.dir, [fx.file, owner, 'cmd-race-b', 'take', start, '0', 'x']),
            ]);
            expect(results.filter(r => r.acquired === true)).toHaveLength(1);
            const deferred = results.find(r => r.state === 'deferred');
            expect(deferred).toMatchObject({ acquired: false, state: 'deferred', code: 'deferred_busy' });
            const db = fx.openDb();
            expect(db.prepare("SELECT COUNT(*) AS n FROM agent_turn_submissions WHERE state='processing'").get()).toEqual({ n: 1 });
        } finally {
            fx.close();
        }
    });

    it('two processes racing the same resume credential advance exactly once', async () => {
        const fx = fileFixture();
        try {
            const db = fx.openDb();
            const setup = new TurnSubmissions(db as never, { resumeTtlMs: 60000 });
            const deferred = took(setup.take('t', owner, request, () => ({ defer: 'deferred_busy' })));
            const token = deferred.receipt.resume!;
            const start = String(Date.now() + 800);
            const results = await Promise.all([
                runWorker(fx.dir, [fx.file, owner, commandId, 'resume', start, String(token.receiptSeq), token.token]),
                runWorker(fx.dir, [fx.file, owner, commandId, 'resume', start, String(token.receiptSeq), token.token]),
            ]);
            expect(results.filter(r => r.acquired === true)).toHaveLength(1);
            const second = results.find(r => r.acquired !== true);
            expect(second).toMatchObject({ acquired: false, state: 'processing', seq: 2 });
            expect(db.prepare('SELECT COUNT(*) AS n FROM agent_turn_submissions WHERE commandId=?').get(commandId)).toEqual({ n: 1 });
        } finally {
            fx.close();
        }
    });
});
