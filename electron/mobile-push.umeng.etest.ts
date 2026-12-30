import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { describe, expect, it } from 'vitest';
import { DatabaseService } from './database-sqlite';
import { CompletionOutbox } from './completion-outbox';
import { MobilePushService, registerMobilePushRoutes, type MobilePushFrame } from './mobile-push';
import { signUmengRequest, UmengPushDispatcher } from './umeng-push';

const UMENG_TOKEN = 'Artfws9cl-LCHHo0BDhcFCXavttflFE23wEfEgBG8Yks';
const APP_KEY = 'APPKEY';
const SECRET = 'SECRET';
const DESKTOP_ID = '11111111-2222-4333-8444-555555555555';

interface Captured {
    url: string;
    body: string;
}

async function fakeUmeng(
    handler: (req: Captured) => { status?: number; body: unknown }
): Promise<{ url: string; requests: Captured[]; close: () => Promise<void> }> {
    const requests: Captured[] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
            const captured = { url: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') };
            requests.push(captured);
            const answer = handler(captured);
            res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(answer.body));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    return {
        url: `http://127.0.0.1:${port}/api/send`,
        requests,
        close: () => new Promise<void>(resolve => server.close(() => resolve())),
    };
}

describe('Umeng push registration -> policy -> signed HTTP (integration)', () => {
    it('stores the Umeng device over the route and sends a reply through the fake Umeng API', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alma-umeng-etest-'));
        const db = new DatabaseService();
        (db as unknown as { dbPath: string }).dbPath = path.join(dir, 'test.db');
        await db.initialize();

        const umeng = await fakeUmeng(() => ({ body: { ret: 'SUCCESS', data: { msg_id: 'm1' } } }));
        const relayFrames: MobilePushFrame[] = [];
        const dispatcher = new UmengPushDispatcher(
            { appKey: APP_KEY, appMasterSecret: SECRET },
            {
                endpoint: umeng.url,
                fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)) as typeof fetch,
                now: () => new Date(1_800_000_000_000),
                logger: { warn: () => {}, info: () => {} },
            }
        );
        const outbox = new CompletionOutbox({
            db: () => db.getSqlite(),
            devices: () => db.listMobilePushDevices(),
            desktopId: () => DESKTOP_ID,
            pairingKey: () => 'abcd1234abcd1234',
            muted: () => false,
            sender: dispatcher,
            now: () => 1_800_000_000_000,
        });
        const service = new MobilePushService(
            db,
            {
                send: frame => {
                    relayFrames.push(frame);
                    return true;
                },
                pairingKey: () => 'abcd1234abcd1234',
            },
            () => new Date(1_800_000_000_000),
            { umeng: dispatcher, desktopId: () => DESKTOP_ID, enqueueCompletion: (d, thread, turn) => outbox.enqueue(d, thread, turn) }
        );
        const app = express();
        app.use(express.json());
        registerMobilePushRoutes(app, { getService: () => service, relayConnected: () => false });
        const server = app.listen(0, '127.0.0.1');
        await new Promise<void>(resolve => server.once('listening', () => resolve()));
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        try {
            const getEmpty = await (await fetch(`${base}/api/mobile/push-devices`)).json();
            expect(getEmpty).toEqual({ devices: [], pushCapable: true });

            const registered = await fetch(`${base}/api/mobile/push-devices`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    token: UMENG_TOKEN,
                    platform: 'android',
                    provider: 'umeng',
                    deviceId: 'push-device-0001',
                    deviceName: 'Android 15',
                    appVersion: '0.7.70+241',
                }),
            });
            expect(registered.status).toBe(200);
            expect(await registered.json()).toMatchObject({ ok: true, pushCapable: true });
            const stored = db.listMobilePushDevices();
            expect(stored).toHaveLength(1);
            expect(stored[0]).toMatchObject({ token: UMENG_TOKEN, platform: 'android', provider: 'umeng', deviceId: 'push-device-0001' });

            const listed = await (await fetch(`${base}/api/mobile/push-devices`)).json();
            expect(listed.devices[0]).toMatchObject({ token: UMENG_TOKEN.slice(0, 8), platform: 'android', provider: 'umeng' });

            const frame = service.notify({ threadId: 't1', title: 'Trip plan', body: 'Booked the train.', kind: 'reply' });
            expect(frame).toBeNull();
            expect(relayFrames).toHaveLength(0);
            await dispatcher.whenIdle();
            expect(umeng.requests).toHaveLength(1);
            const captured = umeng.requests[0];
            const sign = new URL(captured.url, 'http://127.0.0.1').searchParams.get('sign');
            expect(sign).toBe(signUmengRequest(umeng.url, captured.body, SECRET));
            const body = JSON.parse(captured.body) as {
                appkey: string;
                timestamp: string;
                type: string;
                device_tokens: string;
                production_mode: string;
                payload: { display_type: string; body: Record<string, string>; extra: Record<string, string> };
            };
            expect(body.appkey).toBe(APP_KEY);
            expect(body.timestamp).toBe('1800000000');
            expect(body.type).toBe('unicast');
            expect(body.device_tokens).toBe(UMENG_TOKEN);
            expect(body.production_mode).toBe('true');
            expect(body.payload.display_type).toBe('notification');
            expect(body.payload.body).toMatchObject({
                title: 'Trip plan',
                text: 'Booked the train.',
                after_open: 'go_app',
                play_sound: 'true',
            });
            expect(body.payload.extra).toEqual({
                threadId: 't1',
                kind: 'reply',
                desktopId: DESKTOP_ID,
                mac: 'abcd1234abcd1234',
            });

            service.registerDevice({ token: 'a'.repeat(64), platform: 'ios', deviceId: 'other-device-0002' });
            const done = { threadId: 't1', title: 'private', body: 'secret', kind: 'reply' } as const;
            service.notify(done, { turnId: 'turn', relay: false });
            service.notify(done, { turnId: 'turn', relay: false });
            await outbox.drain();
            expect(relayFrames).toHaveLength(0);
            expect(umeng.requests).toHaveLength(2);
            const completion = umeng.requests[1];
            expect(new URL(completion.url, umeng.url).searchParams.get('sign')).toBe(signUmengRequest(umeng.url, completion.body, SECRET));
            expect(completion.body).not.toMatch(/private|secret/);
            expect(JSON.parse(completion.body).payload.extra).toEqual(body.payload.extra);
            service.unregisterDevice('a'.repeat(64));

            // Turning notifications off on the phone (saved in its row) stops sends.
            const updated = await fetch(`${base}/api/mobile/push-devices`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    token: UMENG_TOKEN,
                    platform: 'android',
                    provider: 'umeng',
                    notify: { level: 'off', sound: true, batch: 0, mirrors: [], lang: 'en' },
                }),
            });
            expect(updated.status).toBe(200);
            service.notify({ threadId: 't1', title: 'Trip plan', body: 'Second reply.', kind: 'reply' });
            service.notify(done, { turnId: 'off', relay: false });
            await outbox.drain();
            await dispatcher.whenIdle();
            expect(umeng.requests).toHaveLength(2);
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
            await umeng.close();
            db.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('rejects a non-Umeng token on the route', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alma-umeng-etest-'));
        const db = new DatabaseService();
        (db as unknown as { dbPath: string }).dbPath = path.join(dir, 'test.db');
        await db.initialize();
        const service = new MobilePushService(db, { send: () => true });
        const app = express();
        app.use(express.json());
        registerMobilePushRoutes(app, { getService: () => service, relayConnected: () => false });
        const server = app.listen(0, '127.0.0.1');
        await new Promise<void>(resolve => server.once('listening', () => resolve()));
        try {
            const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            const res = await fetch(`${base}/api/mobile/push-devices`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ token: 'too-short', platform: 'android', provider: 'umeng' }),
            });
            expect(res.status).toBe(400);
            expect(await res.json()).toEqual({ error: 'Invalid device token' });
            expect(db.listMobilePushDevices()).toHaveLength(0);
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
            db.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
