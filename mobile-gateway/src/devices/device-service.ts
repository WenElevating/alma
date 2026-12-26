import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
    fail,
    text,
    id,
    scopes as validScopes,
    normalizeManualCode,
    isManualCode,
    MANUAL_CODE_LENGTH,
    MANUAL_CODE_ALPHABET,
    type Scope,
    type Device,
    type WorkspaceScope,
    type AuthenticatedDeviceContext,
    type PairingDescriptor,
    type PairRequestInput,
} from '../../protocol/src/index.ts';
import type { CredentialRecord, DeviceRepository, PairingRecord } from './ports.ts';

const hash = (secret: string): string => createHash('sha256').update(secret).digest('hex');
const secret = (): string => randomBytes(32).toString('base64url');
/// 人工码：15 字符 Crockford Base32。256 可被 32 整除，逐字节取模无偏。
const manualSecret = (): string => [...randomBytes(MANUAL_CODE_LENGTH)].map(b => MANUAL_CODE_ALPHABET[b % 32]).join('');
/// 6 位视觉确认码：拒绝采样避免分布偏斜。
const confirmSecret = (): string => {
    for (;;) {
        const value = randomBytes(4).readUInt32BE(0);
        if (value < 4294000000) return String(value % 1000000).padStart(6, '0');
    }
};
/// URL 的 hostname 对 IPv6 保留方括号（`[::1]`），判定前先剥掉。
function bareHostname(hostname: string): string {
    return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}
/// 回环 IP **字面量**：127/8 与 `::1`（IPv6 只放行回环，私网 IPv6 不在 v1 白名单内）。
function isLoopbackLiteral(host: string): boolean {
    const family = isIP(host);
    if (family === 4) return Number(host.split('.')[0]) === 127;
    if (family === 6) return host === '::1' || host === '0:0:0:0:0:0:0:1';
    return false;
}
/// RFC1918 私网 IPv4 **字面量**（10/8、172.16/12、192.168/16）。
function isPrivateIpv4Literal(host: string): boolean {
    if (isIP(host) !== 4) return false;
    const [a, b] = host.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
/// endpoint 校验：v1 契约——http 仅允许 loopback/RFC1918 私网 IP 字面量、
/// `localhost` 与 `.local` 主机名，其余必须 https。
/// 区间判断只作用于 `net.isIP` 通过的值：主机名一律不按前缀匹配
/// （`192.168.attacker.example`、`10.0.0.1.evil` 都只是 DNS 名字，必须拒绝）。
function validateEndpoint(endpoint: string): string {
    const value = text(endpoint, 500);
    let parsed: URL;
    try {
        parsed = new URL(value);
    } catch {
        return fail('INVALID_REQUEST');
    }
    if (parsed.protocol === 'https:') return value;
    if (parsed.protocol !== 'http:') return fail('INVALID_REQUEST');
    const host = bareHostname(parsed.hostname.toLowerCase());
    const namedLocal = host === 'localhost' || host.endsWith('.local');
    if (!namedLocal && !isLoopbackLiteral(host) && !isPrivateIpv4Literal(host)) return fail('INVALID_REQUEST');
    return value;
}
/// 单窗口人工码连续失败上限；达到后锁定到窗口过期。
const MANUAL_MAX_ATTEMPTS = 5;
/// 刷新轮换宽限：客户端把新 secret 落盘失败后会重试旧 secret，短窗口内应予取回
/// 同一份继任凭据而不是把设备当作被盗凭据吊销。毫秒。
const REFRESH_GRACE_MS = 60_000;
/// 最近活跃时间的写库节流：鉴权是热路径，60s 内的重复鉴权不再写库。
const LAST_SEEN_THROTTLE_MS = 60_000;
/// 过期凭据/配对窗口的清理节流：只挂在不常发生的凭据轮换上，避免热路径写库。
const PRUNE_INTERVAL_MS = 10 * 60_000;

interface IssuedCredentials {
    device_id: string;
    access_token: string;
    refresh_token: string;
    access_expires_at: number;
}
/// 宽限期内可重放的继任凭据明文。数据库只存摘要与宽限元数据，
/// 明文仅驻留内存：进程重启后缓存丢失，重放按 replay 处理（保守但安全）。
interface RenewalGrant {
    credentials: IssuedCredentials;
    successor_hash: string;
    grace_until: number;
}

export interface DeviceOptions {
    clock?: () => number;
    pairingTtlMs?: number;
    accessTtlMs?: number;
    refreshTtlMs?: number;
    onRevoke?: (deviceId: string) => void;
    /// 允许同时存在的未撤销设备上限；默认 8。撤销过的历史行不占配额。
    maxDevices?: number;
    /**
     * 是否启用「工作区授权实时生效」：开启时 `workspace_scope=all` 的设备读取时按
     * 宿主当前注册表现算（含授权之后新建的工作区）；关闭则一律按固化快照解释，
     * 行为与改造前一致，用于紧急回滚。
     */
    liveWorkspaceGrants?: boolean;
    /**
     * 手机入口的可信版本（桌面 TLS 入口就绪时提供）。
     * 提供时二维码改用它给的 https 地址，并带上 CA 指纹 `tls_fp`——手机必须先验证
     * 该指纹，才允许发送 pairing secret / Bearer。未提供时保持明文 v1 行为。
     *
     * `relay` 是公网候选地址，与 `endpoint` **并列**写进二维码：手机拿到两条后
     * 自己探测、自己选路（局域网优先）。它不是"首选入口"。
     */
    secureEntry?: () => { endpoint: string; relay?: string; fingerprint: string } | undefined;
}
export class DeviceService {
    readonly repository: DeviceRepository;
    private readonly now: () => number;
    private readonly options: Required<Omit<DeviceOptions, 'clock' | 'onRevoke' | 'secureEntry'>>;
    private readonly onRevoke?: (deviceId: string) => void;
    private readonly secureEntry?: () => { endpoint: string; relay?: string; fingerprint: string } | undefined;
    private readonly contexts = new Map<string, { ctx: AuthenticatedDeviceContext; controller: AbortController; timer: ReturnType<typeof setTimeout> }>();
    /// key = 已消费 refresh token 的摘要；value = 它在宽限期内可换回的继任凭据。
    private readonly renewals = new Map<string, RenewalGrant>();
    private disposed = false;
    /// 上次清理过期凭据/配对窗口的时间（节流用，0 表示本次进程还没清过）。
    private lastPruneAt = 0;
    constructor(repository: DeviceRepository, options: DeviceOptions = {}) {
        this.repository = repository;
        this.now = options.clock ?? Date.now;
        this.options = {
            pairingTtlMs: options.pairingTtlMs ?? 120000,
            accessTtlMs: options.accessTtlMs ?? 900000,
            refreshTtlMs: options.refreshTtlMs ?? 30 * 86400000,
            maxDevices: options.maxDevices ?? 8,
            liveWorkspaceGrants: options.liveWorkspaceGrants ?? true,
        };
        this.onRevoke = options.onRevoke;
        this.secureEntry = options.secureEntry;
    }
    /**
     * 归一化工作区范围，供所有对外读取路径使用。
     *
     * 缺字段的旧记录按 `selected`（历史快照语义）解释；滚动开关关闭时一律
     * 按 `selected`，与改造前行为一致。
     * @param device - 仓储里读到的设备记录。
     * @returns 带确定 `workspace_scope` 的设备；无需改动时返回同一对象。
     */
    private normalized(device: Device): Device {
        const scope: WorkspaceScope = this.options.liveWorkspaceGrants && device.workspace_scope === 'all' ? 'all' : 'selected';
        return device.workspace_scope === scope ? device : { ...device, workspace_scope: scope };
    }
    /**
     * 一次性迁移：给缺 `workspace_scope` 的旧设备补上范围语义。
     *
     * 面板与配对两条授权路径从来只做「当时全部工作区」的快照，没有逐工作区勾选，
     * 因此命中权限预设且列表非空的设备按 `all` 迁移；其余保持 `selected`。
     * 幂等：已有字段的行不动，重启再跑是空操作。
     * @param isPresetScopes - 判断一组 scopes 是否精确命中某个权限预设。
     * @returns 实际写入的设备数。
     */
    backfillWorkspaceScope(isPresetScopes: (scopes: readonly string[]) => boolean): number {
        let changed = 0;
        this.repository.transaction(() => {
            for (const device of this.repository.listDevices()) {
                if (device.workspace_scope !== undefined) continue;
                const scope: WorkspaceScope = isPresetScopes(device.scopes) && device.workspace_ids.length > 0 ? 'all' : 'selected';
                this.repository.saveDevice({ ...device, workspace_scope: scope });
                this.repository.audit('device.grants.migrated', device.device_id);
                changed++;
            }
        });
        return changed;
    }
    openPairing(input: { endpoint?: string } = {}): PairingDescriptor {
        // 可信入口优先：桌面一旦提供 TLS 入口，二维码就只报 https + 指纹，
        // 调用方传入的明文地址不再出现（避免手机走回明文）。
        //
        // 公网地址是**第二个候选**，不是替代品：手机自己探测两条路再决定走哪条，
        // 面板/宿主不替它选（否则中继一挂，连在家里的手机也连不上）。
        const secure = this.secureEntry?.();
        const endpoint =
            secure === undefined ? (input.endpoint === undefined ? undefined : validateEndpoint(input.endpoint)) : validateEndpoint(secure.endpoint);
        const relay = secure === undefined || secure.relay === undefined || secure.relay === '' ? undefined : validateEndpoint(secure.relay);
        const challenge = secret();
        const manual_code = manualSecret();
        const confirm_code = confirmSecret();
        const expires_at = this.now() + this.options.pairingTtlMs;
        const pairing_id = randomUUID();
        this.repository.transaction(() => {
            // 刷新（再次 openPairing）在同一事务里先失效旧的未使用窗口：手机用旧 challenge 发起的
            // 请求随即失败。只失效 status='open'；pending（手机已提交、等 owner 批准）不动，
            // 否则用户点一下刷新就把正在等待的手机静默丢掉（审查 R19，契约 §2.1）。
            this.repository.invalidateOpenPairings();
            this.repository.savePairing({
                id: pairing_id,
                challenge_hash: hash(challenge),
                expires_at,
                claim_hash: null,
                name: null,
                fingerprint: null,
                scopes: [],
                workspaces: [],
                status: 'open',
                manual_code_hash: hash(manual_code),
                manual_attempts: 0,
                manual_locked_until: 0,
                confirm_code,
                format_version: 1,
                device_key: null,
                platform: null,
                workspace_scope: null,
            });
            this.repository.audit('pairing.opened', null);
        });
        return {
            pairing_id,
            expires_at,
            manual_code,
            confirm_code,
            challenge,
            // 面板按这个值画倒计时进度条；TTL 可配，所以必须随窗口下发而不是让界面猜。
            ttl_ms: this.options.pairingTtlMs,
            qr: {
                version: 1,
                ...(endpoint === undefined ? {} : { endpoint }),
                ...(relay === undefined ? {} : { relay }),
                ...(secure === undefined ? {} : { tls_fp: secure.fingerprint }),
                pairing_id,
                challenge,
                expires_at,
            },
        };
    }
    requestPairing(input: PairRequestInput): { request_id: string; claim_secret: string; confirm_code: string } {
        const name = text(input.name, 100);
        const fingerprint = text(input.fingerprint, 200);
        const normalizedManual = input.manual_code === undefined ? null : normalizeManualCode(input.manual_code);
        if (normalizedManual !== null && !isManualCode(normalizedManual)) return fail('PAIRING_INVALID');
        const wantsManual = input.manual_code !== undefined;
        // 人工码失败计数必须独立于主事务提交：PAIRING_INVALID 经由抛错回滚主事务，
        // 计数若在同一事务内会随之丢失，因此定位行在事务外登记失败。
        let manualFailureRow: PairingRecord | null = null;
        const result = this.repository.transaction(() => {
            let row: PairingRecord | null = null;
            if (input.pairing_id !== undefined) {
                row = this.repository.getPairing(id(input.pairing_id));
                if (row) {
                    // 多字段同窗口校验：随 pairing_id 一并提供的其他载体必须指向同一窗口。
                    const challengeMatches = input.challenge === undefined || row.challenge_hash === hash(input.challenge);
                    const manualMatches = input.manual_code === undefined || row.manual_code_hash === hash(normalizedManual!);
                    if (!challengeMatches || !manualMatches) {
                        if (wantsManual) manualFailureRow = row;
                        return null;
                    }
                }
            } else if (input.challenge !== undefined) {
                row = this.repository.findChallenge(hash(input.challenge));
                // challenge + manual 双载体且窗口已定位：人工码必须匹配同一窗口。
                if (row && input.manual_code !== undefined && row.manual_code_hash !== hash(normalizedManual!)) {
                    manualFailureRow = row;
                    return null;
                }
            } else if (normalizedManual !== null) {
                row = this.repository.findManualCode(hash(normalizedManual));
            } else {
                return fail('INVALID_REQUEST');
            }
            if (!row || row.status !== 'open' || row.expires_at <= this.now()) return null;
            if (wantsManual && row.manual_locked_until > this.now()) return null;
            const claim_secret = secret();
            // 本次请求带来的稳定身份随窗口一起落库：claim 时据此复用设备记录。
            this.repository.savePairing({
                ...row,
                status: 'pending',
                name,
                fingerprint,
                claim_hash: hash(claim_secret),
                device_key: input.device_key ?? null,
                platform: input.platform ?? null,
            });
            this.repository.audit('pairing.requested', null);
            return { request_id: row.id, claim_secret, confirm_code: row.confirm_code ?? '' };
        });
        if (manualFailureRow !== null) this.registerManualFailure(manualFailureRow);
        if (result === null) return fail('PAIRING_INVALID');
        return result;
    }
    /// 记一次同窗口人工码失败；达到上限即锁定到窗口过期。
    private registerManualFailure(row: PairingRecord): PairingRecord {
        const attempts = row.manual_attempts + 1;
        const updated: PairingRecord = {
            ...row,
            manual_attempts: attempts,
            manual_locked_until: attempts >= MANUAL_MAX_ATTEMPTS ? row.expires_at : row.manual_locked_until,
        };
        this.repository.savePairing(updated);
        if (attempts >= MANUAL_MAX_ATTEMPTS) this.repository.audit('pairing.manual_locked', null);
        return updated;
    }
    /**
     * 批准一次配对请求。
     *
     * @param requestId - 待批准窗口。
     * @param scopes - 权限作用域（来自面板预设）。
     * @param workspaceIds - 授权的当前工作区快照（`all` 下仅作展示/降级回退）。
     * @param workspaceScope - `all`（含以后新建的工作区）或 `selected`（默认，冻结快照）。
     */
    approvePairing(requestId: string, scopes: Scope[], workspaceIds: string[], workspaceScope: WorkspaceScope = 'selected'): void {
        this.validateGrants(scopes, workspaceIds);
        this.repository.transaction(() => {
            const row = this.repository.getPairing(requestId);
            if (!row || row.status !== 'pending' || row.expires_at <= this.now()) return fail('PAIRING_INVALID');
            this.repository.savePairing({
                ...row,
                status: 'approved',
                scopes: [...new Set(scopes)],
                workspaces: [...new Set(workspaceIds)],
                workspace_scope: workspaceScope,
            });
            this.repository.audit('pairing.approved', null);
        });
    }
    /// 拒绝一个待批准的配对请求：窗口保留到过期，但此请求不再可批准或领取。
    rejectPairing(requestId: string): void {
        this.repository.transaction(() => {
            const row = this.repository.getPairing(requestId);
            if (!row || row.status !== 'pending' || row.expires_at <= this.now()) return fail('PAIRING_INVALID');
            this.repository.savePairing({ ...row, status: 'rejected' });
            this.repository.audit('pairing.rejected', null);
        });
    }
    pending(): { request_id: string; name: string; fingerprint: string; expires_at: number }[] {
        return this.repository
            .pending()
            .filter(r => r.expires_at > this.now())
            .map(r => ({ request_id: r.id, name: r.name!, fingerprint: r.fingerprint!, expires_at: r.expires_at }));
    }
    claimPairing(requestId: string, claimSecret: string) {
        return this.repository.transaction(() => {
            const row = this.repository.getPairing(id(requestId));
            if (!row || row.claim_hash !== hash(text(claimSecret)) || row.expires_at <= this.now() || row.status === 'claimed') return fail('PAIRING_INVALID');
            if (row.status === 'rejected') return fail('PAIRING_INVALID');
            if (row.status !== 'approved') return fail('PAIRING_PENDING');
            const now = this.now();
            const key = row.device_key;
            const existing = key === null ? null : this.repository.findDeviceByKey(key);
            // 只有「新设备」受上限约束：同一安装重配对不能被自己的历史行挤出配额。
            if (existing === null && this.repository.countActiveDevices() >= this.options.maxDevices) return fail('DEVICE_LIMIT');
            // 老窗口（升级前批准、没有 scope 字段）按面板语义兜底为 `all`。
            const workspaceScope: WorkspaceScope = row.workspace_scope ?? existing?.workspace_scope ?? 'all';
            let device: Device;
            if (existing === null) {
                device = {
                    device_id: randomUUID(),
                    name: row.name!,
                    scopes: row.scopes,
                    workspace_ids: row.workspaces,
                    workspace_scope: workspaceScope,
                    created_at: now,
                    revoked_at: null,
                    revision: 1,
                    last_seen_at: now,
                    ...(key === null ? {} : { device_key: key }),
                    ...(row.platform === null ? {} : { platform: row.platform }),
                };
            } else {
                // 同一安装重新配对：复用记录（保住 created_at），清撤销标记、轮换 revision，
                // 并清掉旧凭据——旧 access/refresh 立刻失效，不会与新配对并存。
                this.repository.deleteCredentialsFor(existing.device_id);
                this.abortDevice(existing.device_id);
                device = {
                    ...existing,
                    name: row.name!,
                    scopes: row.scopes,
                    workspace_ids: row.workspaces,
                    workspace_scope: workspaceScope,
                    revoked_at: null,
                    revision: existing.revision + 1,
                    last_seen_at: now,
                    ...(key === null ? {} : { device_key: key }),
                    ...(row.platform === null ? {} : { platform: row.platform }),
                };
            }
            this.repository.saveDevice(device);
            this.repository.savePairing({ ...row, status: 'claimed' });
            this.repository.audit(existing === null ? 'device.paired' : 'device.repaired', device.device_id);
            return this.issue(device);
        });
    }
    private issue(device: Device, rotation?: { rotated_from_hash: string; grace_until: number }) {
        const access_token = secret();
        const refresh_token = secret();
        const access_expires_at = this.now() + this.options.accessTtlMs;
        const issued: [string, 'access' | 'refresh', number][] = [
            [access_token, 'access', access_expires_at],
            [refresh_token, 'refresh', this.now() + this.options.refreshTtlMs],
        ];
        for (const [token, kind, expires_at] of issued) {
            // 只有 refresh 继任凭据携带轮换来源；access 凭据不参与重放取回。
            const rotationMeta = kind === 'refresh' && rotation !== undefined ? rotation : null;
            this.repository.saveCredential({
                hash: hash(token),
                kind,
                expires_at,
                device_id: device.device_id,
                revision: device.revision,
                consumed_at: null,
                rotated_from_hash: rotationMeta?.rotated_from_hash ?? null,
                grace_until: rotationMeta?.grace_until ?? 0,
            });
        }
        return { device_id: device.device_id, access_token, refresh_token, access_expires_at };
    }
    refresh(refreshToken: string) {
        const digest = hash(text(refreshToken));
        const row = this.repository.getCredential(digest);
        if (!row || row.kind !== 'refresh') return fail('UNAUTHORIZED');
        const now = this.now();
        // 轮换是低频写路径（access 有效期 15 分钟）：顺手做一次过期清理，
        // 长期运行的宿主不必等重启才回收已失效的凭据行。
        this.pruneIfDue(now);
        if (row.consumed_at !== null) return this.replayConsumed(row, now);
        const device = this.repository.getDevice(row.device_id);
        if (!device || device.revoked_at !== null || row.expires_at <= now) return fail('UNAUTHORIZED');
        const grace_until = now + REFRESH_GRACE_MS;
        const rotated = this.repository.transaction(() => {
            this.repository.saveCredential({ ...row, consumed_at: now });
            this.repository.audit('credential.rotated', device.device_id);
            return this.issue(device, { rotated_from_hash: row.hash, grace_until });
        });
        this.pruneRenewals(now);
        this.renewals.set(row.hash, { credentials: rotated, successor_hash: hash(rotated.refresh_token), grace_until });
        return rotated;
    }
    /// 已消费 refresh token 的重放：只有「直接前任 + 继任凭据未被再次轮换 + 在宽限窗口内」
    /// 三个条件同时成立才取回同一份继任凭据；其余一律按 replay 吊销设备。
    private replayConsumed(row: CredentialRecord, now: number): IssuedCredentials {
        const successor = this.repository.findCredentialByRotatedFrom(row.hash);
        const grant = this.renewals.get(row.hash);
        const device = this.repository.getDevice(row.device_id);
        if (
            successor !== null &&
            grant !== undefined &&
            device !== null &&
            device.revoked_at === null &&
            successor.device_id === row.device_id &&
            successor.kind === 'refresh' &&
            successor.consumed_at === null &&
            successor.grace_until > now &&
            grant.grace_until > now &&
            grant.successor_hash === successor.hash
        ) {
            this.repository.audit('credential.grace', row.device_id);
            return grant.credentials;
        }
        this.revoke(row.device_id);
        return fail('CREDENTIAL_REPLAY');
    }
    /// 清掉早已过期的重放缓存，避免服务长期运行时无界增长。
    private pruneRenewals(now: number): void {
        for (const [key, grant] of this.renewals) if (grant.grace_until <= now) this.renewals.delete(key);
    }
    /**
     * 清理过期凭据与过期配对窗口（启动时调用一次，运行期由凭据轮换顺带触发）。
     *
     * 保留期与"宽限期内的继任凭据不删"的规则在仓储层实现；这里只负责节流与
     * 失败不外溢——清理失败绝不能影响配对/刷新本身。
     * @param now - 当前时间（epoch ms）。
     * @returns 删除的行数；未到节流间隔时返回 null。
     */
    prune(now = this.now()): { credentials: number; pairings: number } | null {
        this.lastPruneAt = now;
        try {
            return this.repository.pruneExpired(now);
        } catch (error) {
            console.warn(`dsh-remote: 清理过期凭据失败: ${String(error)}`);
            return null;
        }
    }
    /** 节流后的清理：热路径上最多每 [PRUNE_INTERVAL_MS] 一次。 */
    private pruneIfDue(now: number): void {
        if (now - this.lastPruneAt < PRUNE_INTERVAL_MS) return;
        this.prune(now);
    }
    /// 记录最近活跃时间。鉴权是热路径：60s 内重复不写库；写失败也不能挡住鉴权。
    private touch(device: Device): void {
        const now = this.now();
        if (now - (device.last_seen_at ?? 0) < LAST_SEEN_THROTTLE_MS) return;
        try {
            this.repository.saveDevice({ ...device, last_seen_at: now });
        } catch {
            /* 统计信息，忽略写入失败 */
        }
    }
    authenticate(token: string): AuthenticatedDeviceContext | undefined {
        if (this.disposed) return undefined;
        const digest = hash(token);
        const row = this.repository.getCredential(digest);
        const device = row ? this.repository.getDevice(row.device_id) : null;
        if (!row || row.kind !== 'access' || row.expires_at <= this.now() || !device || device.revoked_at !== null || row.revision !== device.revision) {
            const prior = this.contexts.get(digest);
            if (prior) {
                clearTimeout(prior.timer);
                prior.controller.abort();
                this.contexts.delete(digest);
            }
            return undefined;
        }
        // 活跃时间先记（热路径上有 60s 节流），命中缓存的重复鉴权也要刷新。
        this.touch(device);
        const existing = this.contexts.get(digest);
        if (existing) return existing.ctx;
        const controller = new AbortController();
        const ctx = { device_id: row.device_id, revision: device.revision, signal: controller.signal };
        const timer = setTimeout(() => {
            controller.abort();
            this.contexts.delete(digest);
        }, row.expires_at - this.now());
        timer.unref();
        this.contexts.set(digest, { ctx, controller, timer });
        return ctx;
    }
    current(ctx: AuthenticatedDeviceContext): Device {
        if (ctx.signal.aborted || this.disposed) return fail('UNAUTHORIZED');
        const device = this.repository.getDevice(ctx.device_id);
        if (!device || device.revoked_at !== null || device.revision !== ctx.revision) return fail('UNAUTHORIZED');
        return this.normalized(device);
    }
    /** 全量设备（含已撤销）：审计与回归用，语义不许改——撤销后仍在里面。 */
    list(): Device[] {
        return this.repository.listDevices().map(device => this.normalized(device));
    }
    /**
     * 在用设备：面板「已配对设备」只该看这个。
     *
     * `list()` 保留已撤销行是为了审计（device.test.ts 明确断言撤销后仍能查到），
     * 但把它们当"已配对"显示出去，用户看到的是一次撤销毫无反应。
     */
    active(): Device[] {
        return this.list().filter(device => device.revoked_at === null);
    }
    /**
     * 改写一台设备的授权（作用域 + 工作区快照 + 范围语义）。
     *
     * 收窄或切换范围都会 `revision+1` 并中止在途上下文；三项都没变化时是空操作，
     * 避免面板重复点击导致无意义断线。
     * @param deviceId - 目标设备。
     * @param scopes - 新权限作用域。
     * @param workspaceIds - 新的工作区快照（`all` 下只用于展示/降级）。
     * @param workspaceScope - `all` 或 `selected`。
     */
    updateGrants(deviceId: string, scopes: Scope[], workspaceIds: string[], workspaceScope: WorkspaceScope = 'selected'): void {
        this.validateGrants(scopes, workspaceIds);
        const current = this.repository.getDevice(deviceId);
        if (current === null || current === undefined) return fail('NOT_FOUND');
        const nextScopes = [...new Set(scopes)];
        const nextWorkspaces = [...new Set(workspaceIds)];
        if (this.sameGrants(current, nextScopes, nextWorkspaces, workspaceScope)) return;
        this.change(deviceId, d => ({ ...d, scopes: nextScopes, workspace_ids: nextWorkspaces, workspace_scope: workspaceScope, revision: d.revision + 1 }));
    }

    /**
     * 三项授权事实是否完全一致（与顺序无关）。
     * @param device - 当前设备记录。
     * @param scopes - 规范化后的作用域。
     * @param workspaceIds - 规范化后的工作区快照。
     * @param workspaceScope - 目标范围语义。
     * @returns 完全一致返回 true（调用方应当跳过写库）。
     */
    private sameGrants(device: Device, scopes: readonly string[], workspaceIds: readonly string[], workspaceScope: WorkspaceScope): boolean {
        const normalizedScope: WorkspaceScope = this.options.liveWorkspaceGrants && device.workspace_scope === 'all' ? 'all' : 'selected';
        if (normalizedScope !== workspaceScope) return false;
        if (device.scopes.length !== scopes.length || device.workspace_ids.length !== workspaceIds.length) return false;
        const left = [...device.scopes].sort().join('|');
        if (left !== [...scopes].sort().join('|')) return false;
        return [...device.workspace_ids].sort().join('|') === [...workspaceIds].sort().join('|');
    }

    /**
     * 只追加一个工作区授权（不轮换 revision，也不中止在途上下文）。
     *
     * 与 [updateGrants] 的区别是**只增不减**：新增的工作区此前不可见，不会让任何
     * 已签发的凭据获得"本来没有的旧权限"；反过来，若在这里轮换 revision，正在执行
     * 的创建请求会被 aborts，手机拿不到"已创建"的回执。撤销/缩减仍必须走
     * [updateGrants] 或 [revoke]，由它们使旧凭据失效。
     * @param deviceId - 目标设备。
     * @param workspaceId - 追加授权的工作区 id（已存在时幂等）。
     */
    addWorkspaceGrant(deviceId: string, workspaceId: string): void {
        const device = this.repository.getDevice(deviceId);
        if (device === null || device === undefined) return fail('NOT_FOUND');
        // `all` 设备本来就按注册表现算，写快照只会制造无意义的库写入。
        if (this.normalized(device).workspace_scope === 'all') return;
        if (device.workspace_ids.includes(workspaceId)) return;
        const next = { ...device, workspace_ids: [...device.workspace_ids, workspaceId] };
        this.repository.transaction(() => {
            this.repository.saveDevice(next);
            this.repository.audit('device.changed', deviceId);
        });
    }
    revoke(deviceId: string): void {
        // 撤销即清凭据：旧 access/refresh 当场失效，不依赖过期时间。
        this.change(
            deviceId,
            d => ({ ...d, revoked_at: this.now(), revision: d.revision + 1 }),
            d => this.repository.deleteCredentialsFor(d.device_id)
        );
        for (const [key, grant] of this.renewals) if (grant.credentials.device_id === deviceId) this.renewals.delete(key);
        this.onRevoke?.(deviceId);
    }
    private change(deviceId: string, update: (d: Device) => Device, after?: (d: Device) => void): void {
        this.repository.transaction(() => {
            const device = this.repository.getDevice(deviceId);
            if (!device) return fail('NOT_FOUND');
            const next = update(device);
            this.repository.saveDevice(next);
            after?.(next);
            this.repository.audit('device.changed', deviceId);
        });
        this.abortDevice(deviceId);
    }
    /// 中止某设备的活动上下文（撤销、重配对轮换凭据时调用）。
    private abortDevice(deviceId: string): void {
        for (const [key, item] of this.contexts)
            if (item.ctx.device_id === deviceId) {
                clearTimeout(item.timer);
                item.controller.abort();
                this.contexts.delete(key);
            }
    }
    private validateGrants(scopes: Scope[], workspaceIds: string[]): void {
        if (!Array.isArray(scopes) || scopes.some(s => !validScopes.includes(s)) || !Array.isArray(workspaceIds) || workspaceIds.length === 0)
            return fail('INVALID_REQUEST');
        workspaceIds.forEach(id);
    }
    dispose(): void {
        this.disposed = true;
        for (const item of this.contexts.values()) {
            clearTimeout(item.timer);
            item.controller.abort();
        }
        this.contexts.clear();
        this.renewals.clear();
    }
}
