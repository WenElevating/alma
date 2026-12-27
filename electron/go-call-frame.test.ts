import { afterEach, describe, expect, it } from 'vitest';
import { goBridgeFetch, useGoCallFrame } from './go-call-frame';

afterEach(() => useGoCallFrame(null));

describe('goBridgeFetch (go-bridge prepare frames)', () => {
    it('hands the caller its wait for the frame has to answer in', async () => {
        const waits: Array<number | undefined> = [];
        useGoCallFrame(async (path, body, waitMs) => {
            waits.push(waitMs);
            return { status: 200, body: JSON.stringify({ path, body }) };
        });
        const res = await goBridgeFetch('/__alma_go/turn/snapshot', '{}', async () => new Response('http'), 30 * 60_000);
        expect(waits).toEqual([30 * 60_000]);
        expect(await res.json()).toEqual({ path: '/__alma_go/turn/snapshot', body: '{}' });
    });

    it('leaves the everyday wait to the bridge when the caller names none', async () => {
        let got: unknown = 'unset';
        useGoCallFrame(async (_path, _body, waitMs) => {
            got = waitMs;
            return { status: 200, body: '{}' };
        });
        await goBridgeFetch('/__alma_go/title/schedule', '{}', async () => new Response('http'));
        expect(got).toBeUndefined();
    });

    it('posts over HTTP untouched when no frame can go', async () => {
        useGoCallFrame(null);
        let asked = false;
        const res = await goBridgeFetch(
            '/__alma_go/turn/snapshot',
            '{}',
            async () => {
                asked = true;
                return new Response('http');
            },
            30 * 60_000
        );
        expect(asked).toBe(true);
        expect(await res.text()).toBe('http');
    });
});
