import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ProtocolError, object, text, id, fail, parsePairRequest, MAX_CONTROL_BYTES } from '../../protocol/src/index.ts';
import type { DeviceService } from '../devices/device-service.ts';
import { readTransportBody } from './request-body.ts';

/** Fixed-window admission with bounded keys; raw credentials are never retained. */
class RateBudget {
    private readonly attempts = new Map<string, { start: number; count: number }>();

    /** Apply one independent budget, retaining at most 1024 active key digests. */
    take(key: string, maximum: number): void {
        const now = Date.now();
        let limit = this.attempts.get(key);
        if (limit === undefined || now - limit.start >= 60000) {
            if (limit === undefined && this.attempts.size >= 1024) {
                this.attempts.delete(this.attempts.keys().next().value!);
            }
            limit = { start: now, count: 0 };
            this.attempts.set(key, limit);
        }
        limit.count++;
        if (limit.count > maximum) {
            fail('RATE_LIMITED');
        }
    }
}

/** Unauthenticated routes have separate budgets so pairing cannot starve refresh. */
export class PublicRoutes {
    private readonly devices: DeviceService;
    private readonly pairingSources = new RateBudget();
    private readonly pairingGlobal = new RateBudget();
    private readonly claimSources = new RateBudget();
    private readonly claimGlobal = new RateBudget();
    private readonly refreshSecrets = new RateBudget();
    private readonly refreshGlobal = new RateBudget();
    private readonly shutdown = new AbortController();

    /** Own the public route budgets for one desktop application lifetime. */
    constructor(devices: DeviceService) {
        this.devices = devices;
    }

    /** Refuse new public requests and interrupt bodies before credentials are dispatched. */
    close(): void {
        this.shutdown.abort();
    }

    /** Validate route admission before dispatch and enforce a five-second input deadline. */
    async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        if (this.shutdown.signal.aborted) {
            response.statusCode = 503;
            response.end();
            return;
        }
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('Content-Type', 'application/json');
        try {
            if (request.method !== 'POST') {
                return fail('METHOD_NOT_ALLOWED');
            }
            const path = new URL(request.url ?? '/', 'http://local').pathname;
            const address = request.socket.remoteAddress ?? 'local';
            if (path === '/dsh-remote/pair/request') {
                this.pairingGlobal.take('all', 120);
                this.pairingSources.take(address, 30);
            } else if (path === '/dsh-remote/pair/claim') {
                this.claimGlobal.take('all', 240);
                this.claimSources.take(address, 120);
            } else if (path === '/dsh-remote/token/refresh') {
                this.refreshGlobal.take('all', 240);
            } else {
                return fail('NOT_FOUND');
            }
            let data: Record<string, unknown>;
            const body = await readTransportBody(request, MAX_CONTROL_BYTES, undefined, this.shutdown.signal);
            this.shutdown.signal.throwIfAborted();
            try {
                data = object(JSON.parse(body.toString('utf8')));
            } catch {
                return fail('INVALID_REQUEST');
            }
            let result: unknown;
            if (path === '/dsh-remote/pair/request') {
                result = this.devices.requestPairing(parsePairRequest(data));
            } else if (path === '/dsh-remote/pair/claim') {
                result = this.devices.claimPairing(id(data.request_id), text(data.claim_secret));
            } else {
                const secret = text(data.refresh_token);
                const digest = createHash('sha256').update(secret).digest('hex');
                this.refreshSecrets.take(digest, 30);
                result = this.devices.refresh(secret);
            }
            response.end(JSON.stringify({ ok: true, value: result }));
        } catch (error) {
            const code =
                error instanceof ProtocolError
                    ? error.code
                    : error instanceof Error && 'code' in error && error.code === 'REQUEST_TIMEOUT'
                      ? 'REQUEST_TIMEOUT'
                      : 'INTERNAL_ERROR';
            if (code === 'RATE_LIMITED' || code === 'PAYLOAD_TOO_LARGE') {
                response.setHeader('connection', 'close');
            }
            response.statusCode =
                code === 'RATE_LIMITED'
                    ? 429
                    : code === 'PAYLOAD_TOO_LARGE'
                      ? 413
                      : code === 'REQUEST_TIMEOUT'
                        ? 408
                        : code === 'PAIRING_PENDING'
                          ? 409
                          : code === 'NOT_FOUND'
                            ? 404
                            : 400;
            response.end(JSON.stringify({ ok: false, error: { code } }));
        }
    }
}
