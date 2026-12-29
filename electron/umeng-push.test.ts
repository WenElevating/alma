import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
    buildUmengPayload,
    buildUmengRequest,
    loadUmengPushConfig,
    signUmengRequest,
    UMENG_MAX_TOKENS,
    UMENG_PUSH_ENDPOINT,
    UmengPushDispatcher,
    umengPushEndpoint,
    type UmengPushConfig,
    type UmengPushMessage,
} from './umeng-push';

const SECRET = 'SECRET';
const CONFIG: UmengPushConfig = { appKey: 'APPKEY', appMasterSecret: SECRET };
const DESKTOP_ID = '11111111-2222-4333-8444-555555555555';
const MESSAGE: UmengPushMessage = {
    title: 'My thread',
    body: 'Hello world',
    kind: 'question',
    threadId: 't1',
    data: { requestId: 'r1' },
    mac: 'abcd1234abcd1234',
    desktopId: DESKTOP_ID,
};

// Shared with server-go/internal/umengpush/umengpush_test.go.
const GOLDEN_REQUEST =
    '{"appkey":"APPKEY","timestamp":"1800000000","type":"unicast","device_tokens":"TOKA","payload":{"display_type":"notification","body":{"ticker":"My thread","title":"My thread","text":"Hello world","after_open":"go_app","play_sound":"true","play_vibrate":"true","play_lights":"true"},"extra":{"threadId":"t1","kind":"question","desktopId":"11111111-2222-4333-8444-555555555555","mac":"abcd1234abcd1234","requestId":"r1"}},"production_mode":"true","description":"Alma notification"}';
const GOLDEN_SIGN = 'ccee7146f10939294171cce5da93709f';

function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'alma-umeng-push-'));
}

describe('loadUmengPushConfig', () => {
    it('reads appKey and appMasterSecret from the local config file', () => {
        const dir = tempDir();
        try {
            fs.writeFileSync(path.join(dir, 'umeng-push.json'), JSON.stringify({ appKey: ' APP ', appMasterSecret: ' s ' }));
            expect(loadUmengPushConfig(dir, {})).toEqual({ appKey: 'APP', appMasterSecret: 's' });
            expect(loadUmengPushConfig(null, { ALMA_UMENG_PUSH_CONFIG: path.join(dir, 'umeng-push.json') })).toEqual({
                appKey: 'APP',
                appMasterSecret: 's',
            });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('returns null for missing or incomplete files', () => {
        const dir = tempDir();
        try {
            expect(loadUmengPushConfig(dir, {})).toBeNull();
            fs.writeFileSync(path.join(dir, 'umeng-push.json'), JSON.stringify({ appKey: 'APP' }));
            expect(loadUmengPushConfig(dir, {})).toBeNull();
            fs.writeFileSync(path.join(dir, 'umeng-push.json'), 'not json');
            expect(loadUmengPushConfig(dir, {})).toBeNull();
            expect(loadUmengPushConfig(null, {})).toBeNull();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('uses the msgapi endpoint unless overridden', () => {
        expect(umengPushEndpoint({})).toBe(UMENG_PUSH_ENDPOINT);
        expect(umengPushEndpoint({ ALMA_UMENG_PUSH_ENDPOINT: ' http://127.0.0.1:1234/send ' })).toBe('http://127.0.0.1:1234/send');
    });
});

describe('Umeng payload', () => {
    it('builds the msgapi request matching the Go server golden', () => {
        const body = buildUmengRequest(MESSAGE, ['TOKA'], { appKey: 'APPKEY', timestamp: '1800000000' });
        expect(JSON.stringify(body)).toBe(GOLDEN_REQUEST);
        expect(signUmengRequest(UMENG_PUSH_ENDPOINT, GOLDEN_REQUEST, SECRET)).toBe(GOLDEN_SIGN);
    });

    it('sends listcast for several tokens and keeps sounds off when quiet', () => {
        const request = buildUmengRequest({ ...MESSAGE, quiet: true, mac: null, desktopId: null }, ['A', 'B'], {
            appKey: 'APPKEY',
            timestamp: '1',
        });
        const payload = request.payload as {
            body: Record<string, string>;
            extra: Record<string, string>;
        };
        expect(request.type).toBe('listcast');
        expect(request.device_tokens).toBe('A,B');
        expect(payload.body.play_sound).toBe('false');
        expect(payload.body.play_vibrate).toBe('false');
        expect(payload.body.play_lights).toBe('false');
        expect(payload.extra).toEqual({ threadId: 't1', kind: 'question', requestId: 'r1' });
    });

    it('sorts data keys and does not let data override the reserved keys', () => {
        const payload = buildUmengPayload({
            ...MESSAGE,
            data: { z: '1', a: '2', threadId: 'spoof', kind: 'spoof' },
        }) as { extra: Record<string, string> };
        expect(Object.keys(payload.extra)).toEqual(['threadId', 'kind', 'desktopId', 'mac', 'a', 'z']);
        expect(payload.extra.threadId).toBe('t1');
        expect(payload.extra.kind).toBe('question');
    });
});

describe('UmengPushDispatcher', () => {
    it('posts signed requests and batches tokens at 500', async () => {
        const calls: Array<{ url: string; body: string; init: Record<string, unknown> }> = [];
        const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push({
                url: String(input),
                body: String(init?.body ?? ''),
                init: init as Record<string, unknown>,
            });
            return new Response(JSON.stringify({ ret: 'SUCCESS', data: { msg_id: 'm1' } }), { status: 200 });
        }) as typeof fetch;
        const dispatcher = new UmengPushDispatcher(CONFIG, {
            fetchImpl,
            now: () => new Date(1_800_000_000_000),
            endpoint: 'https://msgapi.umeng.com/api/send',
            logger: { warn: () => {}, info: () => {} },
        });
        const tokens = Array.from({ length: UMENG_MAX_TOKENS + 1 }, (_, i) => `t${String(i).padStart(3, '0')}`);
        dispatcher.enqueue(tokens, MESSAGE);
        await dispatcher.whenIdle();

        expect(calls).toHaveLength(2);
        expect(calls.map(c => String(JSON.parse(c.body).type))).toEqual(['listcast', 'unicast']);
        expect(JSON.parse(calls[0].body).device_tokens.split(',').length).toBe(UMENG_MAX_TOKENS);
        expect(JSON.parse(calls[1].body).device_tokens).toBe(tokens[UMENG_MAX_TOKENS]);
        const firstBody = calls[0].body;
        const sign = signUmengRequest('https://msgapi.umeng.com/api/send', firstBody, SECRET);
        expect(calls[0].url).toBe(`https://msgapi.umeng.com/api/send?sign=${sign}`);
        expect(calls[0].init.almaTimeoutMs).toBe(5000);
        expect(calls[0].init.almaRetryAttempts).toBe(0);
    });

    it('is disabled without config and warns once without tokens', async () => {
        const warnings: string[] = [];
        let fetched = 0;
        const dispatcher = new UmengPushDispatcher(null, {
            fetchImpl: (async () => {
                fetched++;
                return new Response('{}');
            }) as typeof fetch,
            logger: { warn: (...args: unknown[]) => void warnings.push(args.map(String).join(' ')), info: () => {} },
        });
        expect(dispatcher.configured).toBe(false);
        dispatcher.enqueue(['supersecrettoken'], MESSAGE);
        dispatcher.enqueue(['supersecrettoken'], MESSAGE);
        await dispatcher.whenIdle();
        expect(fetched).toBe(0);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).not.toContain('supersecrettoken');
    });

    it('logs a rejected response and never throws into the caller', async () => {
        const warnings: string[] = [];
        const dispatcher = new UmengPushDispatcher(CONFIG, {
            fetchImpl: (async () => new Response(JSON.stringify({ ret: 'FAIL', data: 'bad token' }), { status: 200 })) as typeof fetch,
            logger: { warn: (...args: unknown[]) => void warnings.push(args.map(String).join(' ')), info: () => {} },
        });
        dispatcher.enqueue(['supersecrettoken'], MESSAGE);
        await dispatcher.whenIdle();
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('FAIL');
        expect(warnings[0]).not.toContain('supersecrettoken');
    });

    it('handles transport errors without rejecting whenIdle', async () => {
        const warnings: string[] = [];
        const dispatcher = new UmengPushDispatcher(CONFIG, {
            fetchImpl: (async () => {
                throw new Error('connect ECONNREFUSED');
            }) as typeof fetch,
            logger: { warn: (...args: unknown[]) => void warnings.push(args.map(String).join(' ')), info: () => {} },
        });
        dispatcher.enqueue(['TOKEN'], MESSAGE);
        await expect(dispatcher.whenIdle()).resolves.toBeUndefined();
        expect(warnings[0]).toContain('ECONNREFUSED');
    });
});
