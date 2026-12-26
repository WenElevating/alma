import type { Device } from '../../protocol/src/index.ts';
import type { DeviceRepository, CredentialRecord, PairingRecord } from '../devices/ports.ts';
import type { RemoteDatabase } from './database.ts';

export class SqliteDeviceRepository implements DeviceRepository {
    readonly database: RemoteDatabase;
    constructor(database: RemoteDatabase) {
        this.database = database;
    }
    transaction<T>(fn: () => T): T {
        return this.database.transaction(fn);
    }
    getDevice(id: string): Device | null {
        const row = this.database.connection.prepare('SELECT value FROM devices WHERE device_id=?').get(id);
        return row ? (JSON.parse(String(row.value)) as Device) : null;
    }
    listDevices(): Device[] {
        return this.database.connection
            .prepare('SELECT value FROM devices')
            .all()
            .map(r => JSON.parse(String(r.value)) as Device);
    }
    findDeviceByKey(key: string): Device | null {
        const row = this.database.connection.prepare('SELECT value FROM devices WHERE device_key=?').get(key);
        return row ? (JSON.parse(String(row.value)) as Device) : null;
    }
    /// 未撤销设备数：撤销过的历史行不占配对新名额。
    countActiveDevices(): number {
        return this.listDevices().filter(device => device.revoked_at === null).length;
    }
    deleteCredentialsFor(deviceId: string): void {
        this.database.connection.prepare('DELETE FROM credentials WHERE device_id=?').run(deviceId);
    }
    pruneExpired(now: number): { credentials: number; pairings: number } {
        // 保留期只为了排障：过期一小时后才删凭据，过期一天后才删未使用的配对窗口；
        // 宽限期内可被换回的继任凭据（grace_until > now）绝不动。
        const credentialRetentionMs = 60 * 60 * 1000;
        const windowRetentionMs = 24 * 60 * 60 * 1000;
        const claimedRetentionMs = 30 * 24 * 60 * 60 * 1000;
        return this.database.transaction(() => {
            const credentials = Number(
                this.database.connection.prepare('DELETE FROM credentials WHERE expires_at < ? AND grace_until < ?').run(now - credentialRetentionMs, now)
                    .changes
            );
            const windows = Number(
                this.database.connection
                    .prepare("DELETE FROM pairings WHERE status IN ('open','pending','rejected') AND expires_at < ?")
                    .run(now - windowRetentionMs).changes
            );
            const claimed = Number(
                this.database.connection.prepare("DELETE FROM pairings WHERE status='claimed' AND expires_at < ?").run(now - claimedRetentionMs).changes
            );
            return { credentials, pairings: windows + claimed };
        });
    }
    saveDevice(device: Device): void {
        // device_key 影子列只用于唯一索引与按 key 查找；JSON value 仍是权威副本。
        this.database.connection
            .prepare(
                'INSERT INTO devices(device_id,device_key,value) VALUES(?,?,?) ON CONFLICT(device_id) DO UPDATE SET device_key=excluded.device_key, value=excluded.value'
            )
            .run(device.device_id, device.device_key ?? null, JSON.stringify(device));
    }
    private credential(row: Record<string, unknown> | undefined): CredentialRecord | null {
        if (!row) return null;
        return {
            hash: String(row.hash),
            device_id: String(row.device_id),
            kind: row.kind as CredentialRecord['kind'],
            expires_at: Number(row.expires_at),
            revision: Number(row.revision),
            consumed_at: row.consumed_at === null ? null : Number(row.consumed_at),
            rotated_from_hash: row.rotated_from_hash === null || row.rotated_from_hash === undefined ? null : String(row.rotated_from_hash),
            grace_until: Number(row.grace_until ?? 0),
        };
    }
    getCredential(hash: string): CredentialRecord | null {
        return this.credential(this.database.connection.prepare('SELECT * FROM credentials WHERE hash=?').get(hash));
    }
    findCredentialByRotatedFrom(hash: string): CredentialRecord | null {
        return this.credential(this.database.connection.prepare('SELECT * FROM credentials WHERE rotated_from_hash=? LIMIT 1').get(hash));
    }
    saveCredential(r: CredentialRecord): void {
        this.database.connection
            .prepare(
                `INSERT INTO credentials(hash,device_id,kind,expires_at,revision,consumed_at,rotated_from_hash,grace_until) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(hash) DO UPDATE SET consumed_at=excluded.consumed_at,rotated_from_hash=excluded.rotated_from_hash,grace_until=excluded.grace_until`
            )
            .run(r.hash, r.device_id, r.kind, r.expires_at, r.revision, r.consumed_at, r.rotated_from_hash, r.grace_until);
    }
    private pairing(row: Record<string, unknown> | undefined): PairingRecord | null {
        if (!row) return null;
        return {
            id: String(row.id),
            challenge_hash: String(row.challenge_hash),
            expires_at: Number(row.expires_at),
            claim_hash: row.claim_hash === null ? null : String(row.claim_hash),
            name: row.name === null ? null : String(row.name),
            fingerprint: row.fingerprint === null ? null : String(row.fingerprint),
            scopes: JSON.parse(String(row.scopes ?? '[]')),
            workspaces: JSON.parse(String(row.workspaces ?? '[]')),
            status: row.status as PairingRecord['status'],
            manual_code_hash: row.manual_code_hash === null || row.manual_code_hash === undefined ? null : String(row.manual_code_hash),
            manual_attempts: Number(row.manual_attempts ?? 0),
            manual_locked_until: Number(row.manual_locked_until ?? 0),
            confirm_code: row.confirm_code === null || row.confirm_code === undefined ? null : String(row.confirm_code),
            format_version: Number(row.format_version ?? 1),
            device_key: row.device_key === null || row.device_key === undefined ? null : String(row.device_key),
            platform: row.platform === null || row.platform === undefined ? null : String(row.platform),
            workspace_scope: row.workspace_scope === 'all' || row.workspace_scope === 'selected' ? row.workspace_scope : null,
        };
    }
    getPairing(id: string): PairingRecord | null {
        return this.pairing(this.database.connection.prepare('SELECT * FROM pairings WHERE id=?').get(id));
    }
    findChallenge(hash: string): PairingRecord | null {
        return this.pairing(this.database.connection.prepare('SELECT * FROM pairings WHERE challenge_hash=?').get(hash));
    }
    findManualCode(hash: string): PairingRecord | null {
        return this.pairing(this.database.connection.prepare('SELECT * FROM pairings WHERE manual_code_hash=?').get(hash));
    }
    savePairing(r: PairingRecord): void {
        this.database.connection
            .prepare(
                `INSERT INTO pairings(id,challenge_hash,expires_at,claim_hash,name,fingerprint,scopes,workspaces,status,manual_code_hash,manual_attempts,manual_locked_until,confirm_code,format_version,device_key,platform,workspace_scope)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET claim_hash=excluded.claim_hash,name=excluded.name,fingerprint=excluded.fingerprint,scopes=excluded.scopes,workspaces=excluded.workspaces,status=excluded.status,
      manual_code_hash=excluded.manual_code_hash,manual_attempts=excluded.manual_attempts,manual_locked_until=excluded.manual_locked_until,confirm_code=excluded.confirm_code,format_version=excluded.format_version,
      device_key=excluded.device_key,platform=excluded.platform,workspace_scope=excluded.workspace_scope`
            )
            .run(
                r.id,
                r.challenge_hash,
                r.expires_at,
                r.claim_hash,
                r.name,
                r.fingerprint,
                JSON.stringify(r.scopes),
                JSON.stringify(r.workspaces),
                r.status,
                r.manual_code_hash,
                r.manual_attempts,
                r.manual_locked_until,
                r.confirm_code,
                r.format_version,
                r.device_key,
                r.platform,
                r.workspace_scope
            );
    }
    /// 纯 SQL 失效：只动 open（手机尚未用掉）的窗口；pending（已提交待批准）、approved、
    /// claimed、rejected 一律保持不变。刷新二维码不能静默丢弃正在等待的手机（审查 R19）。
    invalidateOpenPairings(): void {
        this.database.connection.prepare("UPDATE pairings SET status='rejected' WHERE status='open'").run();
    }
    pending(): PairingRecord[] {
        return this.database.connection
            .prepare("SELECT * FROM pairings WHERE status='pending'")
            .all()
            .map(row => this.pairing(row)!);
    }
    audit(kind: string, deviceId: string | null): void {
        this.database.audit(kind, deviceId, null, {});
    }
}
