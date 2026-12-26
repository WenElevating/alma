import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { RemoteDatabase } from '../src/storage/database.ts';
import { SqliteDeviceRepository } from '../src/storage/device-repository.ts';
import { DeviceService } from '../src/devices/device-service.ts';
import { AccessService } from '../src/access/access-service.ts';

/// 与手机端共享的 endpoint 判定向量：Dart 与 Node 两侧跑同一张表。
const endpointVectors = JSON.parse(readFileSync(new URL('../protocol/test/fixtures/pairing-vectors.json', import.meta.url), 'utf8')) as {
    qr_payload: { endpoint_http_allowed: string[]; endpoint_http_rejected: string[] };
};

function setup() {
    const db = new RemoteDatabase(':memory:');
    let now = 1000;
    const devices = new DeviceService(new SqliteDeviceRepository(db), { clock: () => now });
    const access = new AccessService(devices);
    return {
        db,
        devices,
        access,
        advance: (ms: number) => {
            now += ms;
        },
    };
}
function pair(devices: DeviceService, name = 'phone') {
    const window = devices.openPairing();
    const request = devices.requestPairing({ challenge: window.challenge, name, fingerprint: 'fingerprint' });
    assert.throws(() => devices.claimPairing(request.request_id, request.claim_secret), { code: 'PAIRING_PENDING' });
    devices.approvePairing(request.request_id, ['read.session', 'control.session', 'respond.approval'], ['workspace']);
    return devices.claimPairing(request.request_id, request.claim_secret);
}
test('pairing requires owner approval, consumes challenges and stores only credential digests', () => {
    const { devices, db } = setup();
    const window = devices.openPairing();
    const request = devices.requestPairing({ challenge: window.challenge, name: 'phone', fingerprint: 'f' });
    assert.throws(() => devices.requestPairing({ challenge: window.challenge, name: 'second', fingerprint: 'f' }), { code: 'PAIRING_INVALID' });
    assert.throws(() => devices.claimPairing(request.request_id, 'wrong'), { code: 'PAIRING_INVALID' });
    devices.approvePairing(request.request_id, ['read.session'], ['workspace']);
    const issued = devices.claimPairing(request.request_id, request.claim_secret);
    assert.ok(devices.authenticate(issued.access_token));
    const rows = JSON.stringify(db.connection.prepare('SELECT * FROM credentials').all());
    assert.ok(!rows.includes(issued.access_token));
    assert.ok(!rows.includes(issued.refresh_token));
    assert.throws(() => devices.claimPairing(request.request_id, request.claim_secret), { code: 'PAIRING_INVALID' });
    devices.dispose();
    db.close();
});
test('过期凭据与过期配对窗口按保留期清理，幂等且不动有效行', () => {
    const { devices, db, advance } = setup();
    const issued = pair(devices);
    const window = devices.openPairing();
    devices.requestPairing({ challenge: window.challenge, name: 'later', fingerprint: 'f' }); // pending
    const count = (table: string) => Number(db.connection.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()?.c ?? 0);
    assert.equal(count('credentials'), 2, '一次配对签发 access + refresh');
    assert.equal(count('pairings'), 2, '一条 claimed + 一条 pending');

    // 2 小时后：access 过期超过 1 小时保留期 → 删除；refresh 仍在有效期内 → 保留。
    advance(2 * 60 * 60 * 1000);
    const first = devices.prune();
    assert.deepEqual(first, { credentials: 1, pairings: 0 }, '刚过期不到保留期的配对窗口先留着');
    assert.equal(count('credentials'), 1);

    // 31 天后：refresh 过期、两条窗口都超过保留期 → 全清；再清一次是空操作。
    advance(31 * 24 * 60 * 60 * 1000);
    assert.deepEqual(devices.prune(), { credentials: 1, pairings: 2 });
    assert.deepEqual(devices.prune(), { credentials: 0, pairings: 0 });
    assert.equal(count('credentials'), 0);
    assert.equal(count('pairings'), 0);
    assert.equal(devices.authenticate(issued.access_token), undefined, '清理不复活已过期凭据');
    devices.dispose();
    db.close();
});

test('authorization is device specific, rotation detects reuse and revoke aborts existing scopes', () => {
    const { devices, access, advance, db } = setup();
    const one = pair(devices);
    const two = pair(devices, 'second');
    const ctx = devices.authenticate(one.access_token)!;
    access.require(ctx, 'read.session', 'workspace');
    assert.throws(() => access.require(ctx, 'read.session', 'other'), { code: 'FORBIDDEN' });
    const rotated = devices.refresh(one.refresh_token);
    assert.ok(devices.authenticate(rotated.access_token));
    // 宽限窗口内的重放返回同一份继任凭据（见 refresh-grace.test.ts）；窗口外才按 replay 吊销。
    advance(60001);
    assert.throws(() => devices.refresh(one.refresh_token), { code: 'CREDENTIAL_REPLAY' });
    assert.equal(ctx.signal.aborted, true);
    assert.equal(devices.authenticate(rotated.access_token), undefined);
    assert.ok(devices.authenticate(two.access_token));
    devices.dispose();
    db.close();
});
test('pairing and access expire; grants reduction invalidates already admitted contexts', () => {
    const { devices, access, advance, db } = setup();
    const window = devices.openPairing();
    advance(120001);
    assert.throws(() => devices.requestPairing({ challenge: window.challenge, name: 'p', fingerprint: 'f' }), { code: 'PAIRING_INVALID' });
    const issued = pair(devices);
    const ctx = devices.authenticate(issued.access_token)!;
    devices.updateGrants(ctx.device_id, ['read.session'], ['workspace']);
    assert.equal(ctx.signal.aborted, true);
    assert.throws(() => access.require(ctx, 'read.session', 'workspace'), { code: 'UNAUTHORIZED' });
    const reduced = devices.refresh(issued.refresh_token);
    const reconnected = devices.authenticate(reduced.access_token)!;
    access.require(reconnected, 'read.session', 'workspace');
    assert.throws(() => access.require(reconnected, 'control.session', 'workspace'), { code: 'FORBIDDEN' });
    const next = pair(devices);
    advance(900001);
    assert.equal(devices.authenticate(next.access_token), undefined);
    devices.dispose();
    db.close();
});

test('revoking a device invokes the sync-cache cleanup hook after persistence changes', () => {
    const db = new RemoteDatabase(':memory:');
    const revoked: string[] = [];
    const devices = new DeviceService(new SqliteDeviceRepository(db), { onRevoke: deviceId => revoked.push(deviceId) });
    const issued = pair(devices);
    devices.revoke(issued.device_id);
    assert.deepEqual(revoked, [issued.device_id]);
    devices.dispose();
    db.close();
});

// —— 配对扩展 v1：描述符 / 人工码 / 确认码 / 窗口锁定 ——

test('openPairing returns descriptor with manual code, confirm code and qr payload', () => {
    const { devices, db } = setup();
    const descriptor = devices.openPairing();
    assert.equal(descriptor.pairing_id.length, 36);
    assert.equal(descriptor.qr.version, 1);
    assert.equal(descriptor.qr.pairing_id, descriptor.pairing_id);
    assert.equal(descriptor.qr.challenge, descriptor.challenge);
    assert.equal(descriptor.qr.expires_at, descriptor.expires_at);
    assert.equal(descriptor.qr.endpoint, undefined);
    // 人工码：15 位 Crockford 字符集。
    assert.equal(descriptor.manual_code.length, 15);
    assert.ok([...descriptor.manual_code].every(c => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'.includes(c)));
    assert.ok(!/[ILOU]/.test(descriptor.manual_code));
    assert.match(descriptor.confirm_code, /^\d{6}$/);
    // 数据库不存人工码明文。
    const rows = JSON.stringify(db.connection.prepare('SELECT * FROM pairings').all());
    assert.ok(!rows.includes(descriptor.manual_code));
    devices.dispose();
    db.close();
});

test('openPairing validates endpoint: private http allowed, public http rejected, https allowed', () => {
    const { devices, db } = setup();
    const lan = devices.openPairing({ endpoint: 'http://192.168.2.103:63646' });
    assert.equal(lan.qr.endpoint, 'http://192.168.2.103:63646');
    const loopback = devices.openPairing({ endpoint: 'http://127.0.0.1:63646' });
    assert.equal(loopback.qr.endpoint, 'http://127.0.0.1:63646');
    const tls = devices.openPairing({ endpoint: 'https://desktop.example.com' });
    assert.equal(tls.qr.endpoint, 'https://desktop.example.com');
    assert.throws(() => devices.openPairing({ endpoint: 'http://desktop.example.com' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => devices.openPairing({ endpoint: 'ftp://x' }), { code: 'INVALID_REQUEST' });
    devices.dispose();
    db.close();
});

test('endpoint http 白名单只认 IP 字面量与 localhost/.local（与手机端共享向量）', () => {
    const { devices, db } = setup();
    for (const endpoint of endpointVectors.qr_payload.endpoint_http_allowed) {
        assert.equal(devices.openPairing({ endpoint }).qr.endpoint, endpoint, `应放行：${endpoint}`);
    }
    for (const endpoint of endpointVectors.qr_payload.endpoint_http_rejected) {
        assert.throws(() => devices.openPairing({ endpoint }), { code: 'INVALID_REQUEST' }, `应拒绝：${endpoint}`);
    }
    devices.dispose();
    db.close();
});

test('manual code pairs with normalization and single-use semantics', () => {
    const { devices, db } = setup();
    const descriptor = devices.openPairing();
    // 大小写、连字符与易混淆字符映射在规范化层处理。
    const mutated = descriptor.manual_code.toLowerCase().replaceAll('0', 'o').replaceAll('1', 'l');
    const request = devices.requestPairing({ manual_code: mutated, name: 'phone', fingerprint: 'f' });
    assert.equal(request.confirm_code, descriptor.confirm_code);
    // 转 pending 后人工码立即作废。
    assert.throws(() => devices.requestPairing({ manual_code: descriptor.manual_code, name: 'again', fingerprint: 'f' }), { code: 'PAIRING_INVALID' });
    devices.dispose();
    db.close();
});

test('manual code channel locks the window after five failures when the window is located', () => {
    const { devices, db } = setup();
    const descriptor = devices.openPairing();
    // 同一 pairing_id 下连续五次错误人工码 → 锁定到过期。
    for (let i = 0; i < 5; i++) {
        assert.throws(() => devices.requestPairing({ pairing_id: descriptor.pairing_id, manual_code: 'K7M2Q9XPD4ZT8WN', name: 'p', fingerprint: 'f' }), {
            code: 'PAIRING_INVALID',
        });
    }
    assert.throws(() => devices.requestPairing({ manual_code: descriptor.manual_code, name: 'p', fingerprint: 'f' }), { code: 'PAIRING_INVALID' });
    // challenge 通道不受人工码锁定影响。
    const request = devices.requestPairing({ challenge: descriptor.challenge, name: 'p', fingerprint: 'f' });
    assert.equal(request.confirm_code, descriptor.confirm_code);
    devices.dispose();
    db.close();
});

test('dual-channel request must reference the same window; challenge channel ignores manual lockout', () => {
    const { devices, db } = setup();
    const one = devices.openPairing();
    // R19 之后同一时刻只允许一个 open 窗口，因此第二个窗口直接写进仓储，
    // 保留「一次请求的多个载体必须指向同一窗口」这条防御性校验的覆盖。
    const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
    const twoChallenge = 'second-window-challenge';
    const twoManualCode = 'K7M2Q9XPD4ZT8WN';
    devices.repository.savePairing({
        ...devices.repository.getPairing(one.pairing_id)!,
        id: 'second-window',
        challenge_hash: digest(twoChallenge),
        manual_code_hash: digest(twoManualCode),
    });
    assert.throws(() => devices.requestPairing({ pairing_id: one.pairing_id, challenge: twoChallenge, name: 'p', fingerprint: 'f' }), {
        code: 'PAIRING_INVALID',
    });
    assert.throws(() => devices.requestPairing({ challenge: one.challenge, manual_code: twoManualCode, name: 'p', fingerprint: 'f' }), {
        code: 'PAIRING_INVALID',
    });
    const ok = devices.requestPairing({ pairing_id: one.pairing_id, challenge: one.challenge, name: 'p', fingerprint: 'f' });
    assert.equal(ok.confirm_code, one.confirm_code);
    devices.dispose();
    db.close();
});

// —— 窗口刷新语义（R19）：只失效未被使用的 open 窗口，pending 不受影响 ——

test('刷新立即失效旧 open 窗口：旧 challenge 与人工码都不可再用（R19）', () => {
    const { devices, db } = setup();
    const first = devices.openPairing();
    const second = devices.openPairing();
    assert.throws(() => devices.requestPairing({ challenge: first.challenge, name: 'p', fingerprint: 'f' }), { code: 'PAIRING_INVALID' });
    assert.throws(() => devices.requestPairing({ manual_code: first.manual_code, name: 'p', fingerprint: 'f' }), { code: 'PAIRING_INVALID' });
    // 旧窗口标记为 rejected（保留行，审计/排障仍可见），新窗口保持 open。
    assert.equal(devices.repository.getPairing(first.pairing_id)?.status, 'rejected');
    assert.equal(devices.repository.getPairing(second.pairing_id)?.status, 'open');
    assert.ok(devices.requestPairing({ challenge: second.challenge, name: 'p', fingerprint: 'f' }).request_id);
    devices.dispose();
    db.close();
});

test('刷新不丢弃已提交待批准的请求：pending 仍可批准并领取（R19）', () => {
    const { devices, db } = setup();
    const first = devices.openPairing();
    const request = devices.requestPairing({ challenge: first.challenge, name: 'phone', fingerprint: 'f' });
    const second = devices.openPairing();
    // 刷新只失效 status='open'：pending 行原样保留，等待批准的手机会不会被静默丢掉。
    assert.equal(devices.repository.getPairing(first.pairing_id)?.status, 'pending');
    assert.equal(devices.repository.getPairing(second.pairing_id)?.status, 'open');
    assert.deepEqual(
        devices.pending().map(item => item.request_id),
        [request.request_id]
    );
    devices.approvePairing(request.request_id, ['read.session'], ['workspace']);
    const issued = devices.claimPairing(request.request_id, request.claim_secret);
    assert.ok(devices.authenticate(issued.access_token));
    devices.dispose();
    db.close();
});

test('legacy challenge-only flow keeps working and request requires at least one channel', () => {
    const { devices, db } = setup();
    const window = devices.openPairing();
    assert.equal(typeof window.challenge, 'string');
    const request = devices.requestPairing({ challenge: window.challenge, name: 'legacy', fingerprint: 'f' });
    assert.ok(request.request_id);
    assert.throws(() => devices.requestPairing({ name: 'p', fingerprint: 'f' } as never), { code: 'INVALID_REQUEST' });
    devices.dispose();
    db.close();
});

test('owner 拒绝后该请求不可再批准或领取，窗口仍可拒绝另一次请求', () => {
    const { devices, db } = setup();
    const window = devices.openPairing();
    const first = devices.requestPairing({ challenge: window.challenge, name: 'phone', fingerprint: 'f' });
    devices.rejectPairing(first.request_id);
    assert.throws(() => devices.approvePairing(first.request_id, ['read.session'], ['workspace']), { code: 'PAIRING_INVALID' });
    assert.throws(() => devices.claimPairing(first.request_id, first.claim_secret), { code: 'PAIRING_INVALID' });
    assert.throws(() => devices.rejectPairing(first.request_id), { code: 'PAIRING_INVALID' });
    devices.dispose();
    db.close();
});
/// 带安装级 device_key 的完整配对（open → request → approve → claim）。
function pairKeyed(devices: DeviceService, key: string, name = 'phone') {
    const window = devices.openPairing();
    const request = devices.requestPairing({ challenge: window.challenge, name, fingerprint: 'fp', device_key: key });
    devices.approvePairing(request.request_id, ['read.session', 'control.session', 'respond.approval'], ['workspace']);
    return devices.claimPairing(request.request_id, request.claim_secret);
}

test('同一安装重新配对复用同一条设备记录并轮换凭据', () => {
    const { devices, db } = setup();
    const first = pairKeyed(devices, 'install-key-0001', '我的手机');
    const [before] = devices.list();
    assert.equal(devices.list().length, 1);
    assert.equal(before.device_id, first.device_id);
    assert.equal(before.device_key, 'install-key-0001');

    const second = pairKeyed(devices, 'install-key-0001', '我的手机（改名）');
    const [after] = devices.list();
    assert.equal(devices.list().length, 1, '重配对不能新增设备行');
    assert.equal(after.device_id, first.device_id, '同一安装必须复用 device_id');
    assert.equal(after.name, '我的手机（改名）');
    assert.equal(after.created_at, before.created_at, '首次配对时间不能被重配对重置');
    assert.ok(after.revision > before.revision, '重配对要推进 revision');

    assert.equal(devices.authenticate(first.access_token), undefined, '旧 access 必须立即失效');
    assert.throws(() => devices.refresh(first.refresh_token), { code: 'UNAUTHORIZED' });
    assert.ok(devices.authenticate(second.access_token));
    devices.dispose();
    db.close();
});

test('已撤销的安装重新配对仍落在同一记录上', () => {
    const { devices, db } = setup();
    const first = pairKeyed(devices, 'install-key-0002');
    devices.revoke(first.device_id);
    assert.notEqual(devices.list()[0].revoked_at, null);
    assert.equal(devices.authenticate(first.access_token), undefined);

    const second = pairKeyed(devices, 'install-key-0002');
    const [device] = devices.list();
    assert.equal(devices.list().length, 1);
    assert.equal(device.device_id, first.device_id);
    assert.equal(device.revoked_at, null, '重新批准后应清掉撤销标记');
    assert.ok(devices.authenticate(second.access_token));
    devices.dispose();
    db.close();
});

test('没有 device_key 的旧客户端仍是每次配对新增一行', () => {
    const { devices, db } = setup();
    const one = pair(devices);
    const two = pair(devices);
    assert.notEqual(one.device_id, two.device_id);
    assert.equal(devices.list().length, 2);
    assert.equal(
        devices.list().every(device => device.device_key === undefined || device.device_key === null),
        true
    );
    devices.dispose();
    db.close();
});

test('active() 只给在用设备，list() 保留已撤销行（审计语义不变）', () => {
    const { devices, db } = setup();
    const kept = pair(devices, 'kept');
    const gone = pair(devices, 'gone');
    devices.revoke(gone.device_id);
    // 面板「已配对设备」看的是 active()：撤销后那一行必须消失。
    assert.deepEqual(
        devices.active().map(device => device.device_id),
        [kept.device_id]
    );
    // 但全量 list() 仍含它——明确保留审计语义，别顺手改成过滤。
    assert.equal(devices.list().length, 2);
    assert.equal(devices.active().length + 1, devices.list().length);
    devices.dispose();
    db.close();
});

test('活跃设备上限拒绝新安装，但不影响已有安装重配对', () => {
    const db = new RemoteDatabase(':memory:');
    const now = 1000;
    const devices = new DeviceService(new SqliteDeviceRepository(db), { clock: () => now, maxDevices: 2 });
    pairKeyed(devices, 'install-key-aaa1');
    pairKeyed(devices, 'install-key-aaa2');
    assert.throws(() => pairKeyed(devices, 'install-key-aaa3'), { code: 'DEVICE_LIMIT' });
    const again = pairKeyed(devices, 'install-key-aaa1');
    assert.equal(devices.list().length, 2);
    assert.ok(devices.authenticate(again.access_token));
    devices.dispose();
    db.close();
});

test('鉴权刷新 last_seen_at 且有 60s 写库节流', () => {
    const { devices, advance, db } = setup();
    const issued = pairKeyed(devices, 'install-key-0003');
    const initial = devices.list()[0].last_seen_at;
    assert.equal(typeof initial, 'number');
    advance(61_000);
    assert.ok(devices.authenticate(issued.access_token));
    const touched = devices.list()[0].last_seen_at;
    assert.ok(typeof touched === 'number' && touched > (initial ?? 0), '60s 后应刷新活跃时间');
    advance(1_000);
    assert.ok(devices.authenticate(issued.access_token));
    assert.equal(devices.list()[0].last_seen_at, touched, '节流窗口内不重复写库');
    devices.dispose();
    db.close();
});

test('迁移可重入：重开数据库保留历史设备且允许 device_key 为空', async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const directory = await mkdtemp(join(tmpdir(), 'dsh-remote-db-'));
    const file = join(directory, 'remote.db');
    const db = new RemoteDatabase(file);
    const devices = new DeviceService(new SqliteDeviceRepository(db), { clock: () => 1000 });
    pair(devices); // legacy 行：device_key 为 NULL
    const keyed = pairKeyed(devices, 'install-key-0004');
    devices.dispose();
    db.close();

    const reopened = new RemoteDatabase(file); // 重复迁移必须幂等
    const rows = reopened.connection.prepare('SELECT device_id, device_key FROM devices ORDER BY rowid').all() as {
        device_id: string;
        device_key: string | null;
    }[];
    assert.equal(rows.length, 2);
    assert.equal(rows[0].device_key, null);
    assert.equal(rows[1].device_key, 'install-key-0004');
    assert.equal(rows[1].device_id, keyed.device_id);
    const version = Number(reopened.connection.prepare('PRAGMA user_version').get()?.user_version);
    assert.equal(version, 10, '当前 schema 版本；v10 加入配对窗口的工作区范围列');
    reopened.close();
});

test('工作区范围：默认快照授权，显式 all 后授权之后新建的工作区直接可见', () => {
    const { devices, access, db } = setup();
    const issued = pair(devices);
    const ctx = devices.authenticate(issued.access_token)!;
    assert.equal(devices.current(ctx).workspace_scope, 'selected', '旧调用方保持快照语义');
    assert.throws(() => access.require(ctx, 'read.session', 'ws-created-later'), { code: 'FORBIDDEN' });

    devices.updateGrants(ctx.device_id, ['read.session', 'control.session', 'respond.approval'], ['workspace'], 'all');
    assert.equal(ctx.signal.aborted, true, '切换范围必须中止在途上下文');
    const reconnected = devices.authenticate(devices.refresh(issued.refresh_token).access_token)!;
    assert.equal(devices.current(reconnected).workspace_scope, 'all');
    access.require(reconnected, 'read.session', 'ws-created-later');
    devices.dispose();
    db.close();
});

test('配对时选定的范围会随 claim 落到设备记录上', () => {
    const { devices, access, db } = setup();
    const window = devices.openPairing();
    const request = devices.requestPairing({ challenge: window.challenge, name: 'phone', fingerprint: 'f' });
    devices.approvePairing(request.request_id, ['read.session'], ['workspace'], 'all');
    const issued = devices.claimPairing(request.request_id, request.claim_secret);
    const ctx = devices.authenticate(issued.access_token)!;
    assert.equal(devices.current(ctx).workspace_scope, 'all');
    access.require(ctx, 'read.session', 'ws-created-later');
    devices.dispose();
    db.close();
});

test('授权未变化时 updateGrants 是空操作：不轮换 revision、不断线', () => {
    const { devices, db } = setup();
    const issued = pair(devices);
    const ctx = devices.authenticate(issued.access_token)!;
    const before = devices.current(ctx).revision;
    devices.updateGrants(ctx.device_id, ['read.session', 'control.session', 'respond.approval'], ['workspace'], 'all');
    const afterAll = devices.authenticate(devices.refresh(issued.refresh_token).access_token)!;
    assert.equal(devices.current(afterAll).revision, before + 1);
    devices.updateGrants(afterAll.device_id, ['respond.approval', 'control.session', 'read.session'], ['workspace'], 'all');
    assert.equal(devices.current(afterAll).revision, before + 1, '同样的授权（顺序无关）不应再轮换 revision');
    assert.equal(afterAll.signal.aborted, false);
    devices.dispose();
    db.close();
});

test('all 设备不物化新工作区；快照设备才追加', () => {
    const { devices, db } = setup();
    const issued = pair(devices);
    const ctx = devices.authenticate(issued.access_token)!;
    devices.addWorkspaceGrant(ctx.device_id, 'ws-added');
    assert.ok(devices.current(ctx).workspace_ids.includes('ws-added'), '快照授权仍需追加，手机才能看见自己新建的工作区');

    devices.updateGrants(ctx.device_id, ['read.session', 'control.session', 'respond.approval'], ['workspace'], 'all');
    const live = devices.authenticate(devices.refresh(issued.refresh_token).access_token)!;
    const before = devices.current(live).workspace_ids.length;
    devices.addWorkspaceGrant(live.device_id, 'ws-later');
    assert.equal(devices.current(live).workspace_ids.length, before, 'all 设备按注册表现算，写快照只会制造噪音');
    devices.dispose();
    db.close();
});

test('回滚开关关闭时，已存 all 的设备按快照解释（行为回到改造前）', () => {
    const db = new RemoteDatabase(':memory:');
    const devices = new DeviceService(new SqliteDeviceRepository(db), { clock: () => 1000, liveWorkspaceGrants: false });
    const issued = pair(devices);
    const ctx = devices.authenticate(issued.access_token)!;
    devices.updateGrants(ctx.device_id, ['read.session', 'control.session', 'respond.approval'], ['workspace'], 'all');
    const reconnected = devices.authenticate(devices.refresh(issued.refresh_token).access_token)!;
    assert.equal(devices.current(reconnected).workspace_scope, 'selected');
    devices.dispose();
    db.close();
});

test('一次性迁移：预设授权的旧设备补成 all，自定义 scope 保持 selected，且幂等', () => {
    const { devices, db } = setup();
    const repository = new SqliteDeviceRepository(db);
    repository.saveDevice({
        device_id: 'legacy-preset',
        name: 'old phone',
        scopes: ['read.session', 'control.session', 'respond.approval'],
        workspace_ids: ['ws-1'],
        created_at: 1,
        revoked_at: null,
        revision: 1,
    });
    repository.saveDevice({
        device_id: 'legacy-custom',
        name: 'custom phone',
        scopes: ['read.session'],
        workspace_ids: ['ws-1'],
        created_at: 1,
        revoked_at: null,
        revision: 1,
    });

    const migrated = devices.backfillWorkspaceScope(scopes => scopes.length === 3);
    assert.equal(migrated, 2);
    const byId = new Map(devices.list().map(device => [device.device_id, device]));
    assert.equal(byId.get('legacy-preset')?.workspace_scope, 'all');
    assert.equal(byId.get('legacy-custom')?.workspace_scope, 'selected');
    assert.equal(
        devices.backfillWorkspaceScope(scopes => scopes.length === 3),
        0,
        '第二次运行不改任何行'
    );
    devices.dispose();
    db.close();
});
