/**
 * 附件上传：手机把图片字节流式交给宿主的 fileUploads 服务，拿回一次性回执。
 *
 * 为什么是"上传 + 回执"而不是把 base64 塞进 prompt：
 * - 控制帧上限 256KiB，一张手机照片就超；base64 还要再涨 33%。
 * - 宿主本来就为浏览器实现了这套流式入口（`fileUploads.uploadImageStream`），
 *   它负责按部署上限校验、归一化、内容寻址存储，并发放**会话作用域**的一次性回执。
 * - prompt 只带回执：`{type:'file', receiptId}` 由会话控制器解析成图片引用，
 *   客户端永远不需要（也不能）自己拼一个"引用"去指别人上传过的图。
 *
 * 与 `attachment-route.ts`（读）保持同一套约定：
 * - 复用设备 Bearer；撤销设备立刻 401。
 * - 惰性解析宿主服务：老宿主没装 `fileUploads` 时回 503，插件照常加载。
 * - 稳定错误码 + 统一 JSON 形状；日志不记内容。
 * - 有界并发（默认 2）；客户端断开即中止上传，不产生回执。
 *
 * 路由：
 *   POST /dsh-remote/uploads/v1/images?session_id=<id>&media_type=<image/...>&name=<urlencoded>
 *
 * @module dsh-remote/attachments/upload-route
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { LOG_CODES } from '../../protocol/src/index.ts';
import type { LogHub } from '../diagnostics/log-hub.ts';
import { traceOfHeaders, type LogRequestScope } from '../diagnostics/request-scope.ts';

/** 上传路由前缀；lan-proxy 只转发 `/dsh-remote/`，因此它天然只对入口可见。 */
export const UPLOAD_PREFIX = '/dsh-remote/uploads/';

/** 宿主 fileUploads 的最小窄接口（由消费方声明，不 import 宿主包内部类型）。 */
export interface ImageUploader {
    uploadImageStream(request: {
        sessionId: unknown;
        data: AsyncIterable<Uint8Array>;
        mediaType: string;
        signal: AbortSignal;
        name?: string;
    }): Promise<ImageUploadValue>;
}

/** 上传成功后的宿主返回值（字段名对齐 DSH 的 `ImageUploadValue`）。 */
export interface ImageUploadValue {
    receiptId: string;
    image: {
        attachmentId: string;
        mediaType: string;
        bytes: number;
        width: number;
        height: number;
        name?: string;
    };
}

/** 宿主当前部署的图片上限（来自 `ctx.attachments.imageLimits`）。 */
export interface UploadLimits {
    maxImageBytes: number;
    maxImagesPerMessage: number;
    maxMessageImageBytes: number;
    maxImagePixels: number;
    maxImageDimension: number;
    mediaTypes: readonly string[];
}

/** 设备身份与授权所需的上下文：由调用方给出，路由不猜。 */
export interface UploadIdentity {
    device_id: string;
    /**
     * 不透明载体：由调用方放自己的设备上下文，路由只负责原样传给 [UploadRouteOptions.authorize]。
     *
     * 这样路由层不需要 import 插件的鉴权类型，也不会把"授权怎么做"耦合进来。
     */
    context?: unknown;
}

export interface UploadRouteOptions {
    /** 惰性解析宿主上传服务；返回 undefined 时路由回 503。 */
    uploader: (() => ImageUploader | undefined) | undefined;
    /** 惰性解析宿主图片上限；解析失败按"没有该能力"处理。 */
    limits: (() => UploadLimits | undefined) | undefined;
    /** 设备令牌 → 身份。 */
    authenticate: (token: string) => UploadIdentity | undefined;
    /**
     * 会话授权：设备能不能往这个会话发东西。
     *
     * 返回 `false` 表示无权（403）；抛出或返回 `null` 表示会话不存在（404）。
     */
    authorize: (identity: UploadIdentity, sessionId: string) => Promise<boolean>;
    /** 日志中枢；省略则不记录。 */
    logs?: LogHub;
    /** 并发上传上限；超出回 429。 */
    maxStreams?: number;
}

/** 一次请求解析出的上传参数。 */
interface UploadRequest {
    sessionId: string;
    mediaType: string;
    name?: string;
}

/** 可预期的失败：带 HTTP 状态与稳定 code。 */
class UploadFailure extends Error {
    readonly code: string;
    readonly status: number;

    constructor(code: string, status: number, message: string) {
        super(message);
        this.code = code;
        this.status = status;
    }
}

const SESSION_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const STABLE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** 显示名上限：只是给人看的标签，不参与路径。 */
const MAX_NAME = 200;

export class UploadRoute {
    private readonly uploaderSource: UploadRouteOptions['uploader'];
    private readonly limitsSource: UploadRouteOptions['limits'];
    private readonly authenticate: UploadRouteOptions['authenticate'];
    private readonly authorize: UploadRouteOptions['authorize'];
    private readonly logs?: LogHub;
    private readonly maxStreams: number;
    private activeStreams = 0;

    constructor(options: UploadRouteOptions) {
        this.uploaderSource = options.uploader;
        this.limitsSource = options.limits;
        this.authenticate = options.authenticate;
        this.authorize = options.authorize;
        this.logs = options.logs;
        this.maxStreams = options.maxStreams ?? 2;
    }

    /**
     * 处理一次上传；永不抛出（失败都落到状态码与日志上）。
     * @param request - 设备请求（body 即图片字节）。
     * @param response - 响应对象。
     */
    async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const startedAt = Date.now();
        const method = request.method ?? 'GET';
        const trace = traceOfHeaders(request.headers);
        if (method !== 'POST') {
            response.setHeader('allow', 'POST');
            return this.reject(response, 405, 'METHOD_NOT_ALLOWED', { ...trace, method });
        }
        const identity = this.identityOf(request.headers.authorization);
        if (identity === undefined) return this.reject(response, 401, 'UNAUTHORIZED', { ...trace, method });
        const context: LogRequestScope = { ...trace, device_id: identity.device_id, method };
        const parsed = this.parseRequest(request.url ?? '/', this.resolveLimits());
        if (parsed instanceof UploadFailure) return this.reject(response, parsed.status, parsed.code, context);
        const limits = this.resolveLimits();
        const uploader = this.resolveUploader();
        if (limits === undefined || uploader === undefined) {
            return this.reject(response, 503, 'ATTACHMENT_UPLOAD_UNAVAILABLE', context);
        }
        // 会话必须是这个设备能控制的：回执是会话作用域的，越权上传等于占别人的队列。
        let allowed: boolean;
        try {
            allowed = await this.authorize(identity, parsed.sessionId);
        } catch {
            return this.reject(response, 404, 'SESSION_NOT_FOUND', context);
        }
        if (!allowed) return this.reject(response, 403, 'FORBIDDEN', context);

        const rawLength = request.headers['content-length'];
        // 没有长度就没法在落盘前判超限：直接拒，别让分块上传绕过体积闸门。
        if (rawLength === undefined) return this.reject(response, 411, 'LENGTH_REQUIRED', context);
        const length = Number(rawLength);
        if (!Number.isSafeInteger(length) || length < 0) {
            return this.reject(response, 400, 'INVALID_CONTENT_LENGTH', context);
        }
        if (length === 0) return this.reject(response, 400, 'EMPTY_BODY', context);
        const cap = Math.min(limits.maxImageBytes, limits.maxMessageImageBytes);
        if (length > cap) return this.reject(response, 413, 'IMAGE_TOO_LARGE', context);
        if (this.activeStreams >= this.maxStreams) {
            response.setHeader('retry-after', '2');
            return this.reject(response, 429, 'TOO_MANY_STREAMS', context);
        }

        const controller = new AbortController();
        const abort = (): void => controller.abort();
        request.once('aborted', abort);
        response.once('close', abort);
        this.activeStreams += 1;
        try {
            const value = await uploader.uploadImageStream({
                sessionId: parsed.sessionId,
                data: request,
                mediaType: parsed.mediaType,
                signal: controller.signal,
                ...(parsed.name === undefined ? {} : { name: parsed.name }),
            });
            const body = JSON.stringify({
                ok: true,
                receipt_id: value.receiptId,
                image: {
                    attachment_id: value.image.attachmentId,
                    media_type: value.image.mediaType,
                    bytes: value.image.bytes,
                    width: value.image.width,
                    height: value.image.height,
                    ...(value.image.name === undefined ? {} : { name: value.image.name }),
                },
            });
            response.writeHead(200, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
                'content-length': Buffer.byteLength(body),
            });
            response.end(body);
            this.note(
                LOG_CODES.attachmentUpload,
                {
                    session_id: parsed.sessionId,
                    media_type: parsed.mediaType,
                    bytes: value.image.bytes,
                    ms: Date.now() - startedAt,
                },
                'info',
                context
            );
        } catch (error) {
            const failure = uploadFailureOf(error);
            // 客户端自己断开不算"服务端拒绝"：记 debug，别污染告警。
            const aborted = controller.signal.aborted;
            this.reject(response, failure.status, failure.code, context, aborted ? 'debug' : 'warn');
            this.note(
                LOG_CODES.attachmentUploadRejected,
                {
                    code: failure.code,
                    status: failure.status,
                    aborted,
                    ms: Date.now() - startedAt,
                },
                aborted ? 'debug' : 'warn',
                context
            );
        } finally {
            request.off('aborted', abort);
            response.off('close', abort);
            this.activeStreams -= 1;
        }
    }

    /** 解析当前可用的上传服务；解析失败一律当作"没有"。 */
    private resolveUploader(): ImageUploader | undefined {
        const source = this.uploaderSource;
        if (typeof source !== 'function') return source;
        try {
            return source();
        } catch {
            return undefined;
        }
    }

    private resolveLimits(): UploadLimits | undefined {
        const source = this.limitsSource;
        if (source === undefined) return undefined;
        try {
            const limits = source();
            if (limits === undefined) return undefined;
            if (!(limits.mediaTypes?.length > 0) || !(limits.maxImageBytes > 0)) return undefined;
            return limits;
        } catch {
            return undefined;
        }
    }

    /**
     * 解析路径与查询参数。
     * @param rawUrl - 原始 URL（含查询串）。
     * @param limits - 宿主上限；媒体类型白名单以宿主为准。
     * @returns 上传参数，或可直接回给客户端的失败。
     */
    private parseRequest(rawUrl: string, limits: UploadLimits | undefined): UploadRequest | UploadFailure {
        const [rawPath = '', rawQuery = ''] = rawUrl.split('?');
        let path: string;
        try {
            path = decodeURIComponent(rawPath);
        } catch {
            return new UploadFailure('INVALID_REQUEST', 400, 'bad path');
        }
        if (path.includes('\0') || path.includes('\\')) return new UploadFailure('INVALID_REQUEST', 400, 'bad path');
        // ['', 'dsh-remote', 'uploads', 'v1', 'images']
        const segments = path.split('/');
        if (segments.length !== 5) return new UploadFailure('NOT_FOUND', 404, 'unknown route');
        const [, first, second, version, kind] = segments;
        if (first !== 'dsh-remote' || second !== 'uploads' || version !== 'v1' || kind !== 'images') {
            return new UploadFailure('NOT_FOUND', 404, 'unknown route');
        }
        const query: Record<string, string> = {};
        for (const pair of rawQuery.split('&')) {
            if (pair === '') continue;
            const index = pair.indexOf('=');
            const key = index < 0 ? pair : pair.slice(0, index);
            const value = index < 0 ? '' : pair.slice(index + 1);
            try {
                query[decodeURIComponent(key)] = decodeURIComponent(value.replace(/\+/g, ' '));
            } catch {
                return new UploadFailure('INVALID_REQUEST', 400, 'bad query');
            }
        }
        const sessionId = query.session_id ?? '';
        if (!SESSION_ID.test(sessionId)) return new UploadFailure('INVALID_REQUEST', 400, 'bad session_id');
        const mediaType = (query.media_type ?? '').toLowerCase();
        const allowed = limits?.mediaTypes ?? [];
        if (allowed.length > 0 && !allowed.includes(mediaType)) {
            return new UploadFailure('IMAGE_TYPE_UNSUPPORTED', 415, 'unsupported media type');
        }
        const name = query.name;
        if (name !== undefined && (name.length === 0 || name.length > MAX_NAME)) {
            return new UploadFailure('INVALID_REQUEST', 400, 'bad name');
        }
        return { sessionId, mediaType, ...(name === undefined ? {} : { name }) };
    }

    /** `Authorization: Bearer <token>` → 设备身份。 */
    private identityOf(authorization: string | undefined): UploadIdentity | undefined {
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

    /** 统一错误体，与更新分发/公开路由保持同一形状。 */
    private reject(
        response: ServerResponse,
        status: number,
        code: string,
        context: LogRequestScope,
        level: 'debug' | 'warn' = status === 401 || status === 404 ? 'debug' : 'warn'
    ): void {
        this.note(LOG_CODES.attachmentUploadRejected, { code, status }, level, context);
        if (response.headersSent) {
            if (!response.writableEnded) response.end();
            return;
        }
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ ok: false, error: { code } }));
    }
}

/**
 * 把宿主上传失败映射成可读的 HTTP 结果。
 *
 * 附件服务用稳定码表达原因：字节/像素/张数/边长超限都是"太大"，媒体类型不支持
 * 是 415，引用类问题 400，后端不支持 503，其余 500。
 * @param error - 上传过程抛出的任意异常。
 */
function uploadFailureOf(error: unknown): UploadFailure {
    if (error instanceof UploadFailure) return error;
    const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
    const stable = typeof code === 'string' && STABLE_CODE.test(code) ? code : 'INTERNAL_ERROR';
    if (/TYPE|FORMAT|MEDIA/i.test(stable)) return new UploadFailure('IMAGE_TYPE_UNSUPPORTED', 415, stable);
    if (/TOO_LARGE|BYTES|PIXELS|DIMENSION|COUNT|LIMIT/i.test(stable)) return new UploadFailure('IMAGE_TOO_LARGE', 413, stable);
    if (/UNSUPPORTED/i.test(stable)) return new UploadFailure('ATTACHMENT_UPLOAD_UNAVAILABLE', 503, stable);
    if (/INVALID|EMPTY|DECODE/i.test(stable)) return new UploadFailure('IMAGE_INVALID', 400, stable);
    if (/ABORT|CANCEL/i.test(stable)) return new UploadFailure('UPLOAD_ABORTED', 400, stable);
    return new UploadFailure('UPLOAD_FAILED', 500, stable);
}
