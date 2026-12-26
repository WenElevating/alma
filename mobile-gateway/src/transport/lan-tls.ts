/**
 * 桌面本地 TLS 信任材料：一张长期 ECDSA CA + 按地址签发的短期叶子证书。
 *
 * 为什么是 CA 而不是"一张自签叶子证书"：手机绑定的是**桌面身份**，IP 变化只应
 * 换地址，不应换身份。若把指纹钉在叶子上，换网就得重新扫码；钉在 CA 上，叶子
 * 随地址重签、手机侧校验链不变。
 *
 * 私钥只落在桌面本地（与 remote.db 同级目录），不上云、不进二维码；二维码里只有
 * CA 公钥的 SHA-256 指纹（`tls_fp`）。手机先取公开的 CA 证书（无凭据），比对指纹
 * 通过后才把它加进信任根，再发送任何 Bearer/challenge。
 *
 * @module dsh-remote/transport/lan-tls
 */

import { X509Certificate } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { certificateFingerprint, createAuthority, createLeaf, type AuthorityMaterial, type CertificateMaterial } from './x509.ts';

/** CA 落盘文件名（与 `remote.db` 同级目录）。 */
export const LAN_CA_FILE = 'lan-ca.json';

/** 手机取 CA 公开证书的路径（免凭据，只返回公钥材料）。 */
export const LAN_CA_PATH = '/dsh-remote/tls/ca';

/** Cached leaves are replaced before expiry while the pinned CA stays stable. */
const LEAF_RENEW_BEFORE_MS = 14 * 24 * 60 * 60 * 1000;

/** 一张 CA 及其签发叶子证书的能力。 */
export interface LanTrust {
    /** CA 证书 DER 的 SHA-256（base64url）；二维码里的 `tls_fp` 就是它。 */
    readonly fingerprint: string;
    /** CA 证书 PEM（交给 `tls.createSecureContext` 的 `ca`）。 */
    readonly caPem: string;
    /** CA 证书 DER（手机经 `/dsh-remote/tls/ca` 取回后按指纹比对）。 */
    readonly caDer: Buffer;
    /**
     * 为当前可达地址签发叶子证书；同一组 SAN 复用缓存（进程内）。
     * @param sans - SAN：DNS 名与 IPv4 字面量。
     * @returns 叶子证书与私钥（PEM）。
     */
    leaf(sans: { dns: readonly string[]; ips: readonly string[] }): CertificateMaterial;
}

/** 落盘的 CA 记录。 */
interface StoredAuthority {
    commonName: string;
    certPem: string;
    keyPem: string;
}

/**
 * PEM → DER（只接受单个 CERTIFICATE 块）。
 * @param pem - PEM 文本。
 * @returns DER 字节。
 */
function pemToDer(pem: string): Buffer {
    const match = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(pem);
    if (match === null) throw new Error('not a PEM certificate');
    return Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
}

/**
 * 读回已落盘的 CA；文件缺失或内容不可用时返回 undefined。
 * 只要证书能被 OpenSSL 解析且是 CA，就接受——密钥正确性由签发时实际签名验证
 * （见 `test/lan-tls.test.ts` 的签发用例），这里不重复校验配对关系。
 * @param file - CA JSON 路径。
 * @returns CA 材料或 undefined。
 */
async function readStoredAuthority(file: string): Promise<AuthorityMaterial | undefined> {
    let text: string;
    try {
        text = await readFile(file, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        return undefined;
    }
    try {
        const stored = JSON.parse(text) as Partial<StoredAuthority>;
        if (typeof stored.commonName !== 'string' || typeof stored.certPem !== 'string' || typeof stored.keyPem !== 'string') return undefined;
        const certDer = pemToDer(stored.certPem);
        const info = new X509Certificate(certDer);
        if (!info.ca) return undefined;
        return { commonName: stored.commonName, certDer, certPem: stored.certPem, keyPem: stored.keyPem };
    } catch {
        return undefined;
    }
}

/**
 * 把一个 CA 包成可签发叶子的信任对象（含进程内 SAN→叶子缓存）。
 * @param authority - CA 材料。
 * @returns 信任材料。
 */
function trustOf(authority: AuthorityMaterial): LanTrust {
    const leaves = new Map<string, CertificateMaterial>();
    return {
        fingerprint: certificateFingerprint(authority.certDer),
        caPem: authority.certPem,
        caDer: authority.certDer,
        leaf(sans) {
            const key = `${[...sans.dns].sort().join(',')}|${[...sans.ips].sort().join(',')}`;
            const cached = leaves.get(key);
            if (cached !== undefined && new X509Certificate(cached.certDer).validToDate.getTime() - Date.now() > LEAF_RENEW_BEFORE_MS) {
                return cached;
            }
            const issued = createLeaf({ authority, commonName: 'dsh-remote desktop', sans });
            leaves.set(key, issued);
            return issued;
        },
    };
}

/**
 * 内存态 CA（`databasePath: ':memory:'` 的测试/临时实例用，不落盘）。
 * @returns 信任材料。
 */
export function ephemeralLanTrust(): LanTrust {
    return trustOf(createAuthority({ commonName: 'dsh-remote desktop CA' }));
}

/**
 * 加载或创建桌面 CA。首次运行生成并原子落盘；文件损坏时重新生成（旧指纹随之失效，
 * 手机需要重新扫码——比静默接受一张未知证书安全）。
 * @param directory - 证书目录（通常是 remote.db 同级）。
 * @returns 可签发叶子证书的信任材料。
 */
export async function loadOrCreateLanTrust(directory: string, signal?: AbortSignal): Promise<LanTrust> {
    signal?.throwIfAborted();
    const file = join(directory, LAN_CA_FILE);
    let authority = await readStoredAuthority(file);
    signal?.throwIfAborted();
    if (authority === undefined) {
        authority = createAuthority({ commonName: 'dsh-remote desktop CA' });
        await mkdir(directory, { recursive: true });
        signal?.throwIfAborted();
        const temporary = `${file}.${process.pid}.tmp`;
        const stored: StoredAuthority = { commonName: authority.commonName, certPem: authority.certPem, keyPem: authority.keyPem };
        // 私钥与证书同文件：POSIX 上收紧到 0600；Windows 的 ACL 不随 mode 变，
        // 依赖用户目录本身的默认 ACL（安装说明里注明）。
        await writeFile(temporary, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
        signal?.throwIfAborted();
        await rename(temporary, file);
    }
    signal?.throwIfAborted();
    return trustOf(authority);
}
