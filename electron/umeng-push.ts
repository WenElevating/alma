// Umeng U-Push server sending (the old msgapi protocol: AppKey + App Master
// Secret + MD5 sign). Phones running the Flutter app register an Umeng
// deviceToken as provider 'umeng'; MobilePushService decides whether and what
// to send, and this module only encodes and delivers.
//
// The secret lives in <dataDir>/umeng-push.json (or the file named by
// ALMA_UMENG_PUSH_CONFIG), never in the repository and never in logs.

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { networkFetch } from './network';

export const UMENG_PUSH_ENDPOINT = 'https://msgapi.umeng.com/api/send';
export const UMENG_PUSH_CONFIG_FILE = 'umeng-push.json';
/** listcast accepts at most 500 tokens per request. */
export const UMENG_MAX_TOKENS = 500;
const DESCRIPTION = 'Alma notification';

export interface UmengPushConfig {
    appKey: string;
    appMasterSecret: string;
}

export interface UmengPushMessage {
    title: string;
    body: string;
    kind: string;
    threadId: string;
    data?: Record<string, string>;
    quiet?: boolean;
    mac?: string | null;
    desktopId?: string | null;
    /** Absolute deadline shared with the durable completion queue. */
    expiresAt?: number;
}

export interface UmengPushSink {
    readonly configured?: boolean;
    enqueue(tokens: string[], message: UmengPushMessage): void;
}

export function umengPushEndpoint(env: Record<string, string | undefined> = process.env): string {
    const configured = env.ALMA_UMENG_PUSH_ENDPOINT?.trim();
    return configured || UMENG_PUSH_ENDPOINT;
}

/**
 * Reads appKey/appMasterSecret from the local config file. Missing or invalid
 * files return null: the server still accepts Umeng device registrations and
 * simply skips sending until the file is provided and the server restarts.
 */
export function loadUmengPushConfig(dataDir: string | null | undefined, env: Record<string, string | undefined> = process.env): UmengPushConfig | null {
    const file = env.ALMA_UMENG_PUSH_CONFIG?.trim() || (dataDir ? path.join(dataDir, UMENG_PUSH_CONFIG_FILE) : '');
    if (!file) return null;
    try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { appKey?: unknown; appMasterSecret?: unknown };
        const appKey = typeof raw?.appKey === 'string' ? raw.appKey.trim() : '';
        const appMasterSecret = typeof raw?.appMasterSecret === 'string' ? raw.appMasterSecret.trim() : '';
        if (!appKey || !appMasterSecret) return null;
        return { appKey, appMasterSecret };
    } catch {
        return null;
    }
}

/** The system message `payload`: notification display with the tap extras. */
export function buildUmengPayload(message: UmengPushMessage): Record<string, unknown> {
    const quiet = message.quiet === true;
    const extra: Record<string, string> = {
        threadId: message.threadId,
        kind: message.kind,
    };
    if (message.desktopId) extra.desktopId = message.desktopId;
    if (message.mac) extra.mac = message.mac;
    for (const key of Object.keys(message.data ?? {}).sort()) {
        if (key in extra) continue;
        const value = message.data?.[key];
        if (typeof value === 'string') extra[key] = value;
    }
    return {
        display_type: 'notification',
        body: {
            ticker: message.title,
            title: message.title,
            text: message.body,
            after_open: 'go_app',
            play_sound: quiet ? 'false' : 'true',
            play_vibrate: quiet ? 'false' : 'true',
            play_lights: quiet ? 'false' : 'true',
        },
        extra,
    };
}

/** The whole request body (before JSON.stringify) for one unicast/listcast send. */
export function buildUmengRequest(message: UmengPushMessage, tokens: string[], options: { appKey: string; timestamp: string }): Record<string, unknown> {
    return {
        appkey: options.appKey,
        timestamp: options.timestamp,
        type: tokens.length > 1 ? 'listcast' : 'unicast',
        device_tokens: tokens.join(','),
        payload: buildUmengPayload(message),
        production_mode: 'true',
        description: DESCRIPTION,
        // U-Push expects a wall-clock timestamp in China Standard Time.
        ...(message.expiresAt ? { policy: { expire_time: new Date(message.expiresAt + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ') } } : {}),
    };
}

/** Umeng msgapi signature: md5("POST" + url + rawBody + appMasterSecret). */
export function signUmengRequest(endpoint: string, rawBody: string, appMasterSecret: string): string {
    return crypto.createHash('md5').update(`POST${endpoint}${rawBody}${appMasterSecret}`, 'utf8').digest('hex');
}

export interface UmengResult {
    state: 'accepted' | 'rejected' | 'unknown';
    id?: string;
    retryable?: boolean;
}

export interface UmengPushDispatcherOptions {
    fetchImpl?: typeof fetch;
    now?: () => Date;
    endpoint?: string;
    timeoutMs?: number;
    concurrency?: number;
    maxTokens?: number;
    logger?: Pick<Console, 'warn' | 'info'>;
}

/**
 * Fire-and-forget Umeng sender: calls enqueue synchronously (safe from turn
 * finalize), delivers on bounded concurrent workers, never blocks or throws.
 * No retries: a retried push can buzz the phone twice.
 */
export class UmengPushDispatcher implements UmengPushSink {
    private readonly config: UmengPushConfig | null;
    private readonly fetchImpl: typeof fetch;
    private readonly now: () => Date;
    private readonly endpoint: string;
    private readonly timeoutMs: number;
    private readonly concurrency: number;
    private readonly maxTokens: number;
    private readonly logger: Pick<Console, 'warn' | 'info'>;
    private readonly queue: Array<() => Promise<void>> = [];
    private readonly idleWaiters: Array<() => void> = [];
    private active = 0;
    private warned = false;

    constructor(config: UmengPushConfig | null, options: UmengPushDispatcherOptions = {}) {
        this.config = config;
        this.fetchImpl = options.fetchImpl ?? networkFetch;
        this.now = options.now ?? (() => new Date());
        this.endpoint = options.endpoint ?? umengPushEndpoint();
        this.timeoutMs = options.timeoutMs ?? 5000;
        this.concurrency = Math.max(1, options.concurrency ?? 2);
        this.maxTokens = Math.max(1, Math.min(options.maxTokens ?? UMENG_MAX_TOKENS, UMENG_MAX_TOKENS));
        this.logger = options.logger ?? console;
    }

    get configured(): boolean {
        return this.config !== null;
    }

    enqueue(tokens: string[], message: UmengPushMessage): void {
        if (tokens.length === 0) return;
        if (!this.config) {
            if (!this.warned) {
                this.warned = true;
                this.logger.warn('[UmengPush] umeng-push.json is not configured; skipping phone pushes');
            }
            return;
        }
        for (let i = 0; i < tokens.length; i += this.maxTokens) {
            const chunk = tokens.slice(i, i + this.maxTokens);
            this.queue.push(async () => {
                await this.sendChunk(chunk, message);
            });
        }
        this.pump();
    }

    /** Resolves once every queued request has finished (tests / shutdown). */
    whenIdle(): Promise<void> {
        if (this.active === 0 && this.queue.length === 0) return Promise.resolve();
        return new Promise(resolve => this.idleWaiters.push(resolve));
    }

    private pump(): void {
        while (this.active < this.concurrency && this.queue.length > 0) {
            const job = this.queue.shift()!;
            this.active++;
            void job()
                .catch(error => {
                    this.logger.warn('[UmengPush] send failed', error instanceof Error ? error.message : String(error));
                })
                .finally(() => {
                    this.active--;
                    this.pump();
                    if (this.active === 0 && this.queue.length === 0) {
                        const waiters = this.idleWaiters.splice(0);
                        for (const resolve of waiters) resolve();
                    }
                });
        }
    }

    /** The caller owns durable retries. An ambiguous response cannot be retried safely. */
    async sendCompletion(token: string, message: UmengPushMessage): Promise<UmengResult> {
        try {
            return await this.sendChunk([token], message);
        } catch (error) {
            // Only DNS/connect failures establish that the HTTP body was never sent.
            // A reset or timeout may have occurred after provider acceptance.
            const failure = error as { code?: string; cause?: { code?: string } } | null;
            const code = failure?.cause?.code ?? failure?.code;
            if (code && ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND'].includes(code)) {
                return { state: 'rejected', retryable: true };
            }
            return { state: 'unknown' };
        }
    }

    private async sendChunk(tokens: string[], message: UmengPushMessage): Promise<UmengResult> {
        const config = this.config;
        if (!config) return { state: 'rejected' };
        const timestamp = Math.floor(this.now().getTime() / 1000).toString();
        const rawBody = JSON.stringify(buildUmengRequest(message, tokens, { appKey: config.appKey, timestamp }));
        const sign = signUmengRequest(this.endpoint, rawBody, config.appMasterSecret);
        const url = `${this.endpoint}${this.endpoint.includes('?') ? '&' : '?'}sign=${sign}`;
        const response = await this.fetchImpl(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: rawBody,
            almaTimeoutMs: this.timeoutMs,
            almaRetryAttempts: 0,
        } as RequestInit);
        const text = await response.text().catch(() => '');
        let parsed: { ret?: unknown; data?: unknown } | null = null;
        try {
            parsed = text ? (JSON.parse(text) as { ret?: unknown; data?: unknown }) : null;
        } catch {
            parsed = null;
        }
        if (!response.ok || parsed?.ret !== 'SUCCESS') {
            const failed = parsed?.ret === 'FAIL';
            this.logger.warn(`[UmengPush] send ${failed ? 'rejected: FAIL' : 'unconfirmed'} (HTTP ${response.status})`);
            if (!failed) return { state: 'unknown' };
            return { state: 'rejected', retryable: response.status === 429 || response.status >= 500 };
        }
        this.logger.info('[UmengPush] notification queued', { devices: tokens.length });
        const id = (parsed.data as { msg_id?: unknown } | undefined)?.msg_id;
        return { state: 'accepted', id: typeof id === 'string' ? id.slice(0, 128) : undefined };
    }
}
