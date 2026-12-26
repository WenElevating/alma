/**
 * Session-bound image reads. The event reference is authoritative; URL metadata is only
 * a claim to compare before using the host image reader. Every response rechecks access.
 * GET|HEAD /dsh-remote/attachments/v2/<hash>?session_id=...&event_seq=...&mime=...&bytes=...&w=...&h=...
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { LOG_CODES } from '../../protocol/src/index.ts';
import type { LogHub } from '../diagnostics/log-hub.ts';
import { traceOfHeaders, type LogRequestScope } from '../diagnostics/request-scope.ts';

/** Shared HTTP prefix, including retired v1 URLs so they receive an upgrade response. */
export const ATTACHMENT_PREFIX = '/dsh-remote/attachments/';
const MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_EDGE = 20_000;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const SESSION_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const STABLE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Authenticated device context and its optional revocation lifetime. */
export interface AttachmentIdentity {
    device_id: string;
    context?: unknown;
    signal?: AbortSignal;
}

/** Canonical image reference from a persisted event; name is trusted display metadata. */
export interface AttachmentRef {
    attachmentId: string;
    mediaType: string;
    bytes: number;
    width: number;
    height: number;
    name?: string;
}

/** Host image service; it validates normalized image bytes against the supplied reference. */
export interface AttachmentImageReader {
    /** Reads a full image, rejecting missing or corrupt objects before response headers. */
    readImage(ref: Record<string, unknown>, signal?: AbortSignal): Promise<{ data: Uint8Array }>;
}

/** Session services remain in application wiring; the route owns HTTP and request lifetime. */
export interface AttachmentRouteOptions {
    /** Resolves lazily because older hosts may omit the image service. */
    reader: AttachmentImageReader | undefined | (() => AttachmentImageReader | undefined);
    /** Resolves a paired device; undefined means invalid or revoked credentials. */
    authenticate: (token: string) => AttachmentIdentity | undefined;
    /** Checks current session visibility, throwing stable public authorization errors. */
    authorize: (identity: AttachmentIdentity, sessionId: string, signal: AbortSignal) => Promise<void>;
    /** Resolves the matching image in exactly the requested session event, without reading bytes. */
    resolveReference: (
        identity: AttachmentIdentity,
        sessionId: string,
        eventSeq: number,
        requestedRef: AttachmentRef,
        signal: AbortSignal
    ) => Promise<AttachmentRef | null>;
    logs?: LogHub;
    /** Includes authorization and event lookup; requests are rejected rather than queued. */
    maxReads?: number;
    /** Whole-operation deadline, including event lookup; defaults to ten seconds. */
    readTimeoutMs?: number;
}

/** Validated HTTP claims; these never establish authority to read an object. */
interface AttachmentRequest {
    sessionId: string;
    eventSeq: number;
    ref: AttachmentRef;
}

/** Single-range result; invalid maps to HTTP 416 after checking access. */
type RangeResult = { start: number; end: number } | 'invalid' | null;

/** Fully authorized result, published only while the request lifetime remains valid. */
interface AttachmentResult {
    ref: AttachmentRef;
    range: RangeResult;
    body: Uint8Array | null;
    cached: boolean;
}

/** Expected public HTTP failure with no user content in its message. */
class AttachmentFailure extends Error {
    readonly code: string;
    readonly status: number;

    /** Stores a stable transport code and HTTP status. */
    constructor(code: string, status: number) {
        super(code);
        this.code = code;
        this.status = status;
    }
}

/** Bounded session attachment reads; close cancels requests and permanently stops admission. */
export class AttachmentRoute {
    private readonly options: AttachmentRouteOptions;
    private readonly maxReads: number;
    private readonly readTimeoutMs: number;
    private readonly controllers = new Set<AbortController>();
    private activeReads = 0;
    private closed = false;

    /** Captures route dependencies without resolving optional host services. */
    constructor(options: AttachmentRouteOptions) {
        this.options = options;
        this.maxReads = options.maxReads ?? 4;
        this.readTimeoutMs = options.readTimeoutMs ?? 10_000;
    }

    /** Stops admission immediately and cancels active work without waiting for host cooperation. */
    close(): void {
        this.closed = true;
        for (const controller of this.controllers) {
            controller.abort(new AttachmentFailure('ATTACHMENT_UNAVAILABLE', 503));
        }
    }

    /** Handles one request; failed or canceled work never emits late image bytes. */
    async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const method = request.method ?? 'GET';
        const trace = traceOfHeaders(request.headers);
        const identity = this.identityOf(request.headers.authorization);
        if (identity === undefined || identity.signal?.aborted === true) {
            this.reject(response, 401, 'UNAUTHORIZED', { ...trace, method });
            return;
        }
        const context: LogRequestScope = { ...trace, device_id: identity.device_id, method };
        if (method !== 'GET' && method !== 'HEAD') {
            response.setHeader('allow', 'GET, HEAD');
            this.reject(response, 405, 'METHOD_NOT_ALLOWED', context);
            return;
        }
        if (this.closed) {
            this.reject(response, 503, 'ATTACHMENT_UNAVAILABLE', context);
            return;
        }
        const parsed = this.parseRequest(request.url ?? '/');
        if (parsed instanceof AttachmentFailure) {
            this.reject(response, parsed.status, parsed.code, context);
            return;
        }
        if (this.activeReads >= this.maxReads) {
            response.setHeader('retry-after', '2');
            this.reject(response, 429, 'TOO_MANY_STREAMS', context);
            return;
        }
        const startedAt = Date.now();
        const controller = new AbortController();
        /** Propagates a disconnected HTTP client to all pending host operations. */
        const abortRequest = (): void => {
            controller.abort(new AttachmentFailure('ATTACHMENT_ABORTED', 400));
        };
        /** Device revocation invalidates the request even when the host ignores its signal. */
        const abortDevice = (): void => {
            controller.abort(new AttachmentFailure('UNAUTHORIZED', 401));
        };
        let rejectCancellation!: (reason: unknown) => void;
        const canceled = new Promise<never>(
            /** Captures an independent cancellation response path. */ (_resolve, reject) => {
                rejectCancellation = reject;
            }
        );
        /** Releases the HTTP waiter immediately; the actual operation keeps its concurrency slot. */
        const abortWaiter = (): void => {
            rejectCancellation(controller.signal.reason);
        };
        controller.signal.addEventListener('abort', abortWaiter, { once: true });
        request.once('aborted', abortRequest);
        response.once('close', abortRequest);
        identity.signal?.addEventListener('abort', abortDevice, { once: true });
        const timer = setTimeout(
            /** Enforces a whole-request deadline rather than a per-read timeout. */ () => {
                controller.abort(new AttachmentFailure('ATTACHMENT_UNAVAILABLE', 503));
            },
            this.readTimeoutMs
        );
        timer.unref();
        this.controllers.add(controller);
        this.activeReads += 1;
        const work = this.load(identity, parsed, request, controller.signal);
        /** An uncooperative host must settle before another request can occupy its slot. */
        const release = (): void => {
            this.activeReads -= 1;
        };
        void work.then(release, release);
        try {
            if (request.aborted || response.destroyed) {
                abortRequest();
            }
            const result = await Promise.race([work, canceled]);
            controller.signal.throwIfAborted();
            this.respond(response, method, result);
            this.note(
                LOG_CODES.attachmentRead,
                {
                    status: response.statusCode,
                    bytes: method === 'HEAD' || result.body === null ? 0 : result.body.byteLength,
                    ms: Date.now() - startedAt,
                },
                'debug',
                context
            );
        } catch (error) {
            const failure = failureOf(error);
            this.reject(response, failure.status, failure.code, context);
        } finally {
            clearTimeout(timer);
            request.off('aborted', abortRequest);
            response.off('close', abortRequest);
            identity.signal?.removeEventListener('abort', abortDevice);
            controller.signal.removeEventListener('abort', abortWaiter);
            this.controllers.delete(controller);
        }
    }

    /** Resolves event authority and rechecks access after every asynchronous trust boundary. */
    private async load(identity: AttachmentIdentity, parsed: AttachmentRequest, request: IncomingMessage, signal: AbortSignal): Promise<AttachmentResult> {
        signal.throwIfAborted();
        await this.options.authorize(identity, parsed.sessionId, signal);
        signal.throwIfAborted();
        const ref = await this.options.resolveReference(identity, parsed.sessionId, parsed.eventSeq, parsed.ref, signal);
        signal.throwIfAborted();
        if (ref === null || !sameReference(ref, parsed.ref)) {
            throw new AttachmentFailure('ATTACHMENT_NOT_FOUND', 404);
        }
        await this.options.authorize(identity, parsed.sessionId, signal);
        signal.throwIfAborted();
        const reader = this.resolveReader();
        if (reader === undefined) {
            throw new AttachmentFailure('ATTACHMENT_UNAVAILABLE', 503);
        }
        const etag = `"${ref.attachmentId.slice('sha256:'.length)}"`;
        const cached = this.matchesEtag(request.headers['if-none-match'], etag);
        const range = parseRange(request.headers.range, ref.bytes);
        if (cached || range === 'invalid') {
            return { ref, range, body: null, cached };
        }
        const stored = await reader.readImage(
            {
                attachmentId: ref.attachmentId,
                mediaType: ref.mediaType,
                bytes: ref.bytes,
                width: ref.width,
                height: ref.height,
                ...(ref.name === undefined ? {} : { name: ref.name }),
            },
            signal
        );
        signal.throwIfAborted();
        if (stored.data.byteLength === 0) {
            throw new AttachmentFailure('ATTACHMENT_EMPTY', 409);
        }
        if (stored.data.byteLength !== ref.bytes) {
            throw new AttachmentFailure('ATTACHMENT_INTEGRITY', 409);
        }
        await this.options.authorize(identity, parsed.sessionId, signal);
        signal.throwIfAborted();
        return { ref, range, body: stored.data, cached: false };
    }

    /** Publishes a verified result only after the caller checks cancellation. */
    private respond(response: ServerResponse, method: string, result: AttachmentResult): void {
        const { ref, range, body } = result;
        const etag = `"${ref.attachmentId.slice('sha256:'.length)}"`;
        const cache = { etag, 'cache-control': 'private, no-cache' };
        if (result.cached) {
            response.writeHead(304, cache);
            response.end();
            return;
        }
        if (range === 'invalid') {
            response.writeHead(416, {
                ...cache,
                'content-range': `bytes */${ref.bytes}`,
                'content-type': 'application/json; charset=utf-8',
            });
            response.end(JSON.stringify({ ok: false, error: { code: 'RANGE_NOT_SATISFIABLE' } }));
            return;
        }
        if (body === null) {
            throw new AttachmentFailure('ATTACHMENT_READ_FAILED', 500);
        }
        const start = range?.start ?? 0;
        const end = range?.end ?? body.byteLength - 1;
        const headers: Record<string, string | number> = {
            ...cache,
            'content-type': ref.mediaType,
            'content-length': end - start + 1,
            'accept-ranges': 'bytes',
            'x-content-type-options': 'nosniff',
        };
        if (range !== null) {
            headers['content-range'] = `bytes ${start}-${end}/${body.byteLength}`;
        }
        response.writeHead(range === null ? 200 : 206, headers);
        response.end(method === 'HEAD' ? undefined : body.subarray(start, end + 1));
    }

    /** Resolves optional host support at request time without breaking plugin activation. */
    private resolveReader(): AttachmentImageReader | undefined {
        const source = this.options.reader;
        if (typeof source !== 'function') {
            return source;
        }
        try {
            return source();
        } catch {
            return undefined;
        }
    }

    /** Parses strict unique URL claims and retires every authenticated v1 read variant. */
    private parseRequest(rawUrl: string): AttachmentRequest | AttachmentFailure {
        const invalid = new AttachmentFailure('INVALID_REQUEST', 400);
        const index = rawUrl.indexOf('?');
        const rawPath = index < 0 ? rawUrl : rawUrl.slice(0, index);
        const rawQuery = index < 0 ? '' : rawUrl.slice(index + 1);
        let path: string;
        try {
            path = decodeURIComponent(rawPath);
        } catch {
            return invalid;
        }
        if (path.startsWith(`${ATTACHMENT_PREFIX}v1/`) || path === `${ATTACHMENT_PREFIX}v1`) {
            return new AttachmentFailure('ATTACHMENT_UPGRADE_REQUIRED', 410);
        }
        const segments = path.split('/');
        if (segments.length !== 5 || segments[1] !== 'dsh-remote' || segments[2] !== 'attachments' || segments[3] !== 'v2') {
            return invalid;
        }
        const hash = segments[4];
        if (!HASH_PATTERN.test(hash)) {
            return invalid;
        }
        const query = new Map<string, string>();
        for (const pair of rawQuery.split('&')) {
            if (pair === '') {
                continue;
            }
            const separator = pair.indexOf('=');
            try {
                const key = decodeURIComponent((separator < 0 ? pair : pair.slice(0, separator)).replace(/\+/g, ' '));
                const value = decodeURIComponent((separator < 0 ? '' : pair.slice(separator + 1)).replace(/\+/g, ' '));
                if (query.has(key)) {
                    return invalid;
                }
                query.set(key, value);
            } catch {
                return invalid;
            }
        }
        const sessionId = query.get('session_id') ?? '';
        const eventSeq = integerOf(query.get('event_seq'), 0, Number.MAX_SAFE_INTEGER);
        const mediaType = query.get('mime') ?? '';
        const bytes = integerOf(query.get('bytes'), 1, MAX_BYTES);
        const width = integerOf(query.get('w'), 1, MAX_EDGE);
        const height = integerOf(query.get('h'), 1, MAX_EDGE);
        if (!SESSION_ID.test(sessionId) || eventSeq === null || !MEDIA_TYPES.has(mediaType) || bytes === null || width === null || height === null) {
            return invalid;
        }
        return {
            sessionId,
            eventSeq,
            ref: { attachmentId: `sha256:${hash}`, mediaType, bytes, width, height },
        };
    }

    /** Matches an HTTP entity-tag list only after event binding and access verification. */
    private matchesEtag(header: string | string[] | undefined, etag: string): boolean {
        const value = Array.isArray(header) ? header.join(',') : header;
        if (typeof value !== 'string') {
            return false;
        }
        return value.trim() === '*' || value.split(',').some(/** Compares one opaque content tag. */ item => item.trim() === etag);
    }

    /** Authenticates a strict Bearer token without exposing its value in logs. */
    private identityOf(authorization: string | undefined): AttachmentIdentity | undefined {
        if (typeof authorization !== 'string' || !/^Bearer [A-Za-z0-9_-]+$/.test(authorization)) {
            return undefined;
        }
        try {
            return this.options.authenticate(authorization.slice('Bearer '.length));
        } catch {
            return undefined;
        }
    }

    /** Records metadata only; a logging failure never changes the HTTP result. */
    private note(code: string, data: Record<string, unknown>, level: 'debug' | 'warn', context: LogRequestScope): void {
        try {
            this.options.logs?.plugin(code, data, { level, scope: 'attachment', context });
        } catch {
            // Logging does not own the request lifetime.
        }
    }

    /** Emits a stable JSON error when the peer still has a writable response. */
    private reject(response: ServerResponse, status: number, code: string, context: LogRequestScope): void {
        this.note(LOG_CODES.attachmentRejected, { code, status }, status === 401 || status === 404 ? 'debug' : 'warn', context);
        if (response.destroyed || response.writableEnded) {
            return;
        }
        if (response.headersSent) {
            response.destroy();
            return;
        }
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ ok: false, error: { code } }));
    }
}

/** Parses decimal safe integers without Number coercions accepting empty or exponent input. */
function integerOf(value: string | undefined, minimum: number, maximum: number): number | null {
    if (value === undefined || !/^\d+$/.test(value)) {
        return null;
    }
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= minimum && number <= maximum ? number : null;
}

/** Compares all storage-relevant metadata while ignoring request display names. */
function sameReference(left: AttachmentRef, right: AttachmentRef): boolean {
    return (
        left.attachmentId === right.attachmentId &&
        left.mediaType === right.mediaType &&
        left.bytes === right.bytes &&
        left.width === right.width &&
        left.height === right.height
    );
}

/** Preserves public authorization failures and maps host object failures to stable HTTP errors. */
function failureOf(error: unknown): AttachmentFailure {
    if (error instanceof AttachmentFailure) {
        return error;
    }
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    const stable = typeof code === 'string' && STABLE_CODE.test(code) ? code : 'INTERNAL_ERROR';
    if (stable === 'UNAUTHORIZED') {
        return new AttachmentFailure(stable, 401);
    }
    if (stable === 'FORBIDDEN') {
        return new AttachmentFailure(stable, 403);
    }
    if (stable === 'SESSION_NOT_FOUND') {
        return new AttachmentFailure(stable, 404);
    }
    if (/NOT_FOUND|MISSING|UNKNOWN/i.test(stable)) {
        return new AttachmentFailure('ATTACHMENT_NOT_FOUND', 404);
    }
    if (/INTEGRITY|CORRUPT|MISMATCH|SIZE/i.test(stable)) {
        return new AttachmentFailure('ATTACHMENT_INTEGRITY', 409);
    }
    if (/UNSUPPORTED/i.test(stable)) {
        return new AttachmentFailure('ATTACHMENT_UNAVAILABLE', 503);
    }
    if (/INVALID/i.test(stable)) {
        return new AttachmentFailure('ATTACHMENT_INVALID_REF', 400);
    }
    return new AttachmentFailure('ATTACHMENT_READ_FAILED', 500);
}

/** Parses the existing single-range HTTP contract with safe-integer bounds. */
export function parseRange(header: string | undefined, size: number): RangeResult {
    if (header === undefined || header === '') {
        return null;
    }
    if (!header.startsWith('bytes=')) {
        return 'invalid';
    }
    const match = /^(\d*)-(\d*)$/.exec(header.slice('bytes='.length).trim());
    if (match === null) {
        return 'invalid';
    }
    const [, startText, endText] = match;
    if (startText === '') {
        const suffix = integerOf(endText, 1, Number.MAX_SAFE_INTEGER);
        return suffix === null ? 'invalid' : { start: Math.max(0, size - suffix), end: size - 1 };
    }
    const start = integerOf(startText, 0, Number.MAX_SAFE_INTEGER);
    const requestedEnd = endText === '' ? size - 1 : integerOf(endText, 0, Number.MAX_SAFE_INTEGER);
    if (start === null || requestedEnd === null || start >= size || start > requestedEnd) {
        return 'invalid';
    }
    return { start, end: Math.min(requestedEnd, size - 1) };
}
