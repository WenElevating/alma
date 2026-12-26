import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const assetPath = /^\/__alma_apk__\/([a-z][a-z0-9-]{0,31})\/(manifest\.json|[A-Za-z0-9_-][A-Za-z0-9_.-]{0,126}\.apk)(?:\?offset=([0-9]{1,9}))?$/;

/** Private, read-only feed inside an authenticated Alma tunnel. Never mounted on Express. */
export async function mobileApk(
    path: string,
    root = process.env.ALMA_MOBILE_UPDATE_DIR || join(homedir(), '.alma', 'mobile-updates', 'android')
): Promise<Response> {
    const missing = () => new Response(null, { status: 404 });
    const match = assetPath.exec(path);
    if (!match || match[0] !== path) return missing();
    const [, channel, file, rawOffset] = match;
    const manifest = file === 'manifest.json';
    if (manifest && rawOffset !== undefined) return missing();
    const offset = Number(rawOffset || 0);
    try {
        const dir = await realpath(root);
        const target = join(dir, channel, file);
        if ((await realpath(target)) !== target) return missing();
        const fd = await open(target, 'r');
        try {
            const info = await fd.stat();
            if (!info.isFile() || offset >= info.size || info.size > (manifest ? 131072 : 314572800)) return missing();
            const data = new Uint8Array(Math.min(1048576, info.size - offset));
            const { bytesRead } = await fd.read(data, 0, data.length, offset);
            if (bytesRead !== data.length) return missing();
            return new Response(data, { headers: { 'content-type': manifest ? 'application/json' : 'application/octet-stream' } });
        } finally {
            await fd.close();
        }
    } catch {
        return missing();
    }
}
