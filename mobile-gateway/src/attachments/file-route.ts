/**
 * 工作区图片路由（wire minor 12）：按**绝对本地路径**把一张图片字节交给手机。
 *
 * 为什么需要它：模型常把截图写成 Markdown 绝对路径（`![x](D:\proj\.shots\a.png)`）。
 * 桌面端有 owner 身份的 `/api/file` 能解释这种写法，手机没有——于是历史里只剩
 * "图片未加载"。这条路由是设备侧的最小补齐：只读、只给图片、只给该设备被授权的
 * 工作区内的文件。
 *
 * 授权边界刻意**不**复用 DSH 的 `workspaceFiles`：那个服务按设计不做读包含
 * （"reads follow the composed filesystem's read access, including paths outside
 * the workspace"），拿它给设备用等于把整台机器的文件暴露给手机。这里的规则是：
 *
 *   1. `realpath` 解析后必须是**常规文件**；
 *   2. 必须落在该设备 `workspace_ids` 对应的工作区根目录（同样 `realpath`）之内，
 *      符号链接因此骗不过去；**相对路径**只落在请求指定的那一个工作区之内；
 *   3. 扩展名与文件头魔数必须一致地表明是白名单里的图片格式；
 *   4. 单张 ≤ 8 MiB（与附件读取同一量级）。
 *
 * 响应带内容摘要 ETag：内容不可寻址（同一路径会被覆盖——模型每改一版就重生成同一张
 * 截图），所以既不能 `immutable`，也不能给一段"新鲜期"：缓存必须每次用 ETag 重新校验，
 * 变了立刻换新字节。`no-cache` 正是这个意思，而不是"不许缓存"。
 *
 * @module dsh-remote/attachments/file-route
 */

import { createHash } from 'node:crypto';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { LOG_CODES } from '../../protocol/src/index.ts';
import type { LogHub } from '../diagnostics/log-hub.ts';
import { traceOfHeaders, type LogRequestScope } from '../diagnostics/request-scope.ts';
import { isTextPath, MAX_TEXT_BYTES } from '../deliverables/file-kinds.ts';

/** 路由前缀；lan-proxy 只转发 `/dsh-remote/`，所以它天然只对局域网/配对入口可见。 */
export const FILE_PREFIX = '/dsh-remote/files/';

/** 只放行这几种图片：与附件读取的白名单一致。 */
const MEDIA_BY_EXTENSION = new Map<string, string>([
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.webp', 'image/webp'],
    ['.gif', 'image/gif'],
]);

/** 单张图片的字节上限。 */
const MAX_BYTES = 8 * 1024 * 1024;

/** 并发读取上限；超出直接 429，不让一串大图把宿主拖住。 */
const DEFAULT_MAX_READS = 4;

/** 设备身份：只取日志与授权需要的字段。 */
export interface FileRouteIdentity {
    device_id: string;
}

/**
 * 一个被授权的工作区：id 与本地根目录。
 *
 * 为什么需要 id：模型写进回答的图片地址经常是**相对路径**
 * （`![x](test/visual/a.png)`）——桌面端按会话所属工作区解析，手机端只有这条
 * 路由，所以必须能说清"相对于哪个工作区"。只传根目录会泄露本机路径，也会让
 * 两个工作区里的同名文件无法区分（wire minor 16）。
 */
export interface FileRoot {
    workspace_id: string;
    path: string;
}

/** 一次请求解析出的目标。 */
interface FileTarget {
    path: string;
    /** 相对路径时必填；绝对路径时忽略。 */
    workspace_id?: string;
    /** 读取语义：缺省是图片；`text` 走文本读取（截断、UTF-8、二进制拒绝）。 */
    kind?: 'text';
}

/** 读取结果：字节与由扩展名判定、再用魔数核对过的媒体类型。 */
interface FileBytes {
    bytes: Uint8Array;
    mediaType: string;
    /** 文本预览是否被截断（响应带 `x-file-truncated`）。 */
    truncated?: boolean;
}

/** 可预期的失败：带 HTTP 状态与稳定 code。 */
class FileFailure extends Error {
    readonly code: string;
    readonly status: number;

    constructor(code: string, status: number, message: string) {
        super(message);
        this.code = code;
        this.status = status;
    }
}

export interface FileRouteOptions {
    /** 设备令牌 → 身份；无效返回 undefined。 */
    authenticate: (token: string) => FileRouteIdentity | undefined;
    /**
     * 该设备被授权的工作区根目录（绝对路径）。
     *
     * 每次请求解析：工作区与授权都会变，不能在插件激活期固定下来。
     */
    rootsOf: (deviceId: string) => readonly FileRoot[];
    /** 日志中枢；省略则不记录。 */
    logs?: LogHub;
    /** 并发读取上限；默认 {@link DEFAULT_MAX_READS}。 */
    maxReads?: number;
    /** 读文件实现（测试注入）；默认 `node:fs/promises`。 */
    readFile?: (path: string) => Promise<Uint8Array>;
    /** `realpath` 实现（测试注入）。 */
    resolve?: (path: string) => Promise<string>;
    /** 只读文件头部的实现（文本预览）；默认用 `open` + `read`，绝不为预览整读大文件。 */
    readHead?: (path: string, maxBytes: number) => Promise<Uint8Array>;
}

/** 请求方法是否被支持（只读路由）。 */
const METHODS = new Set(['GET', 'HEAD']);

export class WorkspaceFileRoute {
    private readonly authenticate: FileRouteOptions['authenticate'];
    private readonly rootsOf: FileRouteOptions['rootsOf'];
    private readonly logs: LogHub | undefined;
    private readonly maxReads: number;
    private readonly readFile: (path: string) => Promise<Uint8Array>;
    private readonly resolve: (path: string) => Promise<string>;
    private readonly readHead: (path: string, maxBytes: number) => Promise<Uint8Array>;
    private active = 0;

    constructor(options: FileRouteOptions) {
        this.authenticate = options.authenticate;
        this.rootsOf = options.rootsOf;
        this.logs = options.logs;
        this.maxReads = options.maxReads ?? DEFAULT_MAX_READS;
        this.readFile = options.readFile ?? (async path => readFile(path));
        this.resolve = options.resolve ?? (async path => realpath(path));
        this.readHead =
            options.readHead ??
            (async (path, maxBytes) => {
                const handle = await open(path, 'r');
                try {
                    const buffer = Buffer.alloc(maxBytes);
                    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
                    return buffer.subarray(0, bytesRead);
                } finally {
                    await handle.close();
                }
            });
    }

    /**
     * 处理一次请求。
     * @param request - 宿主 HTTP 请求。
     * @param response - 宿主 HTTP 响应。
     */
    async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const context = traceOfHeaders(request.headers);
        const method = (request.method ?? 'GET').toUpperCase();
        if (!METHODS.has(method)) {
            response.setHeader('allow', 'GET, HEAD');
            response.writeHead(405);
            response.end();
            return;
        }
        if (this.active >= this.maxReads) {
            this.reject(response, 429, 'TOO_MANY_READS', context);
            return;
        }
        const identity = this.identityOf(request.headers.authorization);
        if (identity === undefined) {
            this.reject(response, 401, 'UNAUTHORIZED', context);
            return;
        }
        this.active += 1;
        try {
            const target = this.parseRequest(request.url ?? '');
            if (target === null) throw new FileFailure('INVALID_PATH', 400, 'unsupported request shape');
            const { bytes, mediaType, truncated } = await this.read(identity, target, context);
            const etag = `"${createHash('sha256').update(bytes).digest('hex')}"`;
            const headers = {
                'content-type': mediaType,
                'content-length': String(bytes.byteLength),
                etag,
                // 同一路径的字节会被覆盖（截图重生成或代码改动），所以不能让任何缓存把它当新鲜副本存一天；
                // 每次都带 ETag 回来校验，没变时 304 几乎没有成本。
                'cache-control': 'private, no-cache',
                'x-content-type-options': 'nosniff',
                ...(truncated === true ? { 'x-file-truncated': '1' } : {}),
            };
            if (this.matchesEtag(request.headers['if-none-match'], etag)) {
                this.note(LOG_CODES.attachmentRead, { bytes: bytes.byteLength, cached: true }, 'debug', context);
                response.writeHead(304, { etag, 'cache-control': headers['cache-control'] });
                response.end();
                return;
            }
            this.note(LOG_CODES.attachmentRead, { bytes: bytes.byteLength, cached: false }, 'debug', context);
            response.writeHead(200, headers);
            if (method === 'HEAD') response.end();
            else response.end(Buffer.from(bytes));
        } catch (error) {
            const failure =
                error instanceof FileFailure ? error : new FileFailure('INTERNAL_ERROR', 500, error instanceof Error ? error.message : String(error));
            this.reject(response, failure.status, failure.code, context);
        } finally {
            this.active -= 1;
        }
    }

    /** 按授权规则读出字节；任何一条不满足都抛 {@link FileFailure}。 */
    private async read(identity: FileRouteIdentity, target: FileTarget, context: LogRequestScope): Promise<FileBytes> {
        if (target.kind === 'text') {
            // 文本白名单先判，连 stat 都不做；不是文本 → 415，与图片的失败形状一致。
            if (!isTextPath(target.path)) {
                throw new FileFailure('UNSUPPORTED_MEDIA_TYPE', 415, 'only whitelisted text types are served');
            }
            const located = await this.locate(identity, target, context);
            return this.readText(located.file, located.size);
        }
        const dot = target.path.lastIndexOf('.');
        const mediaType = dot < 0 ? undefined : MEDIA_BY_EXTENSION.get(target.path.slice(dot).toLowerCase());
        // 不是白名单扩展名 → 直接 415，连 stat 都不做：图片分支只服务图片。
        if (mediaType === undefined) throw new FileFailure('UNSUPPORTED_MEDIA_TYPE', 415, 'only whitelisted image types are served');
        const located = await this.locate(identity, target, context);
        if (located.size > MAX_BYTES) throw new FileFailure('FILE_TOO_LARGE', 413, `image exceeds ${MAX_BYTES} bytes`);
        const bytes = await this.readFile(located.file);
        // 扩展名声明一种格式、字节却是另一种，就不发出去：手机不该拿到"打不开的图片"。
        if (!this.sniffsAs(bytes, mediaType)) {
            throw new FileFailure('UNSUPPORTED_MEDIA_TYPE', 415, 'bytes do not look like the declared image type');
        }
        return { bytes, mediaType };
    }

    /**
     * 解析路径并完成授权判定：常规文件、落在被授权工作区内。
     *
     * 图片与文本共用这一段；体积上限由各自分支处理（图片 413，文本截断）。
     */
    private async locate(identity: FileRouteIdentity, target: FileTarget, context: LogRequestScope): Promise<{ file: string; size: number }> {
        const roots = this.rootsOf(identity.device_id);
        if (roots.length === 0) throw new FileFailure('PATH_OUTSIDE_WORKSPACE', 403, 'device has no workspace grants');
        // 相对路径：必须指明相对于哪个工作区，且只在这一个工作区之内解析。
        // 绝对路径：设备可能同时被授权多个工作区，落在任一个里即可。
        const scoped = isAbsolute(target.path) ? undefined : this.rootFor(roots, target.workspace_id);
        const candidate = scoped === undefined ? target.path : join(scoped.path, target.path);
        let file: string;
        try {
            file = await this.resolve(candidate);
        } catch {
            throw new FileFailure('FILE_NOT_FOUND', 404, 'path does not resolve');
        }
        const info = await stat(file).catch(() => undefined);
        if (info === undefined) throw new FileFailure('FILE_NOT_FOUND', 404, 'path does not exist');
        if (!info.isFile()) throw new FileFailure('NOT_A_FILE', 404, 'path is not a regular file');
        const allowed = await this.insideAnyRoot(file, scoped === undefined ? roots.map(root => root.path) : [scoped.path]);
        if (!allowed) {
            this.note(LOG_CODES.attachmentRejected, { code: 'PATH_OUTSIDE_WORKSPACE' }, 'warn', context);
            throw new FileFailure('PATH_OUTSIDE_WORKSPACE', 403, 'path is outside the granted workspaces');
        }
        return { file, size: info.size };
    }

    /**
     * 读一段有界文本：只读头部，超限按行截断，二进制/非 UTF-8 一律 415。
     *
     * 不整读文件：预览 10 GB 日志不能把宿主内存拖垮；`readHead` 只分配上限大小。
     */
    private async readText(file: string, size: number): Promise<FileBytes> {
        const head = await this.readHead(file, MAX_TEXT_BYTES);
        // 文件在 stat 与 read 之间长大时，读满上限也按截断处理；反之亦然。
        const truncated = size > MAX_TEXT_BYTES || head.byteLength >= MAX_TEXT_BYTES;
        if (this.looksBinary(head)) {
            throw new FileFailure('UNSUPPORTED_MEDIA_TYPE', 415, 'file is not UTF-8 text');
        }
        const bytes = this.textSlice(head, truncated);
        return {
            bytes,
            mediaType: 'text/plain; charset=utf-8',
            ...(truncated ? { truncated: true } : {}),
        };
    }

    /** 前 8 KiB 出现 NUL 就按二进制处理：不允许把二进制当文本塞给手机。 */
    private looksBinary(bytes: Uint8Array): boolean {
        const limit = Math.min(bytes.length, 8192);
        for (let index = 0; index < limit; index++) {
            if (bytes[index] === 0) return true;
        }
        return false;
    }

    /**
     * 截到合法 UTF-8 边界。
     *
     * 超限时优先退到最后一个换行（代码/日志截断在行边界更好读）；退不到再按字节
     * 回退，每次最多 3 字节，保证不会把一个多字节字符切成两半。
     */
    private textSlice(bytes: Uint8Array, truncated: boolean): Uint8Array {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        if (!truncated) {
            // 完整文件：不能为了"看起来像文本"截掉坏字节，直接 415。
            try {
                decoder.decode(bytes);
                return bytes;
            } catch {
                throw new FileFailure('UNSUPPORTED_MEDIA_TYPE', 415, 'file is not UTF-8 text');
            }
        }
        let end = bytes.length;
        const newline = bytes.lastIndexOf(0x0a);
        if (newline > 0) end = newline + 1;
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                decoder.decode(bytes.subarray(0, end));
                return bytes.subarray(0, end);
            } catch {
                if (end === 0) break;
                end -= 1;
            }
        }
        throw new FileFailure('UNSUPPORTED_MEDIA_TYPE', 415, 'file is not UTF-8 text');
    }

    /**
     * 相对路径的基准工作区。
     *
     * 三个失败各自有明确的状态码：没说是哪个工作区 → 400（请求形状不对），
     * 说的那个不在这台设备的授权里 → 403（越权），都不是"随便猜一个"。
     */
    private rootFor(roots: readonly FileRoot[], workspaceId: string | undefined): FileRoot {
        if (workspaceId === undefined || workspaceId === '') {
            throw new FileFailure('INVALID_PATH', 400, 'relative path requires workspace_id');
        }
        const root = roots.find(item => item.workspace_id === workspaceId);
        if (root === undefined) {
            throw new FileFailure('PATH_OUTSIDE_WORKSPACE', 403, 'workspace is not granted to this device');
        }
        return root;
    }

    /** 解析路径与查询参数：`/dsh-remote/files/v1?path=<路径>&workspace_id=<可选>`。 */
    private parseRequest(rawUrl: string): FileTarget | null {
        const [rawPath = '', rawQuery = ''] = rawUrl.split('?');
        if (rawPath !== '/dsh-remote/files/v1' && rawPath !== '/dsh-remote/files/v1/') return null;
        let path: string | undefined;
        let workspaceId: string | undefined;
        let kind: FileTarget['kind'];
        for (const pair of rawQuery.split('&')) {
            if (pair === '') continue;
            const index = pair.indexOf('=');
            if (index < 0) return null;
            const key = pair.slice(0, index);
            const raw = pair.slice(index + 1).replace(/\+/g, ' ');
            let value: string;
            try {
                value = decodeURIComponent(raw);
            } catch {
                return null;
            }
            if (key === 'path') path = value;
            else if (key === 'workspace_id') workspaceId = value;
            else if (key === 'kind') {
                // 只认 `text`；未知取值不是"忽略"，而是请求形状不对，避免拼错的参数被当成图片请求。
                if (value !== 'text') return null;
                kind = 'text';
            }
            // 未知参数一律忽略：老客户端不会带它们，新参数也要能向前兼容。
        }
        if (path === undefined || path === '' || path.includes('\0')) return null;
        if (workspaceId !== undefined && (workspaceId.includes('\0') || workspaceId.length > 200)) return null;
        // 绝对路径照旧；相对路径也接受，但由 `read()` 要求带 workspace_id——
        // 形状校验放那里，才能给出「缺 workspace_id」这个明确原因。
        return {
            path,
            ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
            ...(kind === undefined ? {} : { kind }),
        };
    }

    /** 目标是否落在任一工作区根目录内（`realpath` 之后再比，符号链接无处可逃）。 */
    private async insideAnyRoot(file: string, roots: readonly string[]): Promise<boolean> {
        for (const raw of roots) {
            let root: string;
            try {
                root = await this.resolve(raw);
            } catch {
                continue;
            }
            // Windows 路径大小写不敏感：比较前统一小写，否则同一目录会被判成"在外面"。
            const normalize = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);
            const rel = relative(normalize(root), normalize(file));
            if (rel === '') return false; // 目录本身不是图片文件
            if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
            return true;
        }
        return false;
    }

    /** 文件头魔数是否与声明的类型一致。 */
    private sniffsAs(bytes: Uint8Array, mediaType: string): boolean {
        const startsWith = (...expected: number[]): boolean => expected.every((value, index) => bytes[index] === value);
        if (mediaType === 'image/png') return startsWith(0x89, 0x50, 0x4e, 0x47);
        if (mediaType === 'image/jpeg') return startsWith(0xff, 0xd8, 0xff);
        if (mediaType === 'image/gif') return startsWith(0x47, 0x49, 0x46);
        if (mediaType === 'image/webp') {
            // 'RIFF' + 4 字节长度 + 'WEBP'
            return startsWith(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
        }
        return false;
    }

    /** `If-None-Match` 是否命中。 */
    private matchesEtag(header: string | string[] | undefined, etag: string): boolean {
        const value = Array.isArray(header) ? header.join(',') : header;
        if (typeof value !== 'string') return false;
        return value.trim() === '*' || value.split(',').some(item => item.trim() === etag);
    }

    /** `Authorization: Bearer <token>` → 设备身份。 */
    private identityOf(authorization: string | undefined): FileRouteIdentity | undefined {
        if (typeof authorization !== 'string' || !/^Bearer [A-Za-z0-9_-]+$/.test(authorization)) return undefined;
        try {
            return this.authenticate(authorization.slice('Bearer '.length));
        } catch {
            return undefined;
        }
    }

    /** 记录一条插件日志；日志自身失败绝不影响响应。 */
    private note(code: string, data: Record<string, unknown>, level: 'debug' | 'info' | 'warn', context: LogRequestScope): void {
        try {
            this.logs?.plugin(code, data, { level, scope: 'attachment', context });
        } catch {
            // 记录失败不外溢。
        }
    }

    /** 统一错误体，与附件读取保持同一形状。 */
    private reject(response: ServerResponse, status: number, code: string, context: LogRequestScope): void {
        this.note(LOG_CODES.attachmentRejected, { code, status }, status === 401 || status === 404 ? 'debug' : 'warn', context);
        if (response.headersSent) {
            if (!response.writableEnded) response.end();
            return;
        }
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ ok: false, error: { code } }));
    }
}
