// 报告存储（文件系统适配器）：目录形状、幂等、续传、校验、原子收尾与保留策略。
//
// 这些断言只碰临时目录，不启动宿主：存储是纯 fs 语义，越早钉住越省事。
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOG_REPORT_SCHEMA, type LogReportManifest } from '../protocol/src/index.ts';
import { createReportStore } from '../src/integrations/fs/report-store.ts';

/** 计算测试内容的 SHA-256 摘要。 */
const sha = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

const workspaces: string[] = [];

/** 每项测试后清理已创建的临时报告目录，包括断言失败的场景。 */
afterEach(async () => {
    for (const dir of workspaces.splice(0)) {
        await rm(dir, { recursive: true, force: true });
    }
});

/** 创建独立报告存储，并登记测试结束时必须清理的目录。 */
async function workspace(): Promise<{ dir: string; store: ReturnType<typeof createReportStore> }> {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-report-store-'));
    workspaces.push(dir);
    return { dir, store: createReportStore(dir) };
}

/** 提供合法报告清单，允许场景调整声明而不绕过真实存储。 */
function manifest(overrides: Partial<LogReportManifest> = {}): LogReportManifest {
    const appText = '{"code":"sync.link"}\n{"code":"sync.stall"}\n';
    return {
        schema: LOG_REPORT_SCHEMA,
        idempotency_key: 'idem-aaaa-bbbb',
        created_at: '2026-11-14T09:00:00.000Z',
        reason: 'sync-lag',
        sections: [{ name: 'app.log', encoding: 'utf8', bytes: Buffer.byteLength(appText), sha256: sha(appText), chunks: 1, lines: 2 }],
        app: { version: '0.6.5+60', protocol: '1.15', platform: 'android', debug: false },
        ...overrides,
    };
}

const APP_TEXT = '{"code":"sync.link"}\n{"code":"sync.stall"}\n';

/** 验证 begin：建目录写 manifest，同一个幂等键返回同一个报告。 */
test('begin：建目录写 manifest，同一个幂等键返回同一个报告', async () => {
    const { dir, store } = await workspace();
    const first = await store.begin('device-a', manifest());
    assert.deepEqual(first.received, []);
    const again = await store.begin('device-a', manifest());
    assert.equal(again.report_id, first.report_id);
    const stored = JSON.parse(await readFile(join(dir, 'reports', first.report_id, 'manifest.json'), 'utf8'));
    assert.equal(stored.report_id, first.report_id);
    assert.equal(stored.committed, undefined);
    const index = JSON.parse(await readFile(join(dir, 'reports', 'index.json'), 'utf8'));
    assert.equal(index.keys[JSON.stringify(['device-a', 'idem-aaaa-bbbb'])], first.report_id);
});

/** 验证 commit：utf8 与 base64 两段都能拼装，字节/sha/路径对得上。 */
test('commit：utf8 与 base64 两段都能拼装，字节/sha/路径对得上', async () => {
    const { dir, store } = await workspace();
    const binary = Buffer.from([0, 1, 2, 250]);
    const two = manifest({
        sections: [
            { name: 'app.log', encoding: 'utf8', bytes: Buffer.byteLength(APP_TEXT), sha256: sha(APP_TEXT), chunks: 1, lines: 2 },
            { name: 'state', encoding: 'base64', bytes: binary.byteLength, sha256: sha(binary), chunks: 1 },
        ],
    });
    const begun = await store.begin('device-a', two);
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    await store.putChunk('device-a', begun.report_id, { section: 'state', index: 0, sha256: sha(binary), base64: binary.toString('base64') });
    const stored = await store.commit('device-a', begun.report_id);
    assert.equal(stored.bytes, Buffer.byteLength(APP_TEXT) + binary.byteLength);
    assert.deepEqual(
        stored.sections.map(section => section.name),
        ['app.log', 'state']
    );
    assert.equal(stored.written_to, join(dir, 'reports', begun.report_id));
    assert.equal(await readFile(join(stored.written_to, 'app.log.jsonl'), 'utf8'), APP_TEXT);
    assert.deepEqual(await readFile(join(stored.written_to, 'state.bin')), binary);
    const summary = await readFile(join(stored.written_to, 'summary.txt'), 'utf8');
    assert.match(summary, /报告 /);
    assert.match(summary, /app\.log/);
    // 提交过再提交：同一结果，不重复写。
    const twice = await store.commit('device-a', begun.report_id);
    assert.deepEqual(twice, stored);
});

/** 验证 续传：同幂等键的 begin 回带已落分片。 */
test('续传：同幂等键的 begin 回带已落分片', async () => {
    const { store } = await workspace();
    const text = 'line-a\nline-b\n';
    const two = manifest({
        sections: [{ name: 'app.log', encoding: 'utf8', bytes: Buffer.byteLength(text), sha256: sha(text), chunks: 2, lines: 2 }],
    });
    const begun = await store.begin('device-a', two);
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha('line-a\n'), text: 'line-a\n' });
    const resumed = await store.begin('device-a', two);
    assert.equal(resumed.report_id, begun.report_id);
    assert.deepEqual(resumed.received, [{ section: 'app.log', index: 0 }]);
});

/** 验证 缺片：commit 报 REPORT_INCOMPLETE，绝不落半成品。 */
test('缺片：commit 报 REPORT_INCOMPLETE，绝不落半成品', async () => {
    const { dir, store } = await workspace();
    const text = 'line-a\nline-b\n';
    const two = manifest({
        sections: [{ name: 'app.log', encoding: 'utf8', bytes: Buffer.byteLength(text), sha256: sha(text), chunks: 2 }],
    });
    const begun = await store.begin('device-a', two);
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha('line-a\n'), text: 'line-a\n' });
    await assert.rejects(() => store.commit('device-a', begun.report_id), { code: 'REPORT_INCOMPLETE' });
    // 没有最终文件、也没有 committed 标记：半成品不会被当成完整报告。
    await assert.rejects(() => stat(join(dir, 'reports', begun.report_id, 'app.log.jsonl')), /ENOENT|no such file/);
    const stored = JSON.parse(await readFile(join(dir, 'reports', begun.report_id, 'manifest.json'), 'utf8'));
    assert.notEqual(stored.committed, true);
    const again = await store.begin('device-a', two);
    assert.equal(again.report_id, begun.report_id, '缺片后重试必须仍指向同一份报告');
});

/** 验证 分片校验：内容与声明不符报冲突；同 index 不同 sha 也算冲突。 */
test('分片校验：内容与声明不符报冲突；同 index 不同 sha 也算冲突', async () => {
    const { store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    await assert.rejects(() => store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha('别的'), text: APP_TEXT }), {
        code: 'REPORT_CONFLICT',
    });
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    // 同 sha 重发幂等。
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    await assert.rejects(() => store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha('x'), text: 'x' }), {
        code: 'REPORT_CONFLICT',
    });
});

/** 验证 全文校验：拼起来与 manifest 的 sha/字节不符报冲突。 */
test('全文校验：拼起来与 manifest 的 sha/字节不符报冲突', async () => {
    const { store } = await workspace();
    const lied = manifest({
        sections: [{ name: 'app.log', encoding: 'utf8', bytes: Buffer.byteLength(APP_TEXT), sha256: sha('不是这个内容'), chunks: 1 }],
    });
    const begun = await store.begin('device-a', lied);
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    await assert.rejects(() => store.commit('device-a', begun.report_id), { code: 'REPORT_CONFLICT' });

    const wrongBytes = manifest({
        idempotency_key: 'idem-wrong-bytes',
        sections: [{ name: 'app.log', encoding: 'utf8', bytes: 5, sha256: sha(APP_TEXT), chunks: 1 }],
    });
    const second = await store.begin('device-a', wrongBytes);
    await assert.rejects(store.putChunk('device-a', second.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT }), {
        code: 'REPORT_CONFLICT',
    });
});

/** 验证 abort：删干净且幂等；未知报告与畸形 id 分别报 NOT_FOUND / INVALID_REQUEST。 */
test('abort：删干净且幂等；未知报告与畸形 id 分别报 NOT_FOUND / INVALID_REQUEST', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    await store.abort('device-a', begun.report_id);
    await assert.rejects(() => stat(join(dir, 'reports', begun.report_id)), /ENOENT|no such file/);
    await store.abort('device-a', begun.report_id);
    // 已 abort 的报告再 commit：当作不存在。
    await assert.rejects(() => store.commit('device-a', begun.report_id), { code: 'REPORT_NOT_FOUND' });
    await assert.rejects(() => store.putChunk('device-a', '../escape', { section: 'app.log', index: 0, sha256: sha('x'), text: 'x' }), {
        code: 'INVALID_REQUEST',
    });
    await assert.rejects(() => store.commit('device-a', '不存在的报告'), { code: 'INVALID_REQUEST' });
});

/** 验证 分区名是存储自己的第二道防线（绕过协议直接调）。 */
test('分区名是存储自己的第二道防线（绕过协议直接调）', async () => {
    const { store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    for (const section of ['../x', 'App.log', 'a/b', '']) {
        await assert.rejects(
            () => store.putChunk('device-a', begun.report_id, { section, index: 0, sha256: sha('x'), text: 'x' }),
            { code: 'INVALID_REQUEST' },
            `分区名 ${section} 必须被拒`
        );
    }
    // manifest 里没有的段名也不接受。
    await assert.rejects(() => store.putChunk('device-a', begun.report_id, { section: 'host.log', index: 0, sha256: sha('x'), text: 'x' }), {
        code: 'INVALID_REQUEST',
    });
});

/** 验证 没有日志目录时一律 REPORT_UNAVAILABLE（不静默丢报告）。 */
test('没有日志目录时一律 REPORT_UNAVAILABLE（不静默丢报告）', async () => {
    const store = createReportStore(undefined);
    await assert.rejects(() => store.begin('device-a', manifest()), { code: 'REPORT_UNAVAILABLE' });
    await assert.rejects(() => store.commit('device-a', 'r'), { code: 'REPORT_UNAVAILABLE' });
    assert.deepEqual(await store.prune(), { removed: 0, remaining: 0 });
});

/** 验证 保留策略：超过份数从最旧开始删，索引一并清掉。 */
test('保留策略：超过份数从最旧开始删，索引一并清掉', async () => {
    const { dir, store } = await workspace();
    const ids: string[] = [];
    for (let index = 0; index < 22; index++) {
        const at = new Date(Date.UTC(2026, 10, 14, 0, index)).toISOString();
        const begun = await store.begin('device-a', manifest({ idempotency_key: `idem-${String(index).padStart(4, '0')}`, created_at: at }));
        await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
        await store.commit('device-a', begun.report_id);
        ids.push(begun.report_id);
    }
    const pruned = await store.prune();
    assert.equal(pruned.removed, 2);
    assert.equal(pruned.remaining, 20);
    const left = (await readdir(join(dir, 'reports'))).filter(name => name !== 'index.json');
    assert.equal(left.length, 20);
    assert.ok(!left.includes(ids[0]!), '最旧的两份应被删掉');
    assert.ok(left.includes(ids.at(-1)!), '最新的必须留着');
    const index = JSON.parse(await readFile(join(dir, 'reports', 'index.json'), 'utf8'));
    assert.equal(index.keys[JSON.stringify(['device-a', 'idem-0000'])], undefined);
    assert.ok(index.keys[JSON.stringify(['device-a', 'idem-0021'])] !== undefined);
});

/** 验证 保留策略：进行中的报告不参与裁剪。 */
test('保留策略：进行中的报告不参与裁剪', async () => {
    const { dir, store } = await workspace();
    const inflight = await store.begin('device-a', manifest({ idempotency_key: 'idem-inflight' }));
    await store.putChunk('device-a', inflight.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    const pruned = await store.prune();
    assert.equal(pruned.removed, 0);
    assert.ok((await readdir(join(dir, 'reports'))).includes(inflight.report_id));
});

/** 验证 宿主补进的段：与手机声明的段一起落盘，重名一律拒。 */
test('宿主补进的段：与手机声明的段一起落盘，重名一律拒', async () => {
    const { store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    const hostLog = '{"code":"rpc.served","side":"host"}\n';
    const stored = await store.commit('device-a', begun.report_id, {
        appendices: [{ name: 'host.log', content: Buffer.from(hostLog, 'utf8') }],
    });
    assert.deepEqual(
        stored.sections.map(section => section.name),
        ['app.log', 'host.log']
    );
    assert.equal(stored.bytes, Buffer.byteLength(APP_TEXT) + Buffer.byteLength(hostLog));
    assert.equal(await readFile(join(stored.written_to, 'host.log.jsonl'), 'utf8'), hostLog);
    const summary = await readFile(join(stored.written_to, 'summary.txt'), 'utf8');
    assert.match(summary, /host\.log.*宿主补进/s);

    // 与手机声明的段重名：拒绝，而不是覆盖用户数据。
    const second = await store.begin('device-a', manifest({ idempotency_key: 'idem-second' }));
    await store.putChunk('device-a', second.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    await assert.rejects(() => store.commit('device-a', second.report_id, { appendices: [{ name: 'app.log', content: Buffer.from('x') }] }), {
        code: 'INVALID_REQUEST',
    });
    await assert.rejects(() => store.commit('device-a', second.report_id, { appendices: [{ name: '../evil', content: Buffer.from('x') }] }), {
        code: 'INVALID_REQUEST',
    });
});

/** 验证 索引损坏时能自我修复（目录才是事实来源）。 */
test('索引损坏时能自我修复（目录才是事实来源）', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    await writeFile(join(dir, 'reports', 'index.json'), '这不是 JSON', 'utf8');
    const again = await store.begin('device-a', manifest());
    assert.notEqual(again.report_id, begun.report_id, '索引坏掉后无法去重，只能当新报告继续');
    // 但旧目录仍在，用户的数据没丢。
    await assert.doesNotReject(() => stat(join(dir, 'reports', begun.report_id)));
});

/** 读取目录结构与文件字节，检查拒绝请求没有留下任何落盘副作用。 */
async function directorySnapshot(dir: string): Promise<Record<string, string>> {
    const snapshot: Record<string, string> = {};
    /** 递归记录目录和文件，保持空目录也参与变更比较。 */
    async function visit(relative: string): Promise<void> {
        const entries = await readdir(join(dir, relative), { withFileTypes: true });
        entries.sort(/** 使快照与文件系统枚举顺序无关。 */ (left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
            const path = join(relative, entry.name);
            if (entry.isDirectory()) {
                snapshot[path] = 'directory';
                await visit(path);
            } else {
                snapshot[path] = (await readFile(join(dir, path))).toString('base64');
            }
        }
    }
    await visit('');
    return snapshot;
}

/** 修改磁盘清单来模拟历史数据或损坏；调用方重新创建存储以避开内存缓存。 */
async function rewriteManifest(dir: string, reportId: string, owner: string | undefined): Promise<void> {
    const path = join(dir, 'reports', reportId, 'manifest.json');
    const stored = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    if (owner === undefined) {
        delete stored.owner_device_id;
    } else {
        stored.owner_device_id = owner;
    }
    await writeFile(path, JSON.stringify(stored), 'utf8');
}

/** 同设备并发 begin 必须在同一幂等身份下创建唯一报告。 */
test('设备幂等：同设备并发 begin 返回同一报告', async () => {
    const { dir, store } = await workspace();
    const results = await Promise.all([store.begin('device-a', manifest()), store.begin('device-a', manifest()), store.begin('device-a', manifest())]);
    assert.equal(new Set(results.map(/** 提取并发 begin 实际返回的报告身份。 */ result => result.report_id)).size, 1);
    assert.equal((await readdir(join(dir, 'reports'))).length, 2);
});

/** 不同设备的相同客户端幂等键必须分配不同报告并各自支持重启续传。 */
test('设备幂等：相同键跨设备隔离，重建存储后各自续传', async () => {
    const { dir, store } = await workspace();
    const first = await store.begin('device-a', manifest());
    const second = await store.begin('device-b', manifest());
    assert.notEqual(first.report_id, second.report_id);
    await store.putChunk('device-a', first.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });

    const restarted = createReportStore(dir);
    const resumedA = await restarted.begin('device-a', manifest());
    const resumedB = await restarted.begin('device-b', manifest());
    assert.equal(resumedA.report_id, first.report_id);
    assert.deepEqual(resumedA.received, [{ section: 'app.log', index: 0 }]);
    assert.equal(resumedB.report_id, second.report_id);
    assert.deepEqual(resumedB.received, []);
    const index = JSON.parse(await readFile(join(dir, 'reports', 'index.json'), 'utf8'));
    assert.equal(index.keys[JSON.stringify(['device-a', manifest().idempotency_key])], first.report_id);
    assert.equal(index.keys[JSON.stringify(['device-b', manifest().idempotency_key])], second.report_id);
});

for (const committed of [false, true]) {
    /** 知道报告 ID 也不授予读、写、提交或删除权限，拒绝必须保持落盘数据不变。 */
    test(`设备归属：拒绝其他设备操作${committed ? '完成态' : '进行态'}报告且磁盘不变`, async () => {
        const { dir, store } = await workspace();
        const begun = await store.begin('device-a', manifest());
        await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
        if (committed) {
            await store.commit('device-a', begun.report_id);
        }
        const before = await directorySnapshot(dir);
        await assert.rejects(store.manifest('device-b', begun.report_id), { code: 'FORBIDDEN' });
        assert.deepEqual(await directorySnapshot(dir), before);
        await assert.rejects(store.putChunk('device-b', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT }), {
            code: 'FORBIDDEN',
        });
        assert.deepEqual(await directorySnapshot(dir), before);
        await assert.rejects(store.commit('device-b', begun.report_id), { code: 'FORBIDDEN' });
        assert.deepEqual(await directorySnapshot(dir), before);
        await assert.rejects(store.abort('device-b', begun.report_id), { code: 'FORBIDDEN' });
        assert.deepEqual(await directorySnapshot(dir), before);
        assert.equal((await store.manifest('device-a', begun.report_id)).idempotency_key, manifest().idempotency_key);
    });
}

/** 历史无归属报告不会被猜测为当前设备所有，所有按 ID 操作均拒绝。 */
test('历史报告：无归属清单不可读取、写片、提交或取消', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    await rewriteManifest(dir, begun.report_id, undefined);
    const restarted = createReportStore(dir);
    const before = await directorySnapshot(dir);
    await assert.rejects(restarted.manifest('device-a', begun.report_id), { code: 'FORBIDDEN' });
    await assert.rejects(restarted.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT }), {
        code: 'FORBIDDEN',
    });
    await assert.rejects(restarted.commit('device-a', begun.report_id), { code: 'FORBIDDEN' });
    await assert.rejects(restarted.abort('device-a', begun.report_id), { code: 'FORBIDDEN' });
    assert.deepEqual(await directorySnapshot(dir), before);
});

/** 客户端即使携带同名字段也不能指定报告归属。 */
test('设备归属：客户端声明的所有者被服务端身份覆盖', async () => {
    const { dir, store } = await workspace();
    const spoofed = { ...manifest(), owner_device_id: 'device-b' };
    const begun = await store.begin('device-a', spoofed);
    const stored = JSON.parse(await readFile(join(dir, 'reports', begun.report_id, 'manifest.json'), 'utf8'));
    assert.equal(stored.owner_device_id, 'device-a');
    await assert.doesNotReject(store.manifest('device-a', begun.report_id));
    await assert.rejects(store.manifest('device-b', begun.report_id), { code: 'FORBIDDEN' });
});

for (const owner of ['device-b', undefined]) {
    /** 复合索引引用归属不正确的清单时必须拒绝，不能吞掉错误另建报告。 */
    test(`设备幂等：索引指向${owner === undefined ? '无归属' : '其他设备'}报告时禁止重建`, async () => {
        const { dir, store } = await workspace();
        const begun = await store.begin('device-a', manifest());
        await rewriteManifest(dir, begun.report_id, owner);
        const restarted = createReportStore(dir);
        const before = await directorySnapshot(dir);
        await assert.rejects(restarted.begin('device-a', manifest()), { code: 'FORBIDDEN' });
        assert.deepEqual(await directorySnapshot(dir), before);
    });
}

/** 损坏的清单属于不可用报告，不能作为已删除报告静默重建。 */
test('设备幂等：索引目标清单损坏报 REPORT_UNAVAILABLE 且不重建', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    await writeFile(join(dir, 'reports', begun.report_id, 'manifest.json'), 'not JSON', 'utf8');
    const restarted = createReportStore(dir);
    const before = await directorySnapshot(dir);
    await assert.rejects(restarted.begin('device-a', manifest()), { code: 'REPORT_UNAVAILABLE' });
    assert.deepEqual(await directorySnapshot(dir), before);
});

/** 非缺失文件系统错误不能被误判为不存在并重建报告。 */
test('设备幂等：清单路径不可读取时报 REPORT_UNAVAILABLE 且不重建', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    const path = join(dir, 'reports', begun.report_id, 'manifest.json');
    await rm(path);
    await mkdir(path);
    const restarted = createReportStore(dir);
    const before = await directorySnapshot(dir);
    await assert.rejects(restarted.begin('device-a', manifest()), { code: 'REPORT_UNAVAILABLE' });
    assert.deepEqual(await directorySnapshot(dir), before);
});

for (const target of ['../escape', 42]) {
    /** 合法索引容器中的畸形目标必须显式拒绝，保留数据以便维护者处理。 */
    test(`设备幂等：复合索引目标 ${String(target)} 畸形时报 REPORT_UNAVAILABLE`, async () => {
        const { dir, store } = await workspace();
        await store.begin('device-a', manifest());
        await writeFile(
            join(dir, 'reports', 'index.json'),
            JSON.stringify({
                version: 1,
                keys: { [JSON.stringify(['device-a', manifest().idempotency_key])]: target },
            }),
            'utf8'
        );
        const restarted = createReportStore(dir);
        const before = await directorySnapshot(dir);
        await assert.rejects(restarted.begin('device-a', manifest()), { code: 'REPORT_UNAVAILABLE' });
        assert.deepEqual(await directorySnapshot(dir), before);
    });
}

/** 索引目标真实被删除时允许继续创建报告，恢复原有缺失目标语义。 */
test('设备幂等：索引目标报告确实不存在时允许重建', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    await rm(join(dir, 'reports', begun.report_id), { recursive: true });
    const restarted = createReportStore(dir);
    const again = await restarted.begin('device-a', manifest());
    assert.notEqual(again.report_id, begun.report_id);
    assert.deepEqual(again.received, []);
    const index = JSON.parse(await readFile(join(dir, 'reports', 'index.json'), 'utf8'));
    assert.equal(index.keys[JSON.stringify(['device-a', manifest().idempotency_key])], again.report_id);
});

/** 老版本全局索引不用于推断归属，升级 begin 创建独立报告并保留历史目录。 */
test('旧索引升级：全局键与无归属报告保留，新请求创建设备独立报告', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    await rewriteManifest(dir, begun.report_id, undefined);
    await writeFile(join(dir, 'reports', 'index.json'), JSON.stringify({ version: 1, keys: { [manifest().idempotency_key]: begun.report_id } }), 'utf8');
    const historical = await directorySnapshot(join(dir, 'reports', begun.report_id));
    const restarted = createReportStore(dir);
    const again = await restarted.begin('device-a', manifest());
    assert.notEqual(again.report_id, begun.report_id);
    assert.deepEqual(again.received, []);
    assert.deepEqual(await directorySnapshot(join(dir, 'reports', begun.report_id)), historical);
    const index = JSON.parse(await readFile(join(dir, 'reports', 'index.json'), 'utf8'));
    assert.equal(index.keys[manifest().idempotency_key], begun.report_id);
    assert.equal(index.keys[JSON.stringify(['device-a', manifest().idempotency_key])], again.report_id);
    await assert.rejects(restarted.manifest('device-a', begun.report_id), { code: 'FORBIDDEN' });
});

/** 为 TTL 测试提供可推进的服务器时钟，不采用客户端 created_at。 */
function clockStore(dir: string, clock: { value: number }): ReturnType<typeof createReportStore> {
    return createReportStore(dir, {
        /** 每次读取当前测试时刻，允许精确命中 TTL 边界。 */
        now: () => clock.value,
    });
}

/** 创建只声明字节预算的报告，避免大体积测试必须上传整个预算。 */
function budgetManifest(key: string, bytes: number): LogReportManifest {
    return manifest({
        idempotency_key: `budget-${key}`,
        sections: [{ name: 'app.log', encoding: 'utf8', bytes, sha256: sha('budget'), chunks: 1 }],
    });
}

/** 并发新键最多占两个设备槽；旧键续传优先于限流，取消后释放槽。 */
test('T04 配额：同设备并发最多两份，幂等续传不占槽且取消释放槽', async () => {
    const { store } = await workspace();
    const results = await Promise.allSettled([
        store.begin('device-a', manifest({ idempotency_key: 'quota-key-a' })),
        store.begin('device-a', manifest({ idempotency_key: 'quota-key-b' })),
        store.begin('device-a', manifest({ idempotency_key: 'quota-key-c' })),
    ]);
    const accepted = results.filter(/** 只保留实际获得槽位的 begin。 */ result => result.status === 'fulfilled');
    const denied = results.filter(/** 收集被配额拒绝的并发请求。 */ result => result.status === 'rejected');
    assert.equal(accepted.length, 2);
    assert.equal(denied.length, 1);
    assert.equal(denied[0]!.reason.code, 'RATE_LIMITED');
    const first = await store.begin('device-a', manifest({ idempotency_key: 'quota-key-a' }));
    assert.equal(first.report_id, accepted[0]!.value.report_id);
    await store.abort('device-a', first.report_id);
    await store.begin('device-a', manifest({ idempotency_key: 'quota-key-d' }));
});

/** 16 MiB 按声明保留，边界可用；跨设备共享预算且重启后仍受约束。 */
test('T04 配额：全局声明预算恰好16MiB，重启重建且取消释放字节', async () => {
    const { dir, store } = await workspace();
    const first = await store.begin('device-a', budgetManifest('budget-a', 8 * 1024 * 1024));
    await store.begin('device-b', budgetManifest('budget-b', 8 * 1024 * 1024));
    const restarted = createReportStore(dir);
    await assert.rejects(restarted.begin('device-c', budgetManifest('budget-c', 1)), { code: 'PAYLOAD_TOO_LARGE' });
    assert.equal((await restarted.begin('device-a', budgetManifest('budget-a', 8 * 1024 * 1024))).report_id, first.report_id);
    await restarted.abort('device-a', first.report_id);
    await restarted.begin('device-c', budgetManifest('budget-c', 8 * 1024 * 1024));
});

/** 同 sha 重传只保留一份分片，声明已满时仍能上传并提交以释放活动预算。 */
test('T04 配额：上传和重传不重复计费，提交释放活动预算', async () => {
    const { dir, store } = await workspace();
    const first = await store.begin('device-a', manifest());
    await store.begin('device-b', budgetManifest('budget-b', 8 * 1024 * 1024));
    await store.begin('device-c', budgetManifest('budget-c', 8 * 1024 * 1024 - Buffer.byteLength(APP_TEXT)));
    await store.putChunk('device-a', first.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    await store.putChunk('device-a', first.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    assert.equal((await readdir(join(dir, 'reports', first.report_id, '.tmp'))).length, 1);
    await store.commit('device-a', first.report_id);
    await store.begin('device-d', budgetManifest('budget-d', Buffer.byteLength(APP_TEXT)));
    await assert.rejects(store.begin('device-e', budgetManifest('budget-e', 1)), { code: 'PAYLOAD_TOO_LARGE' });
});

/** TTL 固定于服务器接收时刻；重传、续传和客户端时间不能刷新到期日。 */
test('T04 TTL：24小时前可续传，精确到期失效并允许同键新建', async () => {
    const { dir } = await workspace();
    const clock = { value: Date.UTC(2026, 10, 17) };
    const store = clockStore(dir, clock);
    const first = await store.begin('device-a', manifest({ created_at: '2099-01-01T00:00:00.000Z' }));
    clock.value += 24 * 60 * 60 * 1000 - 1;
    await store.putChunk('device-a', first.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    assert.equal((await store.begin('device-a', manifest())).report_id, first.report_id);
    clock.value++;
    await assert.rejects(store.manifest('device-a', first.report_id), { code: 'REPORT_NOT_FOUND' });
    await assert.rejects(store.commit('device-a', first.report_id), { code: 'REPORT_NOT_FOUND' });
    await assert.rejects(store.putChunk('device-a', first.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT }), {
        code: 'REPORT_NOT_FOUND',
    });
    await store.abort('device-a', first.report_id);
    await store.abort('device-a', first.report_id);
    assert.notEqual((await store.begin('device-a', manifest())).report_id, first.report_id);
});

/** 外设备操作过期报告仍先验证归属，不能触发清理或修改索引。 */
test('T04 TTL：外设备访问过期报告仍FORBIDDEN且磁盘完全不变', async () => {
    const { dir } = await workspace();
    const clock = { value: Date.UTC(2026, 10, 17) };
    const store = clockStore(dir, clock);
    const first = await store.begin('device-a', manifest());
    clock.value += 24 * 60 * 60 * 1000;
    const before = await directorySnapshot(dir);
    await assert.rejects(store.manifest('device-b', first.report_id), { code: 'FORBIDDEN' });
    await assert.rejects(store.putChunk('device-b', first.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT }), {
        code: 'FORBIDDEN',
    });
    await assert.rejects(store.commit('device-b', first.report_id), { code: 'FORBIDDEN' });
    await assert.rejects(store.abort('device-b', first.report_id), { code: 'FORBIDDEN' });
    assert.deepEqual(await directorySnapshot(dir), before);
});

/** 重启和周期清理使用相同 TTL，不让过期活动报告永久占用设备槽和预算。 */
test('T04 TTL：重启后prune回收过期活动报告并保留刚创建报告', async () => {
    const { dir } = await workspace();
    const clock = { value: Date.UTC(2026, 10, 17) };
    const store = clockStore(dir, clock);
    const old = await store.begin('device-a', budgetManifest('old', 8 * 1024 * 1024));
    clock.value += 24 * 60 * 60 * 1000 - 1;
    const fresh = await store.begin('device-a', budgetManifest('fresh', 8 * 1024 * 1024));
    clock.value++;
    const restarted = clockStore(dir, clock);
    await restarted.prune();
    await assert.rejects(stat(join(dir, 'reports', old.report_id)), { code: 'ENOENT' });
    await assert.doesNotReject(stat(join(dir, 'reports', fresh.report_id)));
    await restarted.begin('device-a', budgetManifest('replacement', 8 * 1024 * 1024));
});

/** 所有段先校验再发布，第二段摘要错误不能留下第一段最终文件。 */
test('T04 原子预检：后一段sha错误时没有任何最终文件', async () => {
    const { dir, store } = await workspace();
    const first = await store.begin(
        'device-a',
        manifest({
            sections: [
                { name: 'app.log', encoding: 'utf8', bytes: 1, sha256: sha('a'), chunks: 1 },
                { name: 'state', encoding: 'utf8', bytes: 1, sha256: sha('wrong'), chunks: 1 },
            ],
        })
    );
    await store.putChunk('device-a', first.report_id, { section: 'app.log', index: 0, sha256: sha('a'), text: 'a' });
    await store.putChunk('device-a', first.report_id, { section: 'state', index: 0, sha256: sha('b'), text: 'b' });
    await assert.rejects(store.commit('device-a', first.report_id), { code: 'REPORT_CONFLICT' });
    assert.deepEqual((await readdir(join(dir, 'reports', first.report_id))).sort(), ['.tmp', 'manifest.json']);
});

/** 附录名称和累计大小必须先验证，拒绝时用户段也不能提前发布。 */
test('T04 原子预检：附录重复和累计超过4MiB不发布用户段', async () => {
    const { dir, store } = await workspace();
    const first = await store.begin('device-a', manifest());
    await store.putChunk('device-a', first.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    await assert.rejects(
        store.commit('device-a', first.report_id, {
            appendices: [
                { name: 'host.log', content: Buffer.from('a') },
                { name: 'host.log', content: Buffer.from('b') },
            ],
        }),
        { code: 'INVALID_REQUEST' }
    );
    assert.deepEqual((await readdir(join(dir, 'reports', first.report_id))).sort(), ['.tmp', 'manifest.json']);
    await assert.rejects(
        store.commit('device-a', first.report_id, {
            appendices: [
                { name: 'host.log', content: Buffer.alloc(2 * 1024 * 1024) },
                { name: 'host.extra', content: Buffer.alloc(2 * 1024 * 1024 + 1) },
            ],
        }),
        { code: 'PAYLOAD_TOO_LARGE' }
    );
    assert.deepEqual((await readdir(join(dir, 'reports', first.report_id))).sort(), ['.tmp', 'manifest.json']);
    await store.commit('device-a', first.report_id, { appendices: [{ name: 'host.log', content: Buffer.alloc(4 * 1024 * 1024) }] });
});

/** 通过真实65份报告触发LRU淘汰，被淘汰清单损坏后必须重新读盘报错。 */
test('T04 缓存：65份不同设备报告淘汰旧清单，损坏必须读盘发现', async () => {
    const { dir, store } = await workspace();
    const first = await store.begin('device-0', manifest());
    for (let index = 1; index <= 64; index++) {
        await store.begin(`device-${index}`, manifest());
    }
    await writeFile(join(dir, 'reports', first.report_id, 'manifest.json'), 'corrupt', 'utf8');
    await assert.rejects(store.manifest('device-0', first.report_id), { code: 'REPORT_UNAVAILABLE' });
});

/** 正常淘汰不会丢续传事实，分片由磁盘恢复而不依赖缓存存活。 */
test('T04 缓存：淘汰的有效清单仍可从磁盘恢复分片续传', async () => {
    const { store } = await workspace();
    const first = await store.begin('device-0', manifest());
    await store.putChunk('device-0', first.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    for (let index = 1; index <= 64; index++) {
        await store.begin(`device-${index}`, manifest());
    }
    const resumed = await store.begin('device-0', manifest());
    assert.equal(resumed.report_id, first.report_id);
    assert.deepEqual(resumed.received, [{ section: 'app.log', index: 0 }]);
});

/** 新鲜孤儿目录的真实字节计入活动预算，不能通过缺少清单逃过全局上限。 */
test('T04 恢复：新鲜孤儿目录16MiB占满活动预算', async () => {
    const { dir } = await workspace();
    const orphan = join(dir, 'reports', 'orphan-fresh', '.tmp');
    await mkdir(orphan, { recursive: true });
    await writeFile(join(orphan, 'upload.part'), Buffer.alloc(16 * 1024 * 1024));
    const restarted = createReportStore(dir);
    await restarted.prune();
    await assert.rejects(restarted.begin('device-a', budgetManifest('fresh-budget', 1)), { code: 'PAYLOAD_TOO_LARGE' });
    assert.equal((await stat(join(orphan, 'upload.part'))).size, 16 * 1024 * 1024);
});

/** 有最终数据的无归属历史报告不能过期删除，真实磁盘数据仍占活动预算。 */
test('T04 恢复：历史无归属最终数据保留且计入预算', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    await rewriteManifest(dir, begun.report_id, undefined);
    await writeFile(join(dir, 'reports', begun.report_id, 'host.log.jsonl'), Buffer.alloc(16 * 1024 * 1024));
    const clock = { value: Date.UTC(2099, 0, 1) };
    const restarted = clockStore(dir, clock);
    const before = await directorySnapshot(join(dir, 'reports', begun.report_id));
    await restarted.prune();
    assert.deepEqual(await directorySnapshot(join(dir, 'reports', begun.report_id)), before);
    await assert.rejects(restarted.begin('device-b', budgetManifest('legacy-budget', 1)), { code: 'PAYLOAD_TOO_LARGE' });
});

/** 磁盘遗留的超声明分片按实际字节恢复计费，不只相信手机声明。 */
test('T04 恢复：已有分片实际字节大于声明时采用实际占用', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', budgetManifest('actual-parts', 1));
    const parts = join(dir, 'reports', begun.report_id, '.tmp');
    await mkdir(parts);
    await writeFile(join(parts, `app.log.0.${sha('old')}.part`), Buffer.alloc(16 * 1024 * 1024));
    const restarted = createReportStore(dir);
    await assert.rejects(restarted.begin('device-b', budgetManifest('actual-over', 1)), { code: 'PAYLOAD_TOO_LARGE' });
    await restarted.abort('device-a', begun.report_id);
    await restarted.begin('device-b', budgetManifest('actual-over', 1));
});

/** 失败拼装遗留暂存是声明之外的真实额外占用，重启不能忘记它。 */
test('T04 恢复：失败拼装暂存字节额外计费并在取消后释放', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', budgetManifest('staging', 8 * 1024 * 1024));
    await writeFile(join(dir, 'reports', begun.report_id, 'app.log.jsonl.tmp'), Buffer.alloc(8 * 1024 * 1024));
    const restarted = createReportStore(dir);
    await assert.rejects(restarted.begin('device-b', budgetManifest('staging-over', 1)), { code: 'PAYLOAD_TOO_LARGE' });
    await restarted.abort('device-a', begun.report_id);
    await restarted.begin('device-b', budgetManifest('staging-over', 8 * 1024 * 1024));
});

/** 已完成可信报告不受活动TTL影响，prune负责清理残留分片与拼装暂存。 */
test('T04 保留：完成报告跨TTL保留并清理残留tmp文件', async () => {
    const { dir } = await workspace();
    const clock = { value: Date.UTC(2026, 10, 17) };
    const store = clockStore(dir, clock);
    const begun = await store.begin('device-a', manifest());
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    const receipt = await store.commit('device-a', begun.report_id);
    const parts = join(dir, 'reports', begun.report_id, '.tmp');
    await mkdir(parts);
    await writeFile(join(parts, 'residual.part'), 'residual');
    const staging = join(dir, 'reports', begun.report_id, 'host.log.jsonl.tmp');
    await writeFile(staging, 'residual');
    clock.value += 24 * 60 * 60 * 1000;
    await store.prune();
    assert.deepEqual(await store.commit('device-a', begun.report_id), receipt);
    await assert.rejects(stat(parts), { code: 'ENOENT' });
    await assert.rejects(stat(staging), { code: 'ENOENT' });
});

/** 无完成态文件的孤儿仅在最新修改时间满24h后回收，目录旧但分片新时保留。 */
test('T04 恢复：孤儿过期依据最新mtime，最终数据孤儿永久保护', async () => {
    const { dir } = await workspace();
    const clock = { value: Date.UTC(2026, 10, 17) };
    const old = new Date(clock.value - 24 * 60 * 60 * 1000);
    const fresh = new Date(clock.value - 1);
    const expired = join(dir, 'reports', 'orphan-old');
    const uploading = join(dir, 'reports', 'orphan-uploading');
    const protectedDir = join(dir, 'reports', 'orphan-complete');
    for (const path of [expired, uploading, protectedDir]) {
        await mkdir(path, { recursive: true });
    }
    await writeFile(join(expired, 'part.tmp'), 'old');
    await utimes(join(expired, 'part.tmp'), old, old);
    await utimes(expired, old, old);
    await writeFile(join(uploading, 'part.tmp'), 'fresh');
    await utimes(join(uploading, 'part.tmp'), fresh, fresh);
    await utimes(uploading, old, old);
    await writeFile(join(protectedDir, 'app.log.jsonl'), 'completed data');
    await utimes(join(protectedDir, 'app.log.jsonl'), old, old);
    await utimes(protectedDir, old, old);
    const store = clockStore(dir, clock);
    await store.prune();
    await assert.rejects(stat(expired), { code: 'ENOENT' });
    assert.equal(await readFile(join(uploading, 'part.tmp'), 'utf8'), 'fresh');
    assert.equal(await readFile(join(protectedDir, 'app.log.jsonl'), 'utf8'), 'completed data');
});

/** 完成标记缺少可信收据时不能当普通过期上传删除，也不能绕过活动预算。 */
test('T04 恢复：完成标记与收据不一致的报告保护并计费', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', budgetManifest('mismatched', 8 * 1024 * 1024));
    const path = join(dir, 'reports', begun.report_id, 'manifest.json');
    const stored = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    stored.committed = true;
    await writeFile(path, JSON.stringify(stored), 'utf8');
    const clock = { value: Date.UTC(2099, 0, 1) };
    const restarted = clockStore(dir, clock);
    const before = await directorySnapshot(join(dir, 'reports', begun.report_id));
    await restarted.prune();
    assert.deepEqual(await directorySnapshot(join(dir, 'reports', begun.report_id)), before);
    await restarted.begin('device-b', budgetManifest('second-budget', 8 * 1024 * 1024));
    await assert.rejects(restarted.begin('device-c', budgetManifest('third-budget', 1)), { code: 'PAYLOAD_TOO_LARGE' });
});

/** 分区字节限制按累计分片校验，拒绝第二片后磁盘必须保留第一片且无新数据。 */
test('T04 分片：累计实际字节超过段声明在putChunk提前拒绝', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', manifest({ sections: [{ name: 'app.log', encoding: 'utf8', bytes: 3, sha256: sha('abc'), chunks: 2 }] }));
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha('ab'), text: 'ab' });
    const before = await directorySnapshot(dir);
    await assert.rejects(store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 1, sha256: sha('cd'), text: 'cd' }), {
        code: 'REPORT_CONFLICT',
    });
    assert.deepEqual(await directorySnapshot(dir), before);
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 1, sha256: sha('c'), text: 'c' });
    await store.commit('device-a', begun.report_id);
});

/** 分片目录为指向外部目录的链接时拒绝操作，外部内容不得被读取修改或清理。 */
test('T04 文件边界：拒绝分片目录符号链接且保留链接目标', async () => {
    const { dir, store } = await workspace();
    const { dir: outside } = await workspace();
    await writeFile(join(outside, 'sentinel.txt'), 'keep external data');
    const begun = await store.begin('device-a', manifest());
    const link = join(dir, 'reports', begun.report_id, '.tmp');
    await symlink(outside, link, 'junction');
    const before = await directorySnapshot(outside);
    await assert.rejects(store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT }), {
        code: 'REPORT_UNAVAILABLE',
    });
    assert.deepEqual(await directorySnapshot(outside), before);
    await assert.rejects(store.commit('device-a', begun.report_id), { code: 'REPORT_UNAVAILABLE' });
    assert.deepEqual(await directorySnapshot(outside), before);
    await assert.rejects(store.prune(), { code: 'REPORT_UNAVAILABLE' });
    assert.deepEqual(await directorySnapshot(outside), before);
});

/** 设备槽位不足时不得顺带清理其他设备的过期目录或改写索引。 */
test('T04 拒绝原子性：设备槽位超限保持无关过期报告磁盘不变', async () => {
    const { dir } = await workspace();
    const clock = { value: Date.UTC(2026, 10, 17) };
    const store = clockStore(dir, clock);
    await store.begin('expired-device', manifest());
    clock.value += 24 * 60 * 60 * 1000;
    await store.begin('device-a', manifest({ idempotency_key: 'active-first' }));
    await store.begin('device-a', manifest({ idempotency_key: 'active-second' }));
    // 新建有效报告可能已清理过期目录，因此重新放回独立过期数据以验证失败请求本身。
    const expired = join(dir, 'reports', 'unrelated-expired');
    await mkdir(expired);
    await writeFile(join(expired, 'part.tmp'), 'old');
    const at = new Date(clock.value - 24 * 60 * 60 * 1000);
    await utimes(join(expired, 'part.tmp'), at, at);
    await utimes(expired, at, at);
    const before = await directorySnapshot(dir);
    await assert.rejects(store.begin('device-a', manifest({ idempotency_key: 'active-third' })), { code: 'RATE_LIMITED' });
    assert.deepEqual(await directorySnapshot(dir), before);
});

/** 全局字节超限时必须在任何过期清理和索引变更前拒绝。 */
test('T04 拒绝原子性：全局预算超限保持无关过期报告磁盘不变', async () => {
    const { dir } = await workspace();
    const clock = { value: Date.UTC(2026, 10, 17) };
    const store = clockStore(dir, clock);
    await store.begin('device-a', budgetManifest('budget-first', 8 * 1024 * 1024));
    await store.begin('device-b', budgetManifest('budget-second', 8 * 1024 * 1024));
    const expired = join(dir, 'reports', 'unrelated-expired');
    await mkdir(expired);
    await writeFile(join(expired, 'part.tmp'), 'old');
    const at = new Date(clock.value - 24 * 60 * 60 * 1000);
    await utimes(join(expired, 'part.tmp'), at, at);
    await utimes(expired, at, at);
    const before = await directorySnapshot(dir);
    await assert.rejects(store.begin('device-c', budgetManifest('budget-third', 1)), { code: 'PAYLOAD_TOO_LARGE' });
    assert.deepEqual(await directorySnapshot(dir), before);
});

/** 索引指向仍存在但清单缺失的目录时按损坏处理，不能覆盖索引创建新报告。 */
test('T04 恢复：索引目录仍存在但清单缺失时拒绝重建且完整磁盘不变', async () => {
    const { dir, store } = await workspace();
    const begun = await store.begin('device-a', manifest());
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
    await rm(join(dir, 'reports', begun.report_id, 'manifest.json'));
    const restarted = createReportStore(dir);
    const before = await directorySnapshot(dir);
    await assert.rejects(restarted.begin('device-a', manifest()), { code: 'REPORT_UNAVAILABLE' });
    assert.deepEqual(await directorySnapshot(dir), before);
});

for (const damage of ['deleted', 'truncated'] as const) {
    /** 完成正文损坏后缓存和磁盘都必须拒绝返回完成收据，清理保留目录并保守计费。 */
    test(`T04 完成态：正文${damage}后冷热存储均不可用且prune保留并计费`, async () => {
        const { dir, store } = await workspace();
        const begun = await store.begin('device-a', manifest());
        await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha(APP_TEXT), text: APP_TEXT });
        await store.commit('device-a', begun.report_id);
        const body = join(dir, 'reports', begun.report_id, 'app.log.jsonl');
        if (damage === 'deleted') {
            await rm(body);
        } else {
            await writeFile(body, APP_TEXT.slice(0, 1), 'utf8');
        }
        const restarted = createReportStore(dir);
        const before = await directorySnapshot(join(dir, 'reports', begun.report_id));
        await assert.rejects(store.manifest('device-a', begun.report_id), { code: 'REPORT_UNAVAILABLE' });
        await assert.rejects(store.commit('device-a', begun.report_id), { code: 'REPORT_UNAVAILABLE' });
        await assert.rejects(restarted.manifest('device-a', begun.report_id), { code: 'REPORT_UNAVAILABLE' });
        await assert.rejects(restarted.commit('device-a', begun.report_id), { code: 'REPORT_UNAVAILABLE' });
        await restarted.prune();
        assert.deepEqual(await directorySnapshot(join(dir, 'reports', begun.report_id)), before);
        await restarted.begin('device-b', budgetManifest('protected-first', 8 * 1024 * 1024));
        await restarted.begin('device-c', budgetManifest('protected-second', 8 * 1024 * 1024 - Buffer.byteLength(APP_TEXT) - (damage === 'truncated' ? 1 : 0)));
        await assert.rejects(restarted.begin('device-d', budgetManifest('protected-over', 1)), { code: 'PAYLOAD_TOO_LARGE' });
        assert.deepEqual(await directorySnapshot(join(dir, 'reports', begun.report_id)), before);
    });
}

/** 后续段摘要错误属于提交预检失败，不能在拒绝前顺带清理其他过期目录。 */
test('T04 拒绝原子性：提交后段sha预检失败保持无关过期目录和索引不变', async () => {
    const { dir } = await workspace();
    const clock = { value: Date.UTC(2026, 10, 17) };
    const store = clockStore(dir, clock);
    const begun = await store.begin(
        'device-a',
        manifest({
            sections: [
                { name: 'app.log', encoding: 'utf8', bytes: 1, sha256: sha('a'), chunks: 1 },
                { name: 'state', encoding: 'utf8', bytes: 1, sha256: sha('wrong'), chunks: 1 },
            ],
        })
    );
    await store.putChunk('device-a', begun.report_id, { section: 'app.log', index: 0, sha256: sha('a'), text: 'a' });
    await store.putChunk('device-a', begun.report_id, { section: 'state', index: 0, sha256: sha('b'), text: 'b' });
    const expired = join(dir, 'reports', 'unrelated-expired');
    await mkdir(expired);
    await writeFile(join(expired, 'part.tmp'), 'old');
    const at = new Date(clock.value - 24 * 60 * 60 * 1000);
    await utimes(join(expired, 'part.tmp'), at, at);
    await utimes(expired, at, at);
    const before = await directorySnapshot(dir);
    await assert.rejects(store.commit('device-a', begun.report_id), { code: 'REPORT_CONFLICT' });
    assert.deepEqual(await directorySnapshot(dir), before);
});

for (const damage of ['invalid-json', 'non-file'] as const) {
    /** 已有清单损坏或不可读取时，后台维护不能把归属未知的旧目录当无清单孤儿删除。 */
    test(`T04 恢复：清单${damage}超过TTL仍保护目录索引并按实际字节计费`, async () => {
        const { dir, store } = await workspace();
        const begun = await store.begin('device-a', manifest());
        const path = join(dir, 'reports', begun.report_id, 'manifest.json');
        if (damage === 'invalid-json') {
            await writeFile(path, 'bad', 'utf8');
        } else {
            await rm(path);
            await mkdir(path);
            await writeFile(join(path, 'keep.txt'), 'bad', 'utf8');
        }
        const clock = { value: Date.UTC(2099, 0, 1) };
        const restarted = clockStore(dir, clock);
        const before = await directorySnapshot(dir);
        await restarted.prune();
        assert.deepEqual(await directorySnapshot(dir), before);
        await assert.rejects(restarted.begin('device-a', manifest()), { code: 'REPORT_UNAVAILABLE' });
        assert.deepEqual(await directorySnapshot(dir), before);
        await restarted.begin('device-b', budgetManifest('damaged-first', 8 * 1024 * 1024));
        await restarted.begin('device-c', budgetManifest('damaged-second', 8 * 1024 * 1024 - 3));
        await assert.rejects(restarted.begin('device-d', budgetManifest('damaged-over', 1)), { code: 'PAYLOAD_TOO_LARGE' });
    });
}
