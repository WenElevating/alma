/**
 * 更新分发：把发布脚本产出的 APK 与 manifest 暴露给已配对设备。
 *
 * 为什么在插件里而不是公网静态源：这个客户端存在的理由就是连桌面，所以
 * 「已配对的桌面」是最自然的更新源 —— 不需要域名、证书、对象存储，也不
 * 需要为「谁维护托管」留一个悬而未决的运营问题。
 *
 * 设计约束：
 * - **只读**：不写任何文件、不接受上传；暂存由发布脚本或 owner RPC 完成。
 * - **只服务清单列举的资产**：目录里其它文件（旧版本包、临时文件）不可达，
 *   目录枚举从根上不存在。
 * - **鉴权复用设备 Bearer**：与设备 RPC 同一套身份，设备被撤销后立刻 401。
 * - **明文 HTTP 是既定形态**（局域网）：完整性由手机端安装前的五道预检兜底，
 *   中间人最多能塞一个装不上的包。
 * - **不实现 `If-Range`**：客户端续传时会带 manifest 的 ETag，语义不符；续传
 *   正确性由客户端 `.meta`（url/size/sha256/etag）与 `Content-Range` 起点共同
 *   保证（见 docs/mobile-contract.md 的更新分发章节）。
 *
 * 路由（platform 目前只认 `android`）：
 *   GET|HEAD /dsh-remote/updates/android/<channel>/manifest.json
 *   GET|HEAD /dsh-remote/updates/android/<channel>/<asset>.apk
 *
 * @module dsh-remote/updates/update-feed
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdirSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join, sep } from 'node:path';
import { LOG_CODES } from '../../protocol/src/index.ts';
import type { LogHub } from '../diagnostics/log-hub.ts';
import { traceOfHeaders, type LogRequestScope } from '../diagnostics/request-scope.ts';

/** 更新分发路由前缀；lan-proxy 只转发 `/dsh-remote/`，所以它天然只对局域网可见。 */
export const UPDATE_PREFIX = '/dsh-remote/updates/';

/** 清单里的基址占位符；发布脚本用它，插件在服务时改写成相对路径。 */
export const MANIFEST_BASE_PLACEHOLDER = '__BASE__';

/** 清单改写后的相对基址（手机按来源地址解析）。 */
const RELATIVE_BASE = '/dsh-remote/updates/android';

/** 频道名：小写字母开头，允许数字与连字符。 */
const CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** 清单体上限，与手机端解析器一致。 */
const MAX_MANIFEST_BYTES = 128 * 1024;

/** 设备身份：只取分发需要的字段。 */
export interface UpdateFeedIdentity {
    device_id: string;
}

/** 分发器的构造入参。 */
export interface UpdateFeedOptions {
    /** 分发根目录；URL 里的 `android` 段映射到这里（平台命名空间，不是目录层级）。 */
    root: string;
    /** 设备令牌 → 身份；无效返回 undefined。 */
    authenticate: (token: string) => UpdateFeedIdentity | undefined;
    /** 日志中枢；省略则不记录（测试与最小装配用）。 */
    logs?: LogHub;
    /** 并发 APK 流上限；超出回 429。 */
    maxStreams?: number;
}

/** 一次请求解析出的路由意图。 */
type Route = { kind: 'manifest'; channel: string } | { kind: 'asset'; channel: string; file: string };

/** 单区间结果；`invalid` 表示请求的区间不可满足。 */
type RangeResult = { start: number; end: number } | 'invalid' | null;

/**
 * 只读更新分发器。
 *
 * 一个实例服务一个分发目录；并发计数在实例内，随插件生命周期结束。
 */
export class UpdateFeed {
    private readonly root: string;
    private readonly authenticate: (token: string) => UpdateFeedIdentity | undefined;
    private readonly logs?: LogHub;
    private readonly maxStreams: number;
    private activeStreams = 0;

    constructor(options: UpdateFeedOptions) {
        this.root = options.root;
        this.authenticate = options.authenticate;
        this.logs = options.logs;
        this.maxStreams = options.maxStreams ?? 2;
    }

    /** 现有频道（诊断用；目录不存在时为空）。 */
    channels(): string[] {
        try {
            return readdirSync(this.root, { withFileTypes: true })
                .filter(entry => entry.isDirectory() && CHANNEL_PATTERN.test(entry.name))
                .map(entry => entry.name)
                .sort();
        } catch {
            return [];
        }
    }

    /**
     * 处理一次请求；永不抛出（失败都落到状态码与日志上）。
     * @param request - 设备请求（lan-proxy 转发或回环直连）。
     * @param response - 响应对象。
     */
    async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const startedAt = Date.now();
        const method = request.method ?? 'GET';
        const route = this.routeOf(request.url ?? '/');
        const headers = request.headers;
        const trace = traceOfHeaders(headers);
        if (route === null) return this.reject(response, 404, 'NOT_FOUND', { ...trace });
        if (method !== 'GET' && method !== 'HEAD') {
            response.setHeader('allow', 'GET, HEAD');
            return this.reject(response, 405, 'METHOD_NOT_ALLOWED', { ...trace });
        }
        const identity = this.identityOf(headers.authorization);
        if (identity === undefined) {
            return this.reject(response, 401, 'UNAUTHORIZED', { ...trace });
        }
        const context: LogRequestScope = { ...trace, device_id: identity.device_id, method };
        try {
            if (route.kind === 'manifest') {
                await this.serveManifest(request, response, route.channel, context, method);
            } else {
                await this.serveAsset(request, response, route.channel, route.file, context, method, startedAt);
            }
        } catch (error) {
            const code = error instanceof UpdateFeedError ? error.code : 'INTERNAL_ERROR';
            const status = error instanceof UpdateFeedError ? error.status : 500;
            this.reject(response, status, code, context);
        }
    }

    /** 路径解析：只接受 `/dsh-remote/updates/android/<channel>/<file>`，其它一律 null。 */
    private routeOf(rawUrl: string): Route | null {
        const rawPath = rawUrl.split('?')[0] ?? '';
        let path: string;
        try {
            path = decodeURIComponent(rawPath);
        } catch {
            return null;
        }
        // 解码后再挡一次：%2e%2e、%2f、反斜杠与 NUL 都在这里被拒绝。
        if (path.includes('\0') || path.includes('\\')) return null;
        const segments = path.split('/');
        // ['', 'dsh-remote', 'updates', 'android', channel, file]
        if (segments.length !== 6) return null;
        const [, first, second, platform, channel, file] = segments;
        if (first !== 'dsh-remote' || second !== 'updates' || platform !== 'android') return null;
        if (!CHANNEL_PATTERN.test(channel)) return null;
        if (file === '.' || file === '..' || file.length > 128) return null;
        if (file === 'manifest.json') return { kind: 'manifest', channel };
        if (!file.endsWith('.apk') || basename(file) !== file) return null;
        return { kind: 'asset', channel, file };
    }

    /** `Authorization: Bearer <token>` → 设备身份。 */
    private identityOf(authorization: string | undefined): UpdateFeedIdentity | undefined {
        if (typeof authorization !== 'string' || !/^Bearer [A-Za-z0-9_-]+$/.test(authorization)) return undefined;
        try {
            return this.authenticate(authorization.slice('Bearer '.length));
        } catch {
            return undefined;
        }
    }

    /** 清单：`__BASE__` 改写成相对基址，支持 ETag/304。 */
    private async serveManifest(request: IncomingMessage, response: ServerResponse, channel: string, context: LogRequestScope, method: string): Promise<void> {
        const body = await this.manifestBody(channel).catch(error => {
            if (error instanceof UpdateFeedError) throw error;
            throw new UpdateFeedError('NOT_FOUND', 404, 'no manifest');
        });
        const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
        const ifNoneMatch = request.headers['if-none-match'];
        const matches = typeof ifNoneMatch === 'string' && (ifNoneMatch.trim() === '*' || ifNoneMatch.split(',').some(value => value.trim() === etag));
        if (matches) {
            response.writeHead(304, { etag, 'cache-control': 'no-store' });
            response.end();
            this.note(LOG_CODES.updateFeedManifest, { channel, status: 304, bytes: 0 }, 'debug', context);
            return;
        }
        response.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': Buffer.byteLength(body),
            'cache-control': 'no-store',
            etag,
        });
        response.end(method === 'HEAD' ? undefined : body);
        this.note(LOG_CODES.updateFeedManifest, { channel, status: 200, bytes: Buffer.byteLength(body) }, 'debug', context);
    }

    /** APK：单区间 Range、并发上限、只服务清单列举的文件。 */
    private async serveAsset(
        request: IncomingMessage,
        response: ServerResponse,
        channel: string,
        file: string,
        context: LogRequestScope,
        method: string,
        startedAt: number
    ): Promise<void> {
        const manifest = await this.manifestBody(channel).catch(error => {
            if (error instanceof UpdateFeedError) throw error;
            throw new UpdateFeedError('NOT_FOUND', 404, 'no manifest');
        });
        if (!assetFilesOf(manifest).has(file)) throw new UpdateFeedError('NOT_FOUND', 404, 'asset not listed');
        const path = await this.resolveAsset(channel, file);
        const size = (await stat(path)).size;
        const range = parseRange(request.headers.range, size);
        if (range === 'invalid') {
            response.setHeader('content-range', `bytes */${size}`);
            throw new UpdateFeedError('RANGE_NOT_SATISFIABLE', 416, 'range');
        }
        if (this.activeStreams >= this.maxStreams) {
            response.setHeader('retry-after', '2');
            throw new UpdateFeedError('TOO_MANY_STREAMS', 429, 'busy');
        }
        const start = range === null ? 0 : range.start;
        const end = range === null ? size - 1 : range.end;
        const length = end - start + 1;
        const headers: Record<string, string | number> = {
            'content-type': 'application/vnd.android.package-archive',
            'accept-ranges': 'bytes',
            'cache-control': 'no-store',
            'content-length': length,
        };
        if (range !== null) headers['content-range'] = `bytes ${start}-${end}/${size}`;
        response.writeHead(range === null ? 200 : 206, headers);
        if (method === 'HEAD') {
            response.end();
            this.note(LOG_CODES.updateFeedApk, { channel, file, status: range === null ? 200 : 206, bytes: 0, ms: Date.now() - startedAt }, 'debug', context);
            return;
        }
        this.activeStreams += 1;
        try {
            await this.pipeFile(request, response, path, start, end);
        } finally {
            this.activeStreams -= 1;
        }
        this.note(LOG_CODES.updateFeedApk, { channel, file, status: range === null ? 200 : 206, bytes: length, ms: Date.now() - startedAt }, 'info', context);
    }

    /**
     * 把区间写到响应；客户端断开即停止读盘。
     * @param request - 用于感知连接中断。
     * @param response - 目标响应。
     * @param path - 已校验的绝对路径。
     * @param start - 起始字节（含）。
     * @param end - 结束字节（含）。
     */
    private pipeFile(request: IncomingMessage, response: ServerResponse, path: string, start: number, end: number): Promise<void> {
        return new Promise<void>(resolve => {
            const stream = createReadStream(path, { start, end });
            let settled = false;
            const done = (): void => {
                if (settled) return;
                settled = true;
                stream.destroy();
                resolve();
            };
            response.on('close', done);
            request.on('aborted', done);
            stream.on('error', () => {
                if (!response.writableEnded) response.destroy();
                done();
            });
            stream.on('end', done);
            stream.pipe(response);
        });
    }

    /**
     * 解析资产路径：清单已列举 + realpath 前缀双重校验。
     * @param channel - 频道目录名。
     * @param file - 清单里的文件名。
     */
    private async resolveAsset(channel: string, file: string): Promise<string> {
        const directory = await realpath(join(this.root, channel)).catch(() => undefined);
        if (directory === undefined) throw new UpdateFeedError('NOT_FOUND', 404, 'no channel');
        const path = await realpath(join(directory, file)).catch(() => undefined);
        if (path === undefined || !path.startsWith(directory + sep)) {
            throw new UpdateFeedError('NOT_FOUND', 404, 'outside root');
        }
        if (!path.endsWith('.apk')) throw new UpdateFeedError('NOT_FOUND', 404, 'not an apk');
        return path;
    }

    /** 读取清单并把 `__BASE__` 改写成相对基址；超限或非对象按 404 处理。 */
    private async manifestBody(channel: string): Promise<string> {
        const path = join(this.root, channel, 'manifest.json');
        const info = await stat(path).catch(() => undefined);
        if (info === undefined || !info.isFile()) throw new UpdateFeedError('NOT_FOUND', 404, 'no manifest');
        if (info.size > MAX_MANIFEST_BYTES) throw new UpdateFeedError('NOT_FOUND', 404, 'manifest too large');
        const body = await readFile(path, 'utf8');
        const rewritten = body.split(MANIFEST_BASE_PLACEHOLDER).join(RELATIVE_BASE);
        try {
            const parsed: unknown = JSON.parse(rewritten);
            if (typeof parsed !== 'object' || parsed === null) throw new Error('shape');
        } catch {
            throw new UpdateFeedError('NOT_FOUND', 404, 'invalid manifest');
        }
        return rewritten;
    }

    /** 记录一条插件日志；日志自身失败绝不影响响应。 */
    private note(code: string, data: Record<string, unknown>, level: 'debug' | 'info' | 'warn', context: LogRequestScope): void {
        try {
            this.logs?.plugin(code, data, { level, scope: 'update', context });
        } catch {
            // 记录失败不外溢。
        }
    }

    /** 统一错误体，与公开路由保持同一形状；拒绝本身只记一条日志。 */
    private reject(response: ServerResponse, status: number, code: string, context: LogRequestScope): void {
        // 404 是常态（还没暂存版本、路径打错），记 debug；其余都是值得看的异常。
        this.note(LOG_CODES.updateFeedRejected, { code, status }, code === 'NOT_FOUND' ? 'debug' : 'warn', context);
        if (response.headersSent) {
            if (!response.writableEnded) response.end();
            return;
        }
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ ok: false, error: { code } }));
    }
}

/** 分发器内部的可预期失败。 */
class UpdateFeedError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(code: string, status: number, message: string) {
        super(message);
        this.code = code;
        this.status = status;
    }
}

/**
 * 清单里列举的 APK 文件名集合（只看 pathname 的最后一段）。
 * @param body - 已改写的清单文本。
 */
function assetFilesOf(body: string): Set<string> {
    const files = new Set<string>();
    try {
        const parsed = JSON.parse(body) as { latest?: { apks?: unknown } };
        const apks = parsed.latest?.apks;
        if (Array.isArray(apks)) {
            for (const item of apks) {
                if (typeof item !== 'object' || item === null) continue;
                const url = (item as { url?: unknown }).url;
                if (typeof url !== 'string') continue;
                const name = basename(url.split('?')[0] ?? '');
                if (name.endsWith('.apk')) files.add(name);
            }
        }
    } catch {
        // 解析失败按「没有资产」处理：调用方已经单独校验过清单形状。
    }
    return files;
}

/**
 * 解析单区间请求头。
 * @param header - `Range` 头原值。
 * @param size - 资产字节数。
 * @returns 区间、`invalid`（416）或缺席。
 */
export function parseRange(header: string | undefined, size: number): RangeResult {
    if (header === undefined || header === '') return null;
    if (!header.startsWith('bytes=')) return 'invalid';
    const spec = header.slice('bytes='.length).trim();
    // 多区间不支持：语义上允许，但客户端从不这么问，实现越简单越不容易出错。
    if (spec.includes(',')) return 'invalid';
    const match = /^(\d*)-(\d*)$/.exec(spec);
    if (match === null) return 'invalid';
    const [, startText, endText] = match;
    if (startText === '' && endText === '') return 'invalid';
    if (startText === '') {
        const suffix = Number(endText);
        if (!Number.isInteger(suffix) || suffix <= 0) return 'invalid';
        const start = Math.max(0, size - suffix);
        return { start, end: size - 1 };
    }
    const start = Number(startText);
    const end = endText === '' ? size - 1 : Math.min(Number(endText), size - 1);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= size) return 'invalid';
    return { start, end };
}
