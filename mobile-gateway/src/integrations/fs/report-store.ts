// 报告存储的文件系统适配器：唯一碰磁盘的地方。
//
// 目录形状（`<logs.dir>/reports/`）：
//
// ```
// index.json                     { version, keys: { <JSON.stringify([deviceId, key])>: <report_id> } }
// <report_id>/manifest.json      手机自述 + owner_device_id + committed/stored（提交标记）
// <report_id>/.tmp/<section>.<index>.<sha256>.part   分片（按 sha 命名，天然可续传）
// <report_id>/<section>.jsonl    完成后的 UTF-8 段（可直接当 JSONL 读）
// <report_id>/<section>.bin      完成后的二进制段（base64 段解码后）
// <report_id>/summary.txt        人看的一页摘要
// ```
//
// 三条不变量，后面的测试逐条钉住：
// 1. **只有 manifest.json 里的 `committed` 为真才表示报告可用**——中途崩溃留下的
//    半成品不会被当成完整报告；
// 2. **分片按 sha 命名**，所以「同 index 不同 sha」不用查表就能判成冲突，
//    「同 index 同 sha」重发天然幂等；
// 3. **所有路径都由这里拼**，`report_id` 与分区名都要过白名单再做前缀校验
//    （协议层已校验一次，这里是深度防御）。
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import {
    fail,
    ProtocolError,
    parseLogReportArgs,
    LOG_REPORT_KEEP,
    LOG_REPORT_MAX_BYTES,
    LOG_REPORT_MAX_CHUNK_BYTES,
    LOG_REPORT_MAX_TOTAL_BYTES,
    type LogReportChunkRef,
    type LogReportManifest,
    type LogReportSection,
} from '../../../protocol/src/index.ts';
import type { LogReportStore, ReportAppendix, ReportChunkInput, StoredReport } from '../../reporting/ports.ts';

/** `report_id` 的形状（与协议 `id()` 一致，另加长度上限）。 */
const SAFE_REPORT_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
/** 分区名的形状（与协议 `LOG_REPORT_SECTION_NAME` 一致）。 */
const SAFE_SECTION = /^[a-z][a-z0-9._-]{0,63}$/;
/** 分片文件名的形状；用 `.*` 解析而不是 split，避免分区名里带点导致歧义。 */
const PART_FILE = /^([a-z][a-z0-9._-]{0,63})\.(\d{1,3})\.([a-f0-9]{64})\.part$/;

/** 服务端固定进行态限制；与完成态保留预算分别计算。 */
const MAX_ACTIVE_PER_DEVICE = 2;
const MAX_ACTIVE_BYTES = 16 * 1024 * 1024;
const ACTIVE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MANIFEST_CACHE = 64;
const MAX_APPENDIX_BYTES = LOG_REPORT_MAX_BYTES / 2;

/** 仅允许注入服务端时钟，客户端时间不影响过期与续传。 */
export interface ReportStoreOptions {
    now?: () => number;
}

/** 一次只读盘点；删除计划与预算判断完成后才执行磁盘修改。 */
interface ReportInventory {
    id: string;
    manifest?: StoredManifest;
    bytes: number;
    expired: boolean;
    complete: boolean;
}

/** 目录测量不读取正文，只统计普通文件，不跟随符号链接。 */
interface ReportMeasurement {
    bytes: number;
    parts: number;
    staging: number;
    newest: number;
    hasFinal: boolean;
}

/** 落盘后的 manifest：手机自述 + 我这边的事实。 */
interface StoredManifest extends LogReportManifest {
    /** Trusted device identity; missing only on legacy reports, which device operations must reject. */
    owner_device_id?: string;
    report_id: string;
    received_at: number;
    committed?: boolean;
    stored?: StoredReport;
}

/**
 * 创建文件系统存储。
 *
 * @param dir - 宿主日志目录（`LogHub.dir`）；未启用日志落盘时为 undefined，
 * 此时每个方法都以 `REPORT_UNAVAILABLE` 拒绝，而不是静默丢弃用户的报告。
 */
export function createReportStore(dir: string | undefined, options: ReportStoreOptions = {}): LogReportStore {
    const now = options.now ?? Date.now;
    const root = dir === undefined ? undefined : join(dir, 'reports');
    /** 索引的读-改-写与 `begin` 串行化：并发 begin 不会写出两份目录。 */
    let serial: Promise<unknown> = Promise.resolve();
    const manifests = new Map<string, StoredManifest>();

    /** 最近访问的清单移到末尾，淘汰只影响缓存，磁盘始终保留恢复事实。 */
    const remember = (reportId: string, manifest: StoredManifest): void => {
        manifests.delete(reportId);
        manifests.set(reportId, manifest);
        while (manifests.size > MAX_MANIFEST_CACHE) {
            const oldest = manifests.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            manifests.delete(oldest);
        }
    };

    /** 只把真正不存在当缺失，权限、磁盘及其他 I/O 错误继续向上传递。 */
    const optionalStat = async (path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> => {
        try {
            return await lstat(path);
        } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
                return null;
            }
            throw error;
        }
    };

    /** 检查服务端生成路径对应的真实目录，拒绝符号链接和非目录。 */
    const checkDirectory = async (path: string): Promise<void> => {
        const info = await optionalStat(path);
        if (info === null) {
            return fail('REPORT_NOT_FOUND');
        }
        if (!info.isDirectory() || info.isSymbolicLink()) {
            return fail('REPORT_UNAVAILABLE');
        }
    };

    const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
        const next = serial.then(run, run);
        serial = next.catch(() => undefined);
        return next;
    };

    const requireRoot = (): string => root ?? fail('REPORT_UNAVAILABLE');

    const guard = async <T>(run: () => Promise<T>): Promise<T> => {
        try {
            return await run();
        } catch (error) {
            if (error instanceof ProtocolError) throw error;
            return fail('REPORT_UNAVAILABLE');
        }
    };

    /** 报告目录：白名单 + 前缀校验，两道都过才返回。 */
    const dirOf = (reportId: string): string => {
        if (!SAFE_REPORT_ID.test(reportId)) return fail('INVALID_REQUEST');
        const base = requireRoot();
        const target = resolve(base, reportId);
        if (target !== join(base, reportId) || !target.startsWith(base + sep)) return fail('INVALID_REQUEST');
        return target;
    };

    const manifestPath = (reportId: string): string => join(dirOf(reportId), 'manifest.json');

    /** Reads stored facts; only ENOENT means missing, while other failures must remain unavailable. */
    const readManifest = async (reportId: string, fresh = false): Promise<StoredManifest> => {
        // 路径先算：`dirOf` 可能因为「没有日志目录」或「畸形 id」抛协议错误，
        // 不能让它被下面的 ENOENT 归类吞成 REPORT_NOT_FOUND。
        const path = manifestPath(reportId);
        await checkDirectory(requireRoot());
        await checkDirectory(dirOf(reportId));
        const info = await optionalStat(path);
        if (info === null) {
            // 报告目录仍在时，缺清单意味着无法证明归属，不能按整份报告已删除处理。
            return fail('REPORT_UNAVAILABLE');
        }
        if (!info.isFile() || info.isSymbolicLink()) {
            return fail('REPORT_UNAVAILABLE');
        }
        const cached = fresh ? undefined : manifests.get(reportId);
        if (cached !== undefined) {
            remember(reportId, cached);
            return cached;
        }
        let text: string;
        try {
            text = await readFile(path, 'utf8');
        } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
                return fail((await optionalStat(dirOf(reportId))) === null ? 'REPORT_NOT_FOUND' : 'REPORT_UNAVAILABLE');
            }
            throw error;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            return fail('REPORT_UNAVAILABLE');
        }
        const manifest = parsed as StoredManifest;
        if (manifest?.report_id !== reportId) {
            return fail('REPORT_UNAVAILABLE');
        }
        try {
            // 私有事实不占客户端控制帧预算，避免临界大小的合法清单在重启后被拒绝。
            parseLogReportArgs({
                phase: 'begin',
                manifest: {
                    ...manifest,
                    owner_device_id: undefined,
                    report_id: undefined,
                    received_at: undefined,
                    committed: undefined,
                    stored: undefined,
                },
            });
        } catch {
            return fail('REPORT_UNAVAILABLE');
        }
        if (!fresh) {
            remember(reportId, manifest);
        } else if (manifests.has(reportId)) {
            // 盘点刷新已有事实，但不改变最近访问顺序，也不把冷清单装进缓存。
            manifests.set(reportId, manifest);
        }
        return manifest;
    };

    /** Rejects legacy or foreign reports before exposing contents, completion state, or side effects. */
    const ownedManifest = async (deviceId: string, reportId: string): Promise<StoredManifest> => {
        const manifest = await readManifest(reportId);
        if (manifest.owner_device_id !== deviceId) {
            return fail('FORBIDDEN');
        }
        if (
            !trusted(manifest) ||
            (manifest.committed !== undefined && typeof manifest.committed !== 'boolean') ||
            (manifest.stored !== undefined && manifest.committed !== true) ||
            (manifest.committed === true && !(await completedFiles(manifest)))
        ) {
            return fail('REPORT_UNAVAILABLE');
        }
        if (manifest.committed !== true && Number.isFinite(manifest.received_at) && now() - manifest.received_at >= ACTIVE_TTL_MS) {
            return fail('REPORT_NOT_FOUND');
        }
        return manifest;
    };

    const writeManifest = async (reportId: string, manifest: StoredManifest): Promise<void> => {
        const target = manifestPath(reportId);
        const temp = `${target}.tmp`;
        await writeFile(temp, JSON.stringify(manifest), 'utf8');
        await rename(temp, target);
        remember(reportId, manifest);
    };

    const indexPath = (): string => join(requireRoot(), 'index.json');

    const readIndex = async (): Promise<{ version: number; keys: Record<string, string> }> => {
        const path = indexPath();
        const info = await optionalStat(path);
        if (info !== null && (!info.isFile() || info.isSymbolicLink())) {
            return fail('REPORT_UNAVAILABLE');
        }
        let text: string;
        try {
            text = await readFile(path, 'utf8');
        } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
                return { version: 1, keys: {} };
            }
            throw error;
        }
        try {
            const parsed = JSON.parse(text) as { version?: unknown; keys?: unknown };
            const keys = parsed?.keys !== null && typeof parsed.keys === 'object' && !Array.isArray(parsed.keys) ? (parsed.keys as Record<string, string>) : {};
            return { version: 1, keys };
        } catch {
            // 整个索引损坏时沿用新建行为；不从旧清单推断幂等映射或归属。
            return { version: 1, keys: {} };
        }
    };

    const writeIndex = async (keys: Record<string, string>): Promise<void> => {
        // 幂等索引不会无限增长：只保留最近 200 条（超过的按插入顺序丢最旧）。
        const entries = Object.entries(keys).slice(-200);
        const target = indexPath();
        const temp = `${target}.tmp`;
        await writeFile(temp, JSON.stringify({ version: 1, keys: Object.fromEntries(entries) }), 'utf8');
        await rename(temp, target);
    };

    /** 已知归属和有效服务端时间才允许自动回收；异常历史记录保留人工处理。 */
    const trusted = (manifest: StoredManifest): boolean => {
        return (
            typeof manifest.owner_device_id === 'string' &&
            manifest.owner_device_id.length > 0 &&
            Number.isFinite(manifest.received_at) &&
            manifest.received_at >= 0
        );
    };

    /** 核对完成标记与收据，避免把不一致的正文当作可裁剪完成报告。 */
    const completed = (manifest: StoredManifest): boolean => {
        const stored = manifest.stored;
        if (!trusted(manifest) || manifest.committed !== true || stored === undefined || stored === null) {
            return false;
        }
        if (
            stored.report_id !== manifest.report_id ||
            stored.written_to !== dirOf(manifest.report_id) ||
            !Number.isSafeInteger(stored.bytes) ||
            stored.bytes < 0 ||
            !Array.isArray(stored.sections)
        ) {
            return false;
        }
        const names = new Set<string>();
        let bytes = 0;
        for (const section of stored.sections) {
            if (
                section === null ||
                typeof section !== 'object' ||
                typeof section.name !== 'string' ||
                !SAFE_SECTION.test(section.name) ||
                names.has(section.name) ||
                !Number.isSafeInteger(section.bytes) ||
                section.bytes < 0
            ) {
                return false;
            }
            names.add(section.name);
            bytes += section.bytes;
        }
        return (
            bytes === stored.bytes &&
            manifest.sections.every(
                /** 手机声明的每个分区都必须出现在收据中，且字节一致。 */
                section =>
                    stored.sections.some(
                        /** 收据额外分区来自宿主补段，不改变手机分区声明。 */
                        item => item.name === section.name && item.bytes === section.bytes
                    )
            )
        );
    };

    /** 返回旧收据前同样核对正文存在及字节大小，拒绝缓存掩盖丢失或截断。 */
    const completedFiles = async (manifest: StoredManifest): Promise<boolean> => {
        if (!completed(manifest)) {
            return false;
        }
        for (const section of manifest.stored!.sections) {
            const definition = manifest.sections.find(
                /** 只有手机声明的 base64 分区使用 bin 后缀，宿主补段使用 jsonl。 */
                item => item.name === section.name
            );
            const suffix = definition?.encoding === 'base64' ? 'bin' : 'jsonl';
            const info = await optionalStat(join(dirOf(manifest.report_id), `${section.name}.${suffix}`));
            if (info === null || !info.isFile() || info.isSymbolicLink() || Number(info.size) !== section.bytes) {
                return false;
            }
        }
        return true;
    };

    /** 统计普通文件大小和最新修改时间；所有层级都拒绝链接与特殊文件。 */
    const measure = async (path: string, relative = ''): Promise<ReportMeasurement> => {
        const info = await lstat(path);
        if (info.isSymbolicLink()) {
            return fail('REPORT_UNAVAILABLE');
        }
        const newest = Number(info.mtimeMs);
        if (info.isFile()) {
            const bytes = Number(info.size);
            const part = relative.startsWith(`.tmp${sep}`);
            const metadata = relative === 'manifest.json' || relative === 'manifest.json.tmp' || relative === 'summary.txt';
            return {
                bytes,
                parts: part ? bytes : 0,
                staging: !part && !metadata ? bytes : 0,
                newest,
                hasFinal: /\.(jsonl|bin)$/.test(relative) || relative === 'summary.txt',
            };
        }
        if (!info.isDirectory()) {
            return fail('REPORT_UNAVAILABLE');
        }
        const total: ReportMeasurement = { bytes: 0, parts: 0, staging: 0, newest, hasFinal: false };
        for (const entry of await readdir(path)) {
            const child = await measure(join(path, entry), join(relative, entry));
            total.bytes += child.bytes;
            total.parts += child.parts;
            total.staging += child.staging;
            total.newest = Math.max(total.newest, child.newest);
            total.hasFinal ||= child.hasFinal;
        }
        return total;
    };

    /** 从磁盘只读重建预算及删除候选；不恢复幂等索引，也不将所有清单留在缓存。 */
    const inventory = async (): Promise<ReportInventory[]> => {
        const base = requireRoot();
        if ((await optionalStat(base)) === null) {
            return [];
        }
        await checkDirectory(base);
        const reports: ReportInventory[] = [];
        for (const entry of await readdir(base, { withFileTypes: true })) {
            if (entry.isSymbolicLink()) {
                return fail('REPORT_UNAVAILABLE');
            }
            if (entry.name === 'index.json' || entry.name === 'index.json.tmp') {
                continue;
            }
            if (!entry.isDirectory() || !SAFE_REPORT_ID.test(entry.name)) {
                continue;
            }
            const measured = await measure(dirOf(entry.name));
            let manifest: StoredManifest | undefined;
            try {
                manifest = await readManifest(entry.name, true);
            } catch (error) {
                if (!(error instanceof ProtocolError) || (error.code !== 'REPORT_NOT_FOUND' && error.code !== 'REPORT_UNAVAILABLE')) {
                    throw error;
                }
                manifests.delete(entry.name);
            }
            // 清单存在却无法解析时保留未知归属，不能靠后台清理把拒绝变成可重建。
            const missingManifest = manifest === undefined && (await optionalStat(manifestPath(entry.name))) === null;
            const complete = manifest !== undefined && (await completedFiles(manifest));
            const active =
                manifest !== undefined &&
                trusted(manifest) &&
                (manifest.committed === undefined || manifest.committed === false) &&
                manifest.stored === undefined;
            const expired =
                active && manifest !== undefined
                    ? now() - manifest.received_at >= ACTIVE_TTL_MS
                    : missingManifest && !measured.hasFinal && now() - measured.newest >= ACTIVE_TTL_MS;
            const declared =
                manifest !== undefined && trusted(manifest)
                    ? manifest.sections.reduce(
                          /** 协议解析已约束非负整数及单报告总声明上限。 */
                          (sum, section) => sum + section.bytes,
                          0
                      )
                    : 0;
            reports.push({
                id: entry.name,
                ...(manifest === undefined ? {} : { manifest }),
                bytes: complete ? 0 : manifest !== undefined && trusted(manifest) ? Math.max(declared, measured.parts) + measured.staging : measured.bytes,
                expired,
                complete,
            });
        }
        return reports;
    };

    /** 仅删除已成功移除目录的索引引用，保留其他坏键及历史全局键。 */
    const forgetReports = async (removed: ReadonlySet<string>): Promise<void> => {
        if (removed.size === 0) {
            return;
        }
        const index = await readIndex();
        let changed = false;
        for (const [key, id] of Object.entries(index.keys)) {
            if (removed.has(id)) {
                delete index.keys[key];
                changed = true;
            }
        }
        if (changed) {
            await writeIndex(index.keys);
        }
    };

    /** 已授权且预算允许后才删除候选；删除失败不会被当作预算已经释放。 */
    const reclaim = async (reports: readonly ReportInventory[]): Promise<void> => {
        const removed = new Set<string>();
        try {
            for (const report of reports) {
                if (report.expired) {
                    await rm(dirOf(report.id), { recursive: true, force: true });
                    manifests.delete(report.id);
                    removed.add(report.id);
                } else if (report.complete) {
                    await rm(partDir(report.id), { recursive: true, force: true });
                    for (const name of await readdir(dirOf(report.id))) {
                        if (/^[a-z][a-z0-9._-]{0,63}\.(jsonl|bin)\.tmp$/.test(name)) {
                            await rm(join(dirOf(report.id), name));
                        }
                    }
                }
            }
        } finally {
            await forgetReports(removed);
        }
    };

    /** 候选过期目录只有实际删除成功才可用于写入；此处先计算可行预算。 */
    const chargedBytes = (reports: readonly ReportInventory[]): number => {
        return reports.reduce(
            /** 完成报告另走完成态保留策略，过期候选在接下来同步回收。 */
            (sum, report) => sum + (report.expired ? 0 : report.bytes),
            0
        );
    };

    /** 同一串行段内只读盘点并检查预算；调用方完成全部预检后才执行回收。 */
    const checkBudget = async (): Promise<ReportInventory[]> => {
        const reports = await inventory();
        if (chargedBytes(reports) > MAX_ACTIVE_BYTES) {
            return fail('PAYLOAD_TOO_LARGE');
        }
        return reports;
    };

    /** 已收到的分片：完成态直接由 manifest 推出，进行态扫 `.tmp`。 */
    const receivedOf = async (reportId: string, manifest: StoredManifest): Promise<LogReportChunkRef[]> => {
        if (manifest.committed === true) {
            return manifest.sections.flatMap(section => Array.from({ length: section.chunks }, (_, index) => ({ section: section.name, index })));
        }
        return scanParts(reportId, manifest);
    };

    const partDir = (reportId: string): string => join(dirOf(reportId), '.tmp');

    /** 只有真正缺少分片目录才视为空；不吞掉权限、链接或其他文件系统故障。 */
    const partNames = async (reportId: string): Promise<string[]> => {
        const path = partDir(reportId);
        if ((await optionalStat(path)) === null) {
            return [];
        }
        await checkDirectory(path);
        return readdir(path);
    };

    const scanParts = async (reportId: string, manifest: StoredManifest): Promise<LogReportChunkRef[]> => {
        const byName = new Map(manifest.sections.map(section => [section.name, section]));
        const found: LogReportChunkRef[] = [];
        const names = await partNames(reportId);
        for (const name of names) {
            const match = PART_FILE.exec(name);
            if (match === null) continue;
            const [, section, rawIndex] = match;
            const definition = byName.get(section!);
            if (definition === undefined) continue;
            const index = Number(rawIndex);
            if (!Number.isSafeInteger(index) || index < 0 || index >= definition.chunks) continue;
            found.push({ section, index });
        }
        found.sort((left, right) => left.section.localeCompare(right.section) || left.index - right.index);
        return found;
    };

    const sectionDef = (manifest: StoredManifest, section: string): LogReportSection => {
        if (!SAFE_SECTION.test(section)) return fail('INVALID_REQUEST');
        const definition = manifest.sections.find(item => item.name === section);
        if (definition === undefined) return fail('INVALID_REQUEST');
        return definition;
    };

    const partName = (section: string, index: number, sha256: string): string => `${section}.${index}.${sha256}.part`;

    /** 先校验归属再写片：重复同 sha 幂等、同 index 不同 sha 冲突。 */
    const putChunk = async (deviceId: string, reportId: string, chunk: ReportChunkInput): Promise<void> => {
        const manifest = await ownedManifest(deviceId, reportId);
        if (manifest.committed === true) return fail('REPORT_CONFLICT');
        const definition = sectionDef(manifest, chunk.section);
        if (!Number.isSafeInteger(chunk.index) || chunk.index < 0 || chunk.index >= definition.chunks) return fail('INVALID_REQUEST');
        if (!/^[a-f0-9]{64}$/.test(chunk.sha256)) return fail('INVALID_REQUEST');
        const hasText = chunk.text !== undefined;
        const hasBase64 = chunk.base64 !== undefined;
        if (hasText === hasBase64) return fail('INVALID_REQUEST');
        const bytes = hasText ? Buffer.from(chunk.text!, 'utf8') : Buffer.from(chunk.base64!, 'base64');
        if (bytes.byteLength > LOG_REPORT_MAX_CHUNK_BYTES) return fail('PAYLOAD_TOO_LARGE');
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest !== chunk.sha256) return fail('REPORT_CONFLICT');
        // 同一 index 已经有别的 sha：这是内容对不上，不是重发。
        const names = await partNames(reportId);
        let sectionBytes = 0;
        for (const name of names) {
            const match = PART_FILE.exec(name);
            if (match === null || match[1] !== chunk.section) {
                continue;
            }
            const info = await lstat(join(partDir(reportId), name));
            if (!info.isFile() || info.isSymbolicLink()) {
                return fail('REPORT_UNAVAILABLE');
            }
            if (Number(match[2]) === chunk.index) {
                if (match[3] === chunk.sha256) {
                    return;
                }
                return fail('REPORT_CONFLICT');
            }
            sectionBytes += Number(info.size);
        }
        if (sectionBytes + bytes.byteLength > definition.bytes) {
            return fail('REPORT_CONFLICT');
        }
        const reports = await checkBudget();
        await ownedManifest(deviceId, reportId);
        await reclaim(reports);
        await mkdir(partDir(reportId), { recursive: true });
        const target = join(partDir(reportId), partName(chunk.section, chunk.index, chunk.sha256));
        await writeFile(target, bytes);
    };

    /** 提交：校验归属 → 拼装校验 → 落文件 → 写 committed 标记；旧收据也须先授权。 */
    const commit = async (deviceId: string, reportId: string, options: { appendices?: ReportAppendix[] } = {}): Promise<StoredReport> => {
        const manifest = await ownedManifest(deviceId, reportId);
        if (manifest.committed === true) {
            if (!completed(manifest)) {
                return fail('REPORT_UNAVAILABLE');
            }
            return manifest.stored!;
        }
        const names = new Set(
            manifest.sections.map(
                /** 宿主补段不得覆盖手机已声明的分区。 */
                section => section.name
            )
        );
        let appendixBytes = 0;
        for (const appendix of options.appendices ?? []) {
            if (!SAFE_SECTION.test(appendix.name) || names.has(appendix.name)) {
                return fail('INVALID_REQUEST');
            }
            names.add(appendix.name);
            appendixBytes += appendix.content.byteLength;
            if (appendixBytes > MAX_APPENDIX_BYTES) {
                return fail('PAYLOAD_TOO_LARGE');
            }
        }
        const reports = await checkBudget();
        const missing: string[] = [];
        const assembled: { section: LogReportSection; bytes: Buffer[] }[] = [];
        for (const section of manifest.sections) {
            const parts: Buffer[] = [];
            for (let index = 0; index < section.chunks; index++) {
                const name = await findPart(reportId, section.name, index);
                if (name === null) {
                    missing.push(`${section.name}#${index}`);
                    continue;
                }
                parts.push(await readFile(join(partDir(reportId), name)));
            }
            assembled.push({ section, bytes: parts });
        }
        if (missing.length > 0) throw new ProtocolError('REPORT_INCOMPLETE', `缺分片：${missing.join(', ')}`);
        const contents: { section: LogReportSection; content: Buffer }[] = [];
        for (const { section, bytes } of assembled) {
            const content = Buffer.concat(bytes);
            if (content.byteLength !== section.bytes) return fail('REPORT_CONFLICT');
            if (content.byteLength > LOG_REPORT_MAX_BYTES) return fail('PAYLOAD_TOO_LARGE');
            const digest = createHash('sha256').update(content).digest('hex');
            if (digest !== section.sha256) return fail('REPORT_CONFLICT');
            contents.push({ section, content });
        }
        await ownedManifest(deviceId, reportId);
        await reclaim(reports);
        let total = 0;
        const written: { name: string; bytes: number }[] = [];
        for (const { section, content } of contents) {
            const suffix = section.encoding === 'utf8' ? 'jsonl' : 'bin';
            const target = join(dirOf(reportId), `${section.name}.${suffix}`);
            const temp = `${target}.tmp`;
            await writeFile(temp, content);
            await rename(temp, target);
            total += content.byteLength;
            written.push({ name: section.name, bytes: content.byteLength });
        }
        // 宿主补进的段（例如它自己的日志窗口）：同一套命名与字节上限，但不参与
        // 手机的 manifest 声明（那些是手机承诺要发的内容）。
        for (const appendix of options.appendices ?? []) {
            const target = join(dirOf(reportId), `${appendix.name}.jsonl`);
            const temp = `${target}.tmp`;
            await writeFile(temp, appendix.content);
            await rename(temp, target);
            total += appendix.content.byteLength;
            written.push({ name: appendix.name, bytes: appendix.content.byteLength });
        }
        const stored: StoredReport = { report_id: reportId, written_to: dirOf(reportId), bytes: total, sections: written };
        await writeFile(join(dirOf(reportId), 'summary.txt'), summarize(dirOf(reportId), manifest, stored), 'utf8');
        await writeManifest(reportId, { ...manifest, committed: true, stored });
        await rm(partDir(reportId), { recursive: true, force: true });
        return stored;
    };

    /** 复用同一分片目录检查，缺片与目录不可读保持不同错误语义。 */
    const findPart = async (reportId: string, section: string, index: number): Promise<string | null> => {
        const names = await partNames(reportId);
        for (const name of names) {
            const match = PART_FILE.exec(name);
            if (match === null || match[1] !== section || Number(match[2]) !== index) continue;
            return name;
        }
        return null;
    };

    /** Creates or resumes only this device's composite key; legacy global keys remain unclaimed. */
    const begin = async (deviceId: string, manifest: LogReportManifest): Promise<{ report_id: string; received: LogReportChunkRef[] }> => {
        const parsed = parseLogReportArgs({ phase: 'begin', manifest });
        if (parsed.phase !== 'begin') {
            return fail('INVALID_REQUEST');
        }
        const base = requireRoot();
        await mkdir(base, { recursive: true });
        await checkDirectory(base);
        const index = await readIndex();
        const key = JSON.stringify([deviceId, manifest.idempotency_key]);
        const existing = index.keys[key];
        if (existing !== undefined) {
            if (typeof existing !== 'string' || !SAFE_REPORT_ID.test(existing)) {
                return fail('REPORT_UNAVAILABLE');
            }
            try {
                const known = await ownedManifest(deviceId, existing);
                return { report_id: existing, received: await receivedOf(existing, known) };
            } catch (error) {
                if (!(error instanceof ProtocolError) || error.code !== 'REPORT_NOT_FOUND') {
                    throw error;
                }
                // Only a missing target or this owner's expired report permits recreation; other failures remain denied.
            }
        }
        const reports = await inventory();
        const activeCount = reports.filter(
            /** 已有超额报告保留，只阻止该设备继续创建；完成态不占活动名额。 */
            report => !report.expired && report.manifest?.owner_device_id === deviceId && !report.complete
        ).length;
        if (activeCount >= MAX_ACTIVE_PER_DEVICE) {
            return fail('RATE_LIMITED');
        }
        const declared = parsed.manifest.sections.reduce(
            /** begin 原子预留全部声明，写片不再重复收费。 */
            (sum, section) => sum + section.bytes,
            0
        );
        if (chargedBytes(reports) + declared > MAX_ACTIVE_BYTES) {
            return fail('PAYLOAD_TOO_LARGE');
        }
        await reclaim(reports);
        const reportId = randomUUID();
        await mkdir(join(base, reportId), { recursive: true });
        const stored: StoredManifest = { ...parsed.manifest, owner_device_id: deviceId, report_id: reportId, received_at: now() };
        await writeManifest(reportId, stored);
        const currentIndex = await readIndex();
        currentIndex.keys[key] = reportId;
        await writeIndex(currentIndex.keys);
        return { report_id: reportId, received: [] };
    };

    /** Authorizes deletion first; only absent reports retain idempotent cancellation semantics. */
    const abort = async (deviceId: string, reportId: string): Promise<void> => {
        try {
            await ownedManifest(deviceId, reportId);
        } catch (error) {
            if (error instanceof ProtocolError && error.code === 'REPORT_NOT_FOUND') {
                return;
            }
            throw error;
        }
        const target = dirOf(reportId);
        await rm(target, { recursive: true, force: true });
        manifests.delete(reportId);
        const index = await readIndex();
        let changed = false;
        for (const [key, value] of Object.entries(index.keys)) {
            if (value !== reportId) continue;
            delete index.keys[key];
            changed = true;
        }
        if (changed) await writeIndex(index.keys);
    };

    /** 先回收可信过期进行态，再按原份数/字节裁剪完成态；异常正文保持保护。 */
    const prune = async (): Promise<{ removed: number; remaining: number }> => {
        if (root === undefined) {
            return { removed: 0, remaining: 0 };
        }
        const current = await inventory();
        await reclaim(current);
        const reports = current
            .filter(
                /** 只有归属、收据和正文均一致的完成态进入原保留策略。 */
                report => report.complete
            )
            .map(
                /** 保留既有完成态排序，不将进行态 TTL 应用于完成报告。 */
                report => ({
                    id: report.id,
                    at: Date.parse(report.manifest!.created_at) || report.manifest!.received_at,
                    bytes: report.manifest!.stored!.bytes,
                })
            );
        reports.sort(
            /** 较新的报告优先保留。 */
            (left, right) => right.at - left.at
        );
        const doomed: string[] = [];
        let kept = 0;
        let total = 0;
        for (const report of reports) {
            if (kept >= LOG_REPORT_KEEP || total + report.bytes > LOG_REPORT_MAX_TOTAL_BYTES) {
                doomed.push(report.id);
                continue;
            }
            kept++;
            total += report.bytes;
        }
        const removed = new Set<string>();
        try {
            for (const id of doomed) {
                await rm(dirOf(id), { recursive: true, force: true });
                manifests.delete(id);
                removed.add(id);
            }
        } finally {
            await forgetReports(removed);
        }
        // 返回值继续描述完成态裁剪；进行态 TTL 的效果由磁盘事实验证。
        return { removed: removed.size, remaining: reports.length - removed.size };
    };

    return {
        /** Runs device-scoped creation within the existing serialized storage boundary. */
        begin: (deviceId, manifest) =>
            guard(
                /** Normalizes filesystem errors around the serialized operation. */
                () =>
                    exclusive(
                        /** Creates or resumes the authenticated device's report. */
                        () => begin(deviceId, manifest)
                    )
            ),
        /** Serializes authorized chunk writes without changing chunk validation. */
        putChunk: (deviceId, reportId, chunk) =>
            guard(
                /** Normalizes filesystem errors around the serialized operation. */
                () =>
                    exclusive(
                        /** Checks ownership before writing the requested chunk. */
                        () => putChunk(deviceId, reportId, chunk)
                    )
            ),
        /** Authorizes manifest access before the service may collect host appendices. */
        manifest: (deviceId, reportId) =>
            guard(
                /** Normalizes filesystem errors around the serialized operation. */
                () =>
                    exclusive(
                        /** Returns only a manifest owned by this device. */
                        () => ownedManifest(deviceId, reportId)
                    )
            ),
        /** Serializes final assembly or receipt retrieval after ownership validation. */
        commit: (deviceId, reportId, options) =>
            guard(
                /** Normalizes filesystem errors around the serialized operation. */
                () =>
                    exclusive(
                        /** Checks ownership even when this report was already committed. */
                        () => commit(deviceId, reportId, options)
                    )
            ),
        /** Serializes owner cancellation and associated index cleanup. */
        abort: (deviceId, reportId) =>
            guard(
                /** Normalizes filesystem errors around the serialized operation. */
                () =>
                    exclusive(
                        /** Checks ownership before deleting any report files. */
                        () => abort(deviceId, reportId)
                    )
            ),
        prune: () => guard(() => exclusive(() => prune())),
    };
}

/** 一页人能读的摘要：编号、起因、两端身份、分区与字节。不含任何日志正文。 */
function summarize(dir: string, manifest: StoredManifest, stored: StoredReport): string {
    const lines = [
        `报告 ${stored.report_id}`,
        `创建 ${manifest.created_at}（起因 ${manifest.reason}）`,
        `应用 ${String(manifest.app.version)} / 协议 ${String(manifest.app.protocol)} / ${String(manifest.app.platform)}${manifest.app.debug === true ? '（debug）' : ''}`,
        `目录 ${dir}`,
        `总计 ${stored.bytes} 字节，${stored.sections.length} 个分区`,
        '',
        '分区：',
        ...stored.sections.map(({ name, bytes }) => {
            const declared = manifest.sections.find(section => section.name === name);
            if (declared === undefined) return `  - ${name}：${bytes} 字节（宿主补进）`;
            return `  - ${name}：${bytes} 字节 / ${declared.chunks} 片 / ${declared.encoding}${declared.lines === undefined ? '' : ` / ${declared.lines} 行`}`;
        }),
    ];
    if (manifest.state !== undefined) {
        lines.push('', `状态快照键：${Object.keys(manifest.state).sort().join(', ')}`);
    }
    if (manifest.redactions !== undefined && manifest.redactions.length > 0) {
        lines.push(`脱敏：${manifest.redactions.join(', ')}`);
    }
    if (manifest.truncated === true) lines.push('注意：按预算裁剪过，日志不完整。');
    return `${lines.join('\n')}\n`;
}

/** 目录是否存在（测试与诊断用；不改变任何状态）。 */
export async function reportDirExists(dir: string): Promise<boolean> {
    try {
        return (await stat(dir)).isDirectory();
    } catch {
        return false;
    }
}
