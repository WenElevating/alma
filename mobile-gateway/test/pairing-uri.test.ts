/**
 * 二维码载荷契约：`dsh-pair://v1` 的键名与手机端解析器逐字对齐。
 *
 * 这两侧必须一致——手机 `pair_qr.dart` 只认 `pairing_id` / `challenge` /
 * `expires_at` / `endpoint` / `tls_fp`，用缩写键会被判为缺字段。共享向量见
 * `apps/mobile/test/fixtures/pairing-vectors.json`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pairingUri, PAIRING_URI_PREFIX } from '../src/ui/pairing-uri.ts';
import type { PairingQr } from '../src/ui/contract.ts';

const vectors = JSON.parse(readFileSync(new URL('../protocol/test/fixtures/pairing-vectors.json', import.meta.url), 'utf8')) as {
    qr_payload: { valid: { name: string; uri: string; parsed: Record<string, unknown> }[] };
};

const baseQr: PairingQr = {
    version: 1,
    pairing_id: 'p1',
    challenge: 'c1',
    expires_at: 1_700_000_000_000,
};

test('二维码载荷只用契约键名，不含缩写别名', () => {
    const uri = pairingUri(baseQr);
    assert.ok(uri.startsWith(PAIRING_URI_PREFIX), uri);
    const params = new URL(uri.replace('dsh-pair://', 'https://')).searchParams;
    assert.deepEqual([...params.keys()], ['pairing_id', 'challenge', 'expires_at']);
    for (const alias of ['pid', 'c', 'exp', 'ep', 'fp']) assert.equal(params.has(alias), false, alias);
});

test('endpoint / relay / tls_fp 可选：有则带、无则省略', () => {
    const withBoth = new URL(
        pairingUri({ ...baseQr, endpoint: 'https://192.168.1.5:63646', relay: 'https://relay.example.com:8443', tls_fp: 'SHA256:abc' }).replace(
            'dsh-pair://',
            'https://'
        )
    );
    assert.equal(withBoth.searchParams.get('endpoint'), 'https://192.168.1.5:63646');
    assert.equal(withBoth.searchParams.get('relay'), 'https://relay.example.com:8443');
    assert.equal(withBoth.searchParams.get('tls_fp'), 'SHA256:abc');

    const plain = new URL(pairingUri(baseQr).replace('dsh-pair://', 'https://'));
    assert.equal(plain.searchParams.has('endpoint'), false);
    assert.equal(plain.searchParams.has('relay'), false);
    assert.equal(plain.searchParams.has('tls_fp'), false);

    // 空串等于没配：不能生成 `relay=`，否则手机会多一条必然失败的候选。
    const emptyRelay = new URL(pairingUri({ ...baseQr, relay: '' }).replace('dsh-pair://', 'https://'));
    assert.equal(emptyRelay.searchParams.has('relay'), false);
});

test('两条地址并列出现：局域网在前，公网在后，手机据此自己选路', () => {
    const params = new URL(
        pairingUri({
            ...baseQr,
            endpoint: 'https://192.168.1.5:63646',
            relay: 'https://relay.example.com:8443',
            tls_fp: 'fp',
        }).replace('dsh-pair://', 'https://')
    ).searchParams;
    assert.deepEqual([...params.keys()], ['endpoint', 'relay', 'pairing_id', 'challenge', 'expires_at', 'tls_fp']);
});

test('与手机端共享向量互认：解析结果逐字段相同', () => {
    for (const vector of vectors.qr_payload.valid) {
        const parsed = new URL(vector.uri.replace('dsh-pair://', 'https://'));
        const rebuilt = new URL(
            pairingUri({
                version: 1,
                endpoint: parsed.searchParams.get('endpoint') ?? undefined,
                relay: parsed.searchParams.get('relay') ?? undefined,
                pairing_id: parsed.searchParams.get('pairing_id') ?? '',
                challenge: parsed.searchParams.get('challenge') ?? '',
                expires_at: Number(parsed.searchParams.get('expires_at')),
                tls_fp: parsed.searchParams.get('tls_fp') ?? undefined,
            }).replace('dsh-pair://', 'https://')
        );
        const expected = vector.parsed as Record<string, string | number | undefined>;
        assert.equal(rebuilt.searchParams.get('pairing_id'), expected.pairing_id, vector.name);
        assert.equal(rebuilt.searchParams.get('challenge'), expected.challenge, vector.name);
        assert.equal(Number(rebuilt.searchParams.get('expires_at')), expected.expires_at, vector.name);
        assert.equal(rebuilt.searchParams.get('endpoint') ?? null, expected.endpoint ?? null, vector.name);
        assert.equal(rebuilt.searchParams.get('relay') ?? null, expected.relay ?? null, vector.name);
        assert.equal(rebuilt.searchParams.get('tls_fp') ?? null, expected.tls_fp ?? null, vector.name);
    }
});
