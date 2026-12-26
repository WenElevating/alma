import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export class RemoteDatabase {
    readonly connection: DatabaseSync;
    constructor(path: string) {
        if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        this.connection = new DatabaseSync(path);
        this.connection.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
        const version = Number(this.connection.prepare('PRAGMA user_version').get()?.user_version);
        if (version > 10) {
            this.connection.close();
            throw new Error('Unsupported remote database version');
        }
        if (version === 0)
            this.transaction(() => {
                this.connection.exec(`
        CREATE TABLE devices(device_id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE credentials(hash TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(device_id), kind TEXT NOT NULL, expires_at INTEGER NOT NULL, revision INTEGER NOT NULL, consumed_at INTEGER);
        CREATE TABLE pairings(id TEXT PRIMARY KEY, challenge_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL, claim_hash TEXT, name TEXT, fingerprint TEXT, scopes TEXT, workspaces TEXT, status TEXT NOT NULL);
        CREATE TABLE commands(device_id TEXT NOT NULL, command_id TEXT NOT NULL, kind TEXT NOT NULL, payload_hash TEXT NOT NULL, session_id TEXT, state TEXT NOT NULL, result TEXT, error TEXT, received_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(device_id,command_id));
        CREATE TABLE control_events(control_seq INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT, command_id TEXT, kind TEXT NOT NULL, at INTEGER NOT NULL, metadata TEXT NOT NULL);
        PRAGMA user_version=1;
      `);
            });
        if (version < 2)
            this.transaction(() => {
                this.connection.exec('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL); PRAGMA user_version=2;');
                this.connection.prepare('INSERT INTO metadata(key,value) VALUES(?,?)').run('desktop_id', randomUUID());
            });
        if (version < 3)
            this.transaction(() => {
                this.connection.exec('ALTER TABLE commands ADD COLUMN workspace_id TEXT; PRAGMA user_version=3;');
            });
        if (version < 4)
            this.transaction(() => {
                this.connection.exec(`
        CREATE TABLE sync_checkpoints(device_id TEXT NOT NULL, consumer_id TEXT NOT NULL, session_id TEXT NOT NULL, log_generation TEXT NOT NULL, coverage_id TEXT NOT NULL, coverage_start_seq INTEGER NOT NULL, applied_through_seq INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(device_id,consumer_id,session_id,log_generation));
        PRAGMA user_version=4;
      `);
            });
        if (version < 5)
            this.transaction(() => {
                this.connection.exec('CREATE INDEX sync_checkpoints_updated_at ON sync_checkpoints(updated_at); PRAGMA user_version=5;');
            });
        if (version < 6)
            this.transaction(() => {
                // 配对扩展 v1：人工码摘要与失败计数、视觉确认码、格式版本。
                // 迁移必须可重放（版本号可能被回拨），因此按既有列补齐缺失列。
                const existing = new Set(
                    this.connection
                        .prepare('PRAGMA table_info(pairings)')
                        .all()
                        .map((row: Record<string, unknown>) => String(row.name))
                );
                const columns: [string, string][] = [
                    ['manual_code_hash', 'TEXT'],
                    ['manual_attempts', 'INTEGER NOT NULL DEFAULT 0'],
                    ['manual_locked_until', 'INTEGER NOT NULL DEFAULT 0'],
                    ['confirm_code', 'TEXT'],
                    ['format_version', 'INTEGER NOT NULL DEFAULT 1'],
                ];
                for (const [name, definition] of columns) {
                    if (!existing.has(name)) this.connection.exec(`ALTER TABLE pairings ADD COLUMN ${name} ${definition}`);
                }
                this.connection.exec('CREATE INDEX IF NOT EXISTS pairings_manual_code_hash ON pairings(manual_code_hash); PRAGMA user_version=6;');
            });
        if (version < 7)
            this.transaction(() => {
                // 刷新轮换宽限 v1：继任凭据记录「由哪个已消费 refresh token 换出」以及可取回它的截止时刻。
                // 迁移必须可重放（版本号可能被回拨），因此按既有列补齐缺失列。
                const existing = new Set(
                    this.connection
                        .prepare('PRAGMA table_info(credentials)')
                        .all()
                        .map((row: Record<string, unknown>) => String(row.name))
                );
                const columns: [string, string][] = [
                    ['rotated_from_hash', 'TEXT'],
                    ['grace_until', 'INTEGER NOT NULL DEFAULT 0'],
                ];
                for (const [name, definition] of columns) {
                    if (!existing.has(name)) this.connection.exec(`ALTER TABLE credentials ADD COLUMN ${name} ${definition}`);
                }
                this.connection.exec('CREATE INDEX IF NOT EXISTS credentials_rotated_from ON credentials(rotated_from_hash); PRAGMA user_version=7;');
            });
        if (version < 8)
            this.transaction(() => {
                // 设备唯一身份 v1：devices 加 device_key 影子列（JSON value 仍是权威副本），
                // pairings 记录本次配对带来的 device_key/platform，让 claim 能在同一事务里复用设备。
                // 迁移必须可重放（版本号可能被回拨），因此按既有列补齐缺失列。
                const deviceColumns = new Set(
                    this.connection
                        .prepare('PRAGMA table_info(devices)')
                        .all()
                        .map((row: Record<string, unknown>) => String(row.name))
                );
                if (!deviceColumns.has('device_key')) this.connection.exec('ALTER TABLE devices ADD COLUMN device_key TEXT');
                const pairingColumns = new Set(
                    this.connection
                        .prepare('PRAGMA table_info(pairings)')
                        .all()
                        .map((row: Record<string, unknown>) => String(row.name))
                );
                const added: [string, string][] = [
                    ['device_key', 'TEXT'],
                    ['platform', 'TEXT'],
                ];
                for (const [name, definition] of added) {
                    if (!pairingColumns.has(name)) this.connection.exec(`ALTER TABLE pairings ADD COLUMN ${name} ${definition}`);
                }
                // 影子列回填：本迁移之前写入的 JSON 可能已带 device_key。历史行保持 NULL（legacy）。
                for (const row of this.connection.prepare('SELECT device_id, value FROM devices').all() as { device_id: string; value: string }[]) {
                    const key = (JSON.parse(String(row.value)) as { device_key?: unknown }).device_key;
                    if (typeof key === 'string' && key !== '') {
                        this.connection.prepare('UPDATE devices SET device_key=? WHERE device_id=? AND device_key IS NULL').run(key, String(row.device_id));
                    }
                }
                this.connection.exec(
                    'CREATE UNIQUE INDEX IF NOT EXISTS devices_device_key ON devices(device_key) WHERE device_key IS NOT NULL; PRAGMA user_version=8;'
                );
            });
        if (version < 9)
            this.transaction(() => {
                // 过期清理 v1：按时间删凭据/配对窗口需要索引，否则每次清理都是全表扫。
                this.connection.exec(`CREATE INDEX IF NOT EXISTS credentials_expires_at ON credentials(expires_at);
        CREATE INDEX IF NOT EXISTS pairings_status_expires ON pairings(status, expires_at);
        PRAGMA user_version=9;`);
            });
        if (version < 10)
            this.transaction(() => {
                // 工作区范围语义 v1：配对窗口记录批准时选定的范围（all/selected）。
                // 设备侧存在既有 device JSON 里，不走列；迁移必须可重放，因此先探测列。
                const pairingColumns = new Set(
                    this.connection
                        .prepare('PRAGMA table_info(pairings)')
                        .all()
                        .map((row: Record<string, unknown>) => String(row.name))
                );
                if (!pairingColumns.has('workspace_scope')) this.connection.exec('ALTER TABLE pairings ADD COLUMN workspace_scope TEXT');
                this.connection.exec('PRAGMA user_version=10;');
            });
    }
    transaction<T>(operation: () => T): T {
        this.connection.exec('BEGIN IMMEDIATE');
        try {
            const result = operation();
            this.connection.exec('COMMIT');
            return result;
        } catch (error) {
            this.connection.exec('ROLLBACK');
            throw error;
        }
    }
    audit(kind: string, deviceId: string | null, commandId: string | null, metadata: Record<string, unknown>, at = Date.now()): void {
        this.connection
            .prepare('INSERT INTO control_events(device_id,command_id,kind,at,metadata) VALUES(?,?,?,?,?)')
            .run(deviceId, commandId, kind, at, JSON.stringify(metadata));
    }
    close(): void {
        this.connection.close();
    }
    desktopId(): string {
        const row = this.connection.prepare("SELECT value FROM metadata WHERE key='desktop_id'").get();
        if (!row || typeof row.value !== 'string') throw new Error('Missing durable desktop identity');
        return row.value;
    }
    /**
     * 读一条 metadata（不存在返回 undefined）。
     * @param key - 键名。
     * @returns 原始 JSON 文本。
     */
    metaGet(key: string): string | undefined {
        const row = this.connection.prepare('SELECT value FROM metadata WHERE key=?').get(key);
        return row && typeof row.value === 'string' ? row.value : undefined;
    }
    /**
     * 写一条 metadata（覆盖）。
     *
     * 只用于非敏感配置：秘密一律写文件，不进数据库。
     * @param key - 键名。
     * @param value - 原始文本。
     */
    metaSet(key: string, value: string): void {
        this.connection.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
    }
}
