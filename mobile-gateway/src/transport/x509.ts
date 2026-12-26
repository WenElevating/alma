/**
 * 最小 X.509 生成器：桌面本地 CA + 短期叶子证书。
 *
 * 为什么不引第三方库：插件是安全边界的一部分，`node:crypto` 已经能做
 * ECDSA P-256 密钥与签名，只差 DER 编码这一层；自己写 150 行可审阅的编码，
 * 比打包一个 1 MB 的证书库更容易复核。产物由 Node 自带的 OpenSSL 解析器
 * （`X509Certificate`）和真实 TLS 握手双重验证，见 `test/lan-tls.test.ts`。
 *
 * 仅实现本产品需要的子集：prime256v1 密钥、ecdsa-with-SHA256 签名、
 * basicConstraints / keyUsage / extKeyUsage / subjectAltName。
 *
 * @module dsh-remote/transport/x509
 */

import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto';

/** 一张证书 + 对应私钥（PEM）。 */
export interface CertificateMaterial {
    /** DER 编码的证书，可直接交给 `tls.createSecureContext` 或 `X509Certificate`。 */
    certDer: Buffer;
    /** PEM 编码的证书（落盘用）。 */
    certPem: string;
    /** PEM 编码的私钥（落盘用；调用方负责权限）。 */
    keyPem: string;
}

/** 本地 CA：证书、私钥与生成它时用的 CN（重建 issuer 名需要）。 */
export interface AuthorityMaterial extends CertificateMaterial {
    /** CA 主题 CN；叶子证书的 issuer 名由它逐字节重建。 */
    commonName: string;
}

/** 叶子证书的签发参数。 */
export interface LeafOptions {
    /** 签发它的本地 CA。 */
    authority: AuthorityMaterial;
    /** 叶子证书主题里的 CN。 */
    commonName: string;
    /** SAN：DNS 名与 IP 字面量（手机按实际地址校验，缺一个就会被拒绝）。 */
    sans: { dns?: readonly string[]; ips?: readonly string[] };
    /** 有效期天数。 */
    days?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------- DER 基础

/**
 * DER 长度字段（短格式 < 128，否则长格式）。
 * @param size - 内容字节数。
 * @returns 长度字段。
 */
function derLength(size: number): Buffer {
    if (size < 0x80) return Buffer.from([size]);
    const bytes: number[] = [];
    for (let value = size; value > 0; value = Math.floor(value / 256)) bytes.unshift(value & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/**
 * 生成一个 TLV。
 * @param tag - 单字节 tag。
 * @param content - 内容字节。
 * @returns 完整 TLV。
 */
function tlv(tag: number, content: Buffer): Buffer {
    return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

/** SEQUENCE。 */
const seq = (...items: Buffer[]): Buffer => tlv(0x30, Buffer.concat(items));
/** SET OF。 */
const setOf = (...items: Buffer[]): Buffer => tlv(0x31, Buffer.concat(items));
/** 显式上下文标签（`[n] EXPLICIT`）。 */
const explicit = (index: number, content: Buffer): Buffer => tlv(0xa0 + index, content);
/** OCTET STRING。 */
const octets = (bytes: Buffer): Buffer => tlv(0x04, bytes);
/** UTF8String。 */
const utf8String = (value: string): Buffer => tlv(0x0c, Buffer.from(value, 'utf8'));
/** BOOLEAN。 */
const boolean = (value: boolean): Buffer => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));

/**
 * BIT STRING。`unused` 是末尾未使用位数（密钥用法与签名都要）。
 * @param bytes - 内容。
 * @param unused - 未使用位数。
 * @returns BIT STRING TLV。
 */
const bitString = (bytes: Buffer, unused = 0): Buffer => tlv(0x03, Buffer.concat([Buffer.from([unused]), bytes]));

/**
 * 正整数 INTEGER（去掉多余前导零，必要时补零避免被当成负数）。
 * @param bytes - 大端无符号整数。
 * @returns INTEGER TLV。
 */
function integer(bytes: Buffer): Buffer {
    let value = bytes;
    while (value.length > 1 && value[0] === 0 && (value[1] & 0x80) === 0) value = value.subarray(1);
    if ((value[0] & 0x80) !== 0) value = Buffer.concat([Buffer.from([0]), value]);
    return tlv(0x02, value);
}

/**
 * 小整数 INTEGER。
 * @param value - 非负整数。
 * @returns INTEGER TLV。
 */
const smallInteger = (value: number): Buffer => integer(Buffer.from([value]));

/**
 * 点分 OID。
 * @param dotted - 例如 `1.2.840.10045.4.3.2`。
 * @returns OID TLV。
 */
function objectId(dotted: string): Buffer {
    const arcs = dotted.split('.').map(Number);
    const bytes: number[] = [arcs[0] * 40 + arcs[1]];
    for (const arc of arcs.slice(2)) {
        const chunk: number[] = [];
        let value = arc;
        do {
            chunk.unshift(value & 0x7f);
            value = Math.floor(value / 128);
        } while (value > 0);
        for (let index = 0; index < chunk.length - 1; index++) chunk[index] |= 0x80;
        bytes.push(...chunk);
    }
    return tlv(0x06, Buffer.from(bytes));
}

/**
 * UTCTime（只用于 1950–2049 区间，本产品证书都在此范围）。
 * @param date - 时间。
 * @returns UTCTime TLV。
 */
function utcTime(date: Date): Buffer {
    const pad = (value: number): string => String(value).padStart(2, '0');
    const text =
        pad(date.getUTCFullYear() % 100) +
        pad(date.getUTCMonth() + 1) +
        pad(date.getUTCDate()) +
        pad(date.getUTCHours()) +
        pad(date.getUTCMinutes()) +
        pad(date.getUTCSeconds()) +
        'Z';
    return tlv(0x17, Buffer.from(text, 'ascii'));
}

/**
 * X.500 Name（只带 CN 与固定 O，够 TLS 用）。
 * @param commonName - CN 值。
 * @returns Name TLV。
 */
function x500Name(commonName: string): Buffer {
    return seq(setOf(seq(objectId('2.5.4.3'), utf8String(commonName))), setOf(seq(objectId('2.5.4.10'), utf8String('dsh-remote'))));
}

/** ecdsa-with-SHA256 的 AlgorithmIdentifier（参数必须省略）。 */
const ECDSA_SHA256 = seq(objectId('1.2.840.10045.4.3.2'));

/**
 * 包一层扩展。
 * @param id - 扩展 OID。
 * @param value - extnValue 的内层 DER。
 * @param critical - 是否标 critical。
 * @returns Extension TLV。
 */
function extension(id: string, value: Buffer, critical = false): Buffer {
    return seq(objectId(id), ...(critical ? [boolean(true)] : []), octets(value));
}

/**
 * 生成证书：先签 tbsCertificate，再拼外层。
 * @param options - 证书字段。
 * @returns DER 证书。
 */
function buildCertificate(options: {
    serial: Buffer;
    issuer: Buffer;
    subject: Buffer;
    notBefore: Date;
    notAfter: Date;
    spki: Buffer;
    extensions: Buffer[];
    signingKey: KeyObject | string;
}): Buffer {
    const tbs = seq(
        explicit(0, smallInteger(2)),
        integer(options.serial),
        ECDSA_SHA256,
        options.issuer,
        seq(utcTime(options.notBefore), utcTime(options.notAfter)),
        options.subject,
        options.spki,
        explicit(3, seq(...options.extensions))
    );
    const signature = sign('sha256', tbs, options.signingKey);
    return seq(tbs, ECDSA_SHA256, bitString(signature));
}

/** 生成一对 prime256v1 密钥。 */
function keyPair(): { publicKey: KeyObject; privateKey: KeyObject } {
    return generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
}

/**
 * 随机序列号：16 字节、首位清零（保证正整数），非零。
 * @returns 序列号字节。
 */
function serialNumber(): Buffer {
    for (;;) {
        const bytes = randomBytes(16);
        bytes[0] &= 0x7f;
        if (bytes.some(byte => byte !== 0)) return bytes;
    }
}

/**
 * 导出 PEM。
 * @param der - DER 证书。
 * @returns PEM 文本（LF 换行，尾部换行）。
 */
function toPem(der: Buffer): string {
    const base64 = der.toString('base64');
    const lines = base64.match(/.{1,64}/g) ?? [];
    return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/**
 * 生成桌面本地 CA（自签名，仅用于签发本机叶子证书）。
 * @param options.commonName - CA 主题 CN。
 * @param options.days - 有效期天数（默认 3650）。
 * @returns 证书 + 私钥 + 生成时的 CN。
 */
export function createAuthority({ commonName, days = 3650 }: { commonName: string; days?: number }): AuthorityMaterial {
    const { publicKey, privateKey } = keyPair();
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const name = x500Name(commonName);
    const now = new Date();
    const der = buildCertificate({
        serial: serialNumber(),
        issuer: name,
        subject: name,
        notBefore: new Date(now.getTime() - 60 * 60 * 1000),
        notAfter: new Date(now.getTime() + days * DAY_MS),
        spki,
        extensions: [
            extension('2.5.29.19', seq(boolean(true)), true),
            // keyCertSign(5) + cRLSign(6)：最后一个使用到的位是 6，故未使用 1 位。
            extension('2.5.29.15', bitString(Buffer.from([0x06]), 1), true),
        ],
        signingKey: privateKey,
    });
    return { certDer: der, certPem: toPem(der), keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), commonName };
}

/**
 * 用本地 CA 签发一张叶子证书（SAN 覆盖当前可达地址）。
 * @param options - 签发参数。
 * @returns 叶子证书 + 私钥。
 */
export function createLeaf(options: LeafOptions): CertificateMaterial {
    const { publicKey, privateKey } = keyPair();
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    // issuer 名必须与 CA 主题逐字节一致，否则 OpenSSL 认为链不成立；
    // 用生成 CA 时的 CN 重建同一份 Name，而不是去解析 `X509Certificate.subject`。
    const issuer = x500Name(options.authority.commonName);
    const generalNames: Buffer[] = [];
    for (const dns of options.sans.dns ?? []) generalNames.push(tlv(0x82, Buffer.from(dns, 'ascii')));
    for (const ip of options.sans.ips ?? []) generalNames.push(tlv(0x87, ipv4Bytes(ip)));
    if (generalNames.length === 0) throw new Error('leaf certificate needs at least one SAN');
    const now = new Date();
    const der = buildCertificate({
        serial: serialNumber(),
        issuer,
        subject: x500Name(options.commonName),
        notBefore: new Date(now.getTime() - 60 * 60 * 1000),
        notAfter: new Date(now.getTime() + (options.days ?? 90) * DAY_MS),
        spki,
        extensions: [
            extension('2.5.29.19', seq(), true),
            // digitalSignature(0) + keyEncipherment(2)：最后一个使用到的位是 2，未使用 5 位。
            extension('2.5.29.15', bitString(Buffer.from([0xa0]), 5), true),
            extension('2.5.29.37', seq(objectId('1.3.6.1.5.5.7.3.1'))),
            extension('2.5.29.17', seq(...generalNames)),
        ],
        signingKey: options.authority.keyPem,
    });
    return { certDer: der, certPem: toPem(der), keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}

/**
 * 把 IPv4 字面量转成 4 字节；其它形式直接拒绝（避免把主机名写进 SAN 的 IP 项）。
 * @param address - 点分 IPv4。
 * @returns 4 字节。
 */
function ipv4Bytes(address: string): Buffer {
    const parts = address.split('.');
    if (parts.length !== 4) throw new Error(`SAN ip must be IPv4: ${address}`);
    return Buffer.from(
        parts.map(part => {
            const value = Number(part);
            if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error(`SAN ip must be IPv4: ${address}`);
            return value;
        })
    );
}

/**
 * 证书指纹：DER 的 SHA-256，base64url（无填充）。
 * 手机侧 `tls_fp` 就是它与 QR 的比对值。
 * @param der - DER 证书。
 * @returns base64url 指纹。
 */
export function certificateFingerprint(der: Buffer): string {
    return createHash('sha256').update(der).digest('base64url');
}

/**
 * 用 Node 自带解析器读回证书事实（测试与诊断用）。
 * @param der - DER 证书。
 * @returns 主题、签发者、SAN、有效期与 CA 标记。
 */
export function certificateInfo(der: Buffer): {
    subject: string;
    issuer: string;
    subjectAltName: string | undefined;
    validFrom: string;
    validTo: string;
    ca: boolean;
} {
    const cert = new X509Certificate(der);
    return {
        subject: cert.subject,
        issuer: cert.issuer,
        subjectAltName: cert.subjectAltName,
        validFrom: cert.validFrom,
        validTo: cert.validTo,
        ca: cert.ca,
    };
}
