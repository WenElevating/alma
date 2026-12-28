/**
 * Alma 图片附件网关：上传回执、会话绑定、内容寻址存储与回读。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AlmaHttpClient } from '../src/integrations/alma/client/http.ts';
import { AlmaAttachmentGateway, ALMA_IMAGE_LIMITS } from '../src/integrations/alma/gateway/attachments.ts';
import { startFakeAlma } from './alma/fake-alma.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZVZsAAAAASUVORK5CYII=', 'base64');

test('uploadImageStream 上传到 Alma、发会话绑定的回执并持久化字节', async t => {
    const fake = await startFakeAlma();
    const dir = await mkdtemp(join(tmpdir(), 'alma-attachments-'));
    t.after(async () => {
        await rm(dir, { recursive: true, force: true });
        await fake.close();
    });
    const http = new AlmaHttpClient({ baseUrl: fake.baseUrl });
    const gateway = new AlmaAttachmentGateway({ http, storeDir: dir });
    const hash = createHash('sha256').update(PNG).digest('hex');
    const signal = new AbortController().signal;
    const data = (async function* () {
        yield PNG.subarray(0, 8);
        yield PNG.subarray(8);
    })();
    const uploaded = await gateway.uploadImageStream({ sessionId: 't-1', data, mediaType: 'image/png', signal, name: 'shot.png' });
    assert.deepEqual(uploaded.image, {
        attachmentId: `sha256:${hash}`,
        mediaType: 'image/png',
        bytes: PNG.length,
        width: 640,
        height: 480,
        name: 'shot.png',
    });
    assert.equal(fake.state.uploads.length, 1);
    assert.equal(fake.state.uploads[0]!.mediaType, 'image/png');
    assert.equal(fake.state.uploads[0]!.bytes, PNG.length);

    // 别的会话不能兑换；兑换一次后作废。
    assert.equal(gateway.redeem('t-other', uploaded.receiptId), undefined);
    const redeemed = gateway.redeem('t-1', uploaded.receiptId);
    assert.equal(redeemed?.attachmentId, `sha256:${hash}`);
    assert.equal(redeemed?.url, `${fake.baseUrl}/api/gallery/cache/${fake.state.uploads[0]!.filename}`);
    assert.equal(gateway.redeem('t-1', uploaded.receiptId), undefined);

    // 回读：本实例与同目录的新实例都能按 hash 取回原始字节。
    const ref = { attachmentId: `sha256:${hash}`, mediaType: 'image/png', bytes: PNG.length };
    assert.deepEqual(Buffer.from((await gateway.readImage(ref)).data), PNG);
    const reopened = new AlmaAttachmentGateway({ http, storeDir: dir });
    assert.deepEqual(Buffer.from((await reopened.readImage(ref)).data), PNG);
    await assert.rejects(() => reopened.readImage({ attachmentId: 'sha256:bad', mediaType: 'image/png', bytes: PNG.length }));
});

test('uploadImageStream 拒绝不支持的类型与超限流', async t => {
    const fake = await startFakeAlma();
    t.after(async () => fake.close());
    const gateway = new AlmaAttachmentGateway({ http: new AlmaHttpClient({ baseUrl: fake.baseUrl }) });
    const signal = new AbortController().signal;
    await assert.rejects(
        () =>
            gateway.uploadImageStream({
                sessionId: 't-1',
                data: (async function* () {
                    yield Buffer.from('GIF89a');
                })(),
                mediaType: 'image/svg+xml',
                signal,
            }),
        /unsupported media/i
    );
    const tooLarge = new Uint8Array(ALMA_IMAGE_LIMITS.maxImageBytes + 1);
    await assert.rejects(
        () =>
            gateway.uploadImageStream({
                sessionId: 't-1',
                data: (async function* () {
                    yield tooLarge;
                })(),
                mediaType: 'image/png',
                signal,
            }),
        /too large/i
    );
});
