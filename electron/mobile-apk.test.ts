import { expect, test } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mobileApk } from './mobile-apk';

test('private mobile feed serves bounded APK ranges and refuses arbitrary files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alma-apk-'));
    try {
        await mkdir(join(dir, 'trial'));
        await writeFile(join(dir, 'trial', 'manifest.json'), '{}');
        await writeFile(join(dir, 'trial', 'mobile.apk'), Buffer.alloc(1048580, 7));
        const get = (name: string) => mobileApk('/__alma_apk__/' + name, dir);
        expect(await (await get('trial/manifest.json')).text()).toBe('{}');
        expect((await (await get('trial/mobile.apk?offset=0')).arrayBuffer()).byteLength).toBe(1048576);
        expect((await (await get('trial/mobile.apk?offset=1048576')).arrayBuffer()).byteLength).toBe(4);
        for (const name of [
            '../trial/manifest.json',
            'trial/../manifest.json',
            'trial/mobile.apk?offset=-1',
            'trial/key.pem',
            'trial/manifest.json?offset=2',
            'trial/a%2fb.apk',
        ]) {
            expect((await get(name)).ok).toBe(false);
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
