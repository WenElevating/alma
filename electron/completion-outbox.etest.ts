import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowCompletion } from './mobile-completion';
import { describe, expect, it, vi } from 'vitest';
import { CompletionOutbox, completionSchema } from './completion-outbox';
import { UmengPushDispatcher } from './umeng-push';
import type { MobilePushDevice } from './mobile-push';

function fixture(path = ':memory:') {
    const db = new Database(path);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.exec(completionSchema);
    let now = 1_800_000_000_000;
    const device: MobilePushDevice = {
        platform: 'android',
        provider: 'umeng',
        token: 'secret-token',
        deviceId: 'phone',
        environment: 'production',
        appVersion: null,
        deviceName: null,
        createdAt: '',
        updatedAt: '',
        notify: { level: 'all', lang: 'zh', sound: false, batch: 0, mirrors: [] },
    };
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"ret":"SUCCESS","data":{"msg_id":"msg1"}}'));
    const sender = new UmengPushDispatcher(
        { appKey: 'app', appMasterSecret: 'secret' },
        {
            fetchImpl: fetch as typeof globalThis.fetch,
            now: () => new Date(now),
        }
    );
    const open = () =>
        new CompletionOutbox({
            db: () => db,
            devices: () => [device],
            now: () => now,
            desktopId: () => 'desk',
            pairingKey: () => 'mac',
            sender,
            muted: () => false,
        });
    const state = () => db.prepare('SELECT state, attempts, msg_id FROM mobile_completion_outbox ORDER BY id').all();
    return { db, device, fetch, open, state, advance: (ms: number) => (now += ms) };
}

describe('completion outbox', () => {
    it('recovers on restart, deduplicates across workers and token rotation, and only sends routing metadata', async () => {
        const { db, device, fetch, open, state } = fixture();
        open().enqueue(device, 'thread', 'turn1');
        device.token = 'new-token';
        open().enqueue(device, 'thread', 'turn1');
        expect(JSON.stringify(db.prepare('SELECT * FROM mobile_completion_outbox').all())).not.toContain('token');
        await Promise.all([open().drain(), open().drain()]);
        expect(fetch).toHaveBeenCalledTimes(1);
        const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
        expect(body.device_tokens).toBe('new-token');
        expect(body.payload.body).toMatchObject({ title: 'Alma', text: '会话已完成', play_sound: 'false' });
        expect(body.payload.extra).toEqual({ threadId: 'thread', desktopId: 'desk', mac: 'mac', kind: 'reply' });
        expect(body.policy.expire_time).toBeTruthy();
        expect(state()).toEqual([{ state: 'accepted', attempts: 1, msg_id: 'msg1' }]);
        open().enqueue(device, 'thread', 'turn2');
        await open().drain();
        expect(fetch).toHaveBeenCalledTimes(2);
        db.close();
    });

    it('retries only explicit transient rejection and preserves an uncertain outcome', async () => {
        const { device, fetch, open, state, advance } = fixture();
        fetch.mockResolvedValueOnce(new Response('{"ret":"FAIL"}', { status: 503 })).mockRejectedValueOnce(new Error('timeout'));
        open().enqueue(device, 'thread', 'turn1');
        await open().drain();
        expect(state()).toMatchObject([{ state: 'queued', attempts: 1 }]);
        advance(6000);
        await open().drain();
        advance(60000);
        await open().drain();
        expect(state()).toMatchObject([{ state: 'unknown', attempts: 2 }]);
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('honors expiry, changed phone preferences and restart while sending', async () => {
        const { db, device, fetch, open, state, advance } = fixture();
        open().enqueue(device, 'thread', 'old');
        open().enqueue(device, 'thread', 'interrupted');
        db.exec("UPDATE mobile_completion_outbox SET state='sending' WHERE turn_id='interrupted'");
        advance(901000);
        open().enqueue(device, 'thread', 'revoked');
        device.notify!.level = 'off';
        await open().drain();
        expect(fetch).not.toHaveBeenCalled();
        expect(state()).toMatchObject([{ state: 'expired' }, { state: 'unknown' }, { state: 'skipped' }]);
    });

    it('retries connection refusal before a request could leave the computer', async () => {
        const { device, fetch, open, state, advance } = fixture();
        fetch.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
        open().enqueue(device, 'thread', 'disconnected');
        await open().drain();
        expect(state()).toMatchObject([{ state: 'queued', attempts: 1 }]);
        advance(6000);
        await open().drain();
        expect(state()).toMatchObject([{ state: 'accepted', attempts: 2 }]);
    });

    it('limits retries to three attempts and treats permanent rejection as terminal', async () => {
        const { device, fetch, open, advance, state } = fixture();
        fetch.mockImplementation(async () => new Response('{"ret":"FAIL"}', { status: 429 }));
        open().enqueue(device, 'thread', 'limited');
        for (let i = 0; i < 4; i++) {
            await open().drain();
            advance(31000);
        }
        fetch.mockResolvedValueOnce(new Response('{"ret":"FAIL"}'));
        open().enqueue(device, 'thread', 'invalid');
        await open().drain();
        expect(fetch).toHaveBeenCalledTimes(4);
        expect(state()).toMatchObject([
            { state: 'rejected', attempts: 3 },
            { state: 'rejected', attempts: 1 },
        ]);
    });

    it('claims a persisted job once across two SQLite connections after restart', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'alma-completion-'));
        const path = join(dir, 'outbox.db');
        const first = fixture(path);
        first.open().enqueue(first.device, 'thread', 'one');
        first.db.close();
        const a = fixture(path);
        const b = fixture(path);
        try {
            await Promise.all([a.open().drain(), b.open().drain()]);
            expect(a.fetch.mock.calls.length + b.fetch.mock.calls.length).toBe(1);
            expect(a.state()).toEqual(b.state());
            expect(a.state()).toMatchObject([{ state: 'accepted' }]);
        } finally {
            a.db.close();
            b.db.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('measures activity policy and durable enqueue without network I/O', () => {
        const dir = mkdtempSync(join(tmpdir(), 'alma-completion-perf-'));
        const { db, device, open, fetch } = fixture(join(dir, 'queue.db'));
        const queue = open();
        const log = vi.spyOn(console, 'info').mockImplementation(() => {});
        const policy: number[] = [],
            insert: number[] = [];
        try {
            for (let i = 0; i < 1000; i++) {
                const start = performance.now();
                const allowed = allowCompletion('always', i % 2 === 0);
                const decided = performance.now();
                if (allowed) queue.enqueue(device, 'thread', String(i));
                policy.push(decided - start);
                insert.push(performance.now() - decided);
            }
            const p95 = (samples: number[]) => samples.sort((a, b) => a - b)[949];
            console.log('completion WAL n=1000 p95 (ms)', { policy: p95(policy), insert: p95(insert) });
            expect(db.prepare('SELECT count(*) FROM mobile_completion_outbox').pluck().get()).toBe(1000);
            expect(fetch).not.toHaveBeenCalled();
        } finally {
            log.mockRestore();
            db.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('respects the digest window without waking a phone for every held reply', async () => {
        const { device, fetch, open, advance } = fixture();
        device.notify!.batch = 5;
        open().enqueue(device, 'thread', 'first');
        await open().drain();
        advance(100);
        open().enqueue(device, 'thread', 'second');
        open().enqueue(device, 'thread', 'third');
        await open().drain();
        expect(fetch).toHaveBeenCalledTimes(1);
        advance(300000);
        await open().drain();
        expect(fetch).toHaveBeenCalledTimes(2);
    });
});
