import type { Device, Scope, WorkspaceScope } from '../../protocol/src/index.ts';
export interface PairingRecord {
    id: string;
    challenge_hash: string;
    expires_at: number;
    claim_hash: string | null;
    name: string | null;
    fingerprint: string | null;
    scopes: Scope[];
    workspaces: string[];
    status: 'open' | 'pending' | 'approved' | 'claimed' | 'rejected';
    /// 配对扩展 v1：人工码只存规范化值的摘要；confirm_code 为视觉核对码（非 bearer）。
    manual_code_hash: string | null;
    manual_attempts: number;
    manual_locked_until: number;
    confirm_code: string | null;
    format_version: number;
    /// 本次配对请求带来的安装级设备标识与平台摘要；旧客户端为 null。
    device_key: string | null;
    platform: string | null;
    /// 批准时选定的工作区范围语义；升级前的旧窗口为 null（claim 时按 `all` 兜底）。
    workspace_scope: WorkspaceScope | null;
}
export interface CredentialRecord {
    hash: string;
    device_id: string;
    kind: 'access' | 'refresh';
    expires_at: number;
    revision: number;
    consumed_at: number | null;
    /// 刷新轮换宽限：继任凭据记录换出它的已消费 refresh token 摘要；access 凭据恒为 null。
    rotated_from_hash: string | null;
    /// 该继任凭据可被旧 token 重放取回的截止时刻；0 表示不可重放取回。
    grace_until: number;
}
export interface DeviceRepository {
    transaction<T>(fn: () => T): T;
    getDevice(id: string): Device | null;
    /// 按安装级 device_key 定位设备；没有该列的历史库返回 null。
    findDeviceByKey(key: string): Device | null;
    /// 未撤销的设备数量，用于配对上限制（撤销过的历史行不占配额）。
    countActiveDevices(): number;
    /// 清空某设备的全部凭据（重配对轮换、撤销时使用）。
    deleteCredentialsFor(deviceId: string): void;
    listDevices(): Device[];
    saveDevice(device: Device): void;
    getCredential(hash: string): CredentialRecord | null;
    /// 按「换出它的已消费 refresh token 摘要」定位继任凭据（宽限期判定用）。
    findCredentialByRotatedFrom(hash: string): CredentialRecord | null;
    saveCredential(value: CredentialRecord): void;
    getPairing(id: string): PairingRecord | null;
    findChallenge(hash: string): PairingRecord | null;
    findManualCode(hash: string): PairingRecord | null;
    savePairing(value: PairingRecord): void;
    /// 失效所有尚未被手机使用（status='open'）的配对窗口；已提交待批准（pending）保持不变。
    invalidateOpenPairings(): void;
    pending(): PairingRecord[];
    /**
     * 清理已失效的凭据与配对窗口。
     *
     * 凭据每 15 分钟换一次 access、每次轮换新写一行 refresh，长期运行会无限增长；
     * 过期的配对窗口也没有留下的价值。宽限期（`grace_until`）内的继任凭据保留。
     * @param now - 当前时间（epoch ms）。
     * @returns 删除的凭据行数与配对窗口行数。
     */
    pruneExpired(now: number): { credentials: number; pairings: number };
    audit(kind: string, deviceId: string | null): void;
}
