// 自签证书生成器的行为锁定：能被 OpenSSL 解析、指纹口径、SAN 覆盖面。
//
// 这些断言保护的是"信任锚本身正确"：如果 CA 标记、issuer 名或 SAN 写错，手机侧
// 会验不过，而错误信息只会是模糊的 certificate verify failed。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { certificateFingerprint, certificateInfo, createAuthority, createLeaf } from '../src/transport/x509.ts';

test('CA 被解析为 CA，指纹是 DER 的 sha256 base64url', () => {
    const ca = createAuthority({ commonName: 'dsh-remote test CA' });
    const info = certificateInfo(ca.certDer);
    assert.equal(info.ca, true);
    assert.match(info.subject, /dsh-remote test CA/);
    assert.equal(certificateFingerprint(ca.certDer), createHash('sha256').update(ca.certDer).digest('base64url'));
    assert.match(ca.certPem, /^-----BEGIN CERTIFICATE-----/);
    assert.match(ca.keyPem, /^-----BEGIN PRIVATE KEY-----/);
});

test('叶子证书覆盖 DNS 与 IP SAN，issuer 与 CA 主题逐字一致', () => {
    const ca = createAuthority({ commonName: 'dsh-remote test CA' });
    const leaf = createLeaf({ authority: ca, commonName: 'dsh-remote desktop', sans: { dns: ['localhost'], ips: ['127.0.0.1', '192.168.1.20'] } });
    const info = certificateInfo(leaf.certDer);
    assert.equal(info.ca, false);
    assert.equal(info.issuer, certificateInfo(ca.certDer).subject);
    assert.match(info.subjectAltName ?? '', /DNS:localhost/);
    assert.match(info.subjectAltName ?? '', /IP Address:127\.0\.0\.1/);
    assert.match(info.subjectAltName ?? '', /IP Address:192\.168\.1\.20/);
});

test('两张叶子证书的序列号不同（同 SAN 也不能复用）', () => {
    const ca = createAuthority({ commonName: 'dsh-remote test CA' });
    const first = createLeaf({ authority: ca, commonName: 'desktop', sans: { ips: ['127.0.0.1'] } });
    const second = createLeaf({ authority: ca, commonName: 'desktop', sans: { ips: ['127.0.0.1'] } });
    assert.notEqual(certificateFingerprint(first.certDer), certificateFingerprint(second.certDer));
});

test('空 SAN 与非 IPv4 的 SAN 直接拒绝', () => {
    const ca = createAuthority({ commonName: 'dsh-remote test CA' });
    assert.throws(() => createLeaf({ authority: ca, commonName: 'desktop', sans: {} }), /at least one SAN/);
    assert.throws(() => createLeaf({ authority: ca, commonName: 'desktop', sans: { ips: ['example.local'] } }), /IPv4/);
    assert.throws(() => createLeaf({ authority: ca, commonName: 'desktop', sans: { ips: ['300.1.1.1'] } }), /IPv4/);
});
