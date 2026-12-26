/**
 * 更新暂存：把「已经构建好的 APK」放进分发目录并写清单。
 *
 * 桌面面板是 owner 唯一顺手的地方：点一下「暂存」，手机下一次检查就能看到新
 * 版本，不必回命令行拼路径。脚本仍保留（多 ABI / 灰度 / 公网源），写的是同一份
 * 清单格式。
 *
 * 边界：
 * - **owner-only**：权限判断在 `remote-service`，本模块只管文件与清单。
 * - 只接受本机已存在的 `.apk`（复制而不是移动）。
 * - 清单原子替换：先写 `.tmp` 再 rename，客户端读不到半份清单。
 * - 不降级：versionCode 必须大于当前暂存版本；`force` 仅用于重发同一版本。
 *
 * @module dsh-remote/updates/update-staging
 */

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fail } from '../../protocol/src/index.ts';

/** 清单里的基址占位符；与 update-feed 的改写约定一致。 */
const MANIFEST_BASE_PLACEHOLDER = '__BASE__';

/** 与手机端解析器一致的清单上限。 */
const MAX_MANIFEST_BYTES = 128 * 1024;

/** 单个 APK 上限（与清单校验一致）。 */
const MAX_APK_BYTES = 300 * 1024 * 1024;

/** 说明文字上限。 */
const MAX_NOTES_BYTES = 8 * 1024;

/** 当前暂存的版本摘要，供面板与诊断展示。 */
export interface StagedRelease {
    version_code: number;
    version_name: string;
    size: number;
    sha256: string;
    staged_at: string | null;
    notes: string;
    abi: string;
    min_supported_version_code: number;
}

/** 分发源现状。 */
export interface UpdateSourceState {
    /** 分发路由是否开启（关掉时面板仍可暂存，但手机取不到）。 */
    enabled: boolean;
    /** 分发根目录；URL 的 channel 段对应它的子目录。 */
    dir: string;
    channel: string;
    /** 当前频道已暂存的版本；没有清单时为 null。 */
    latest: StagedRelease | null;
}

/** 暂存入参（形状由调用方校验后传入）。 */
export interface StageUpdateInput {
    root: string;
    channel: string;
    /** 本机 APK 路径（绝对路径或相对当前工作目录）。 */
    apkPath: string;
    versionCode: number;
    versionName: string;
    notes: string;
    /** 允许同版本重发（不允许降级）。 */
    force: boolean;
    /** 可选：强制更新的最低版本；缺省沿用现有清单的值。 */
    minSupportedVersionCode?: number;
}

/** 暂存结果。 */
export interface StageUpdateResult {
    staged: true;
    path: string;
    size: number;
    sha256: string;
    version_code: number;
}

/**
 * 读取某频道当前的暂存版本。
 * @param root - 分发根目录。
 * @param channel - 频道名。
 * @returns 版本摘要；没有清单或清单损坏时 null（面板据此提示「未暂存」）。
 */
export async function readStagedRelease(root: string, channel: string): Promise<StagedRelease | null> {
    const path = join(root, channel, 'manifest.json');
    const info = await stat(path).catch(() => undefined);
    if (info === undefined || !info.isFile() || info.size > MAX_MANIFEST_BYTES) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(await readFile(path, 'utf8'));
    } catch {
        return null;
    }
    if (typeof parsed !== 'object' || parsed === null) return null;
    const latest = (parsed as { latest?: unknown }).latest;
    if (typeof latest !== 'object' || latest === null) return null;
    const row = latest as Record<string, unknown>;
    const apks = Array.isArray(row.apks) ? row.apks : [];
    const first = apks.find(item => typeof item === 'object' && item !== null) as Record<string, unknown> | undefined;
    if (typeof row.version_code !== 'number' || typeof row.version_name !== 'string') return null;
    return {
        version_code: row.version_code,
        version_name: row.version_name,
        size: typeof first?.size === 'number' ? first.size : 0,
        sha256: typeof first?.sha256 === 'string' ? first.sha256 : '',
        staged_at: typeof row.published_at === 'string' ? row.published_at : null,
        notes: typeof row.notes === 'string' ? row.notes : '',
        abi: typeof first?.abi === 'string' ? first.abi : 'universal',
        min_supported_version_code:
            typeof (parsed as { min_supported_version_code?: unknown }).min_supported_version_code === 'number'
                ? (parsed as { min_supported_version_code: number }).min_supported_version_code
                : 0,
    };
}

/**
 * 每个分发目录的串行锁。
 *
 * 暂存是「读现有清单 → 判版本 → 复制 → 写清单」的读改写序列：并发调用会互相
 * 覆盖（并且旧实现用固定 `.tmp` 名，两个调用会同时写同一个临时文件）。锁按
 * 频道粒度，跨频道互不影响；进程内足够——不引入跨进程文件锁，因为桌面侧只有
 * 本进程会写这个目录。
 */
const channelLocks = new Map<string, Promise<void>>();

/**
 * 在频道锁内执行一段读改写。
 * @param key - 锁键（分发根目录 + 频道）。
 * @param run - 临界区。
 * @returns 临界区返回值；异常原样抛出，且不会卡住后续调用。
 */
async function withChannelLock<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = channelLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolveGate => {
        release = resolveGate;
    });
    const chained = previous.then(() => gate);
    channelLocks.set(key, chained);
    await previous;
    try {
        return await run();
    } finally {
        release();
        if (channelLocks.get(key) === chained) channelLocks.delete(key);
    }
}

/**
 * 流式计算文件 SHA-256。
 *
 * 暂存的 APK 上限 300MB：整份 `readFile` 会把内容全读进内存（还会与并发复制叠加）。
 * @param path - 文件路径。
 * @returns 小写十六进制摘要。
 */
async function sha256OfFile(path: string): Promise<string> {
    const hash = createHash('sha256');
    await new Promise<void>((resolveDone, reject) => {
        const stream = createReadStream(path);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('end', () => resolveDone());
        stream.on('error', reject);
    });
    return hash.digest('hex');
}

/**
 * 清理同频道的历史 APK，只保留当前与上一版。
 *
 * 资产名带摘要前缀后每版都是新文件；不清理会让分发目录无限增长。
 * @param channelDir - 频道目录。
 * @param keep - 需要保留的文件名。
 */
async function pruneAssets(channelDir: string, keep: string): Promise<void> {
    const entries = await readdir(channelDir).catch(() => [] as string[]);
    const apks = entries.filter(name => name.toLowerCase().endsWith('.apk') && name !== keep);
    if (apks.length <= 1) return;
    const mtimes = await Promise.all(
        apks.map(async name => {
            const info = await stat(join(channelDir, name)).catch(() => undefined);
            return { name, mtime: info?.mtimeMs ?? 0 };
        })
    );
    // 留最新的一份（通常是上一版）作为回滚位，其余删除；失败不影响本次暂存。
    mtimes.sort((a, b) => b.mtime - a.mtime);
    for (const entry of mtimes.slice(1)) {
        await rm(join(channelDir, entry.name), { force: true }).catch(() => {});
    }
}

/**
 * 把一个已构建的 APK 复制进分发目录并原子替换清单。
 *
 * @param input - 分发目录、频道与版本事实（由 owner 提供）。
 * @returns 暂存后的文件路径、大小与摘要。
 * @throws ProtocolError `INVALID_REQUEST`（入参不合法/不降级/非 apk/超大）、`NOT_FOUND`（APK 不存在）。
 */
export async function stageUpdate(input: StageUpdateInput): Promise<StageUpdateResult> {
    if (typeof input.apkPath !== 'string' || input.apkPath.trim() === '') return fail('INVALID_REQUEST');
    if (!Number.isInteger(input.versionCode) || input.versionCode <= 0) return fail('INVALID_REQUEST');
    if (typeof input.versionName !== 'string' || input.versionName.trim() === '') return fail('INVALID_REQUEST');
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(input.channel)) return fail('INVALID_REQUEST');
    const notes = typeof input.notes === 'string' ? input.notes : '';
    if (Buffer.byteLength(notes, 'utf8') > MAX_NOTES_BYTES) return fail('INVALID_REQUEST');
    if (extname(input.apkPath).toLowerCase() !== '.apk') return fail('INVALID_REQUEST');

    const source = resolve(input.apkPath);
    const info = await stat(source).catch(() => undefined);
    if (info === undefined || !info.isFile()) return fail('NOT_FOUND');
    if (info.size <= 0 || info.size > MAX_APK_BYTES) return fail('INVALID_REQUEST');

    // 版本判定与文件写入必须在同一把锁内完成：否则两个并发暂存会读到同一个
    // 「当前版本」，双双通过「不降级」检查后互相覆盖清单。
    return withChannelLock(`${resolve(input.root)}|${input.channel}`, async () => {
        const previous = await readStagedRelease(input.root, input.channel);
        if (previous !== null) {
            // 降级永远拒绝；同版本需要显式 force（重发场景）。
            if (input.versionCode < previous.version_code) return fail('INVALID_REQUEST');
            if (input.versionCode === previous.version_code && !input.force) return fail('INVALID_REQUEST');
        }

        const channelDir = join(input.root, input.channel);
        await mkdir(channelDir, { recursive: true });
        // 先按内容摘要算出文件名，再复制：同名同内容的重复发布不会产生孤儿文件。
        const digest = await sha256OfFile(source);
        const name = `dsh-mobile-${input.versionCode}-${digest.slice(0, 8)}-universal.apk`;
        const target = join(channelDir, name);
        // 唯一临时名：并发/残留的旧实现都写 `${target}.tmp`，会互相踩。
        const partial = `${target}.${randomUUID()}.part`;
        try {
            await copyFile(source, partial);
            await rename(partial, target);
        } finally {
            await rm(partial, { force: true }).catch(() => {});
        }
        const stagedAt = new Date().toISOString();
        const minSupported = input.minSupportedVersionCode ?? previous?.min_supported_version_code ?? 0;
        const manifest = {
            schema: 1,
            channel: input.channel,
            generated_at: stagedAt,
            min_supported_version_code: minSupported,
            latest: {
                version_code: input.versionCode,
                version_name: input.versionName,
                published_at: stagedAt,
                min_sdk: 29,
                mandatory: false,
                rollout_percent: 100,
                notes,
                apks: [
                    {
                        abi: 'universal',
                        url: `${MANIFEST_BASE_PLACEHOLDER}/${input.channel}/${name}`,
                        size: info.size,
                        sha256: digest,
                    },
                ],
            },
        };
        const manifestPath = join(channelDir, 'manifest.json');
        const temp = `${manifestPath}.${randomUUID()}.tmp`;
        try {
            await writeFile(temp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
            // rename 覆盖：新版包已就位后才替换清单，客户端任何时刻读到的都是完整清单。
            await rename(temp, manifestPath);
        } finally {
            await rm(temp, { force: true }).catch(() => {});
        }
        // 清单只列当前版本：旧包留在目录里也不会被分发（路由只服务清单列举的资产）。
        await pruneAssets(channelDir, name);
        return { staged: true, path: target, size: info.size, sha256: digest, version_code: input.versionCode };
    });
}
