import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import queries from '../server-go/internal/completionqueue/queries.json';
import type { MobilePushDevice } from './mobile-push';
import type { UmengPushDispatcher, UmengResult } from './umeng-push';

const sql = Object.fromEntries(Object.entries(queries).map(([key, lines]) => [key, lines.join(' ')]));
export const completionSchema = sql.schema;
const ttl = 15 * 60_000;
const cleanInterval = 60_000;
const text = { en: 'Reply complete', zh: '会话已完成', ja: '返信が完了しました' };

interface Options {
    db(): Database.Database | null;
    devices(): MobilePushDevice[];
    desktopId(): string;
    pairingKey(): string | null;
    muted(threadId: string): boolean;
    sender: UmengPushDispatcher;
    now?: () => number;
}

interface Claim {
    id: number;
    device_key: string;
    thread_id: string;
    created_ms: number;
    attempts: number;
    state: string;
}

// Phones can rotate their token while a notification waits. Keep only an
// opaque destination key on disk and resolve the current registration at send.
function deviceKey(d: MobilePushDevice): string {
    return createHash('sha256')
        .update(d.deviceId ? 'device:' + d.deviceId : 'token:' + d.token)
        .digest('hex');
}

export class CompletionOutbox {
    private timer?: NodeJS.Timeout;
    private started = false;
    private busy = false;
    private cleanAt = 0;
    private readonly now: () => number;

    constructor(private readonly options: Options) {
        this.now = options.now ?? Date.now;
    }

    start(): void {
        this.started = this.options.sender.configured;
        this.schedule(0);
    }

    stop(): void {
        this.started = false;
        clearTimeout(this.timer);
    }

    enqueue(device: MobilePushDevice, thread: string, turn: string): void {
        const db = this.options.db();
        if (!db || !this.options.sender.configured) return;
        const result = db.prepare(sql.enqueue).run(this.options.desktopId(), deviceKey(device), thread, turn, this.now(), (device.notify?.batch ?? 0) * 60_000);
        console.info('[CompletionPush]', result.changes ? 'queued' : 'duplicate');
        if (result.changes) this.schedule(0);
    }

    private schedule(delay: number): void {
        if (!this.started || this.busy) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(async () => {
            this.busy = true;
            let next = cleanInterval;
            try {
                next = await this.drain();
            } catch {
                // A busy/closing DB must not break turn finalization or log a token.
                console.warn('[CompletionPush] queue unavailable');
            } finally {
                this.busy = false;
                this.schedule(next);
            }
        }, delay).unref();
    }

    // The Go host may claim from the same database while this process is awake.
    // 'sending' is never requeued on restart: the remote side may have accepted it.
    async drain(): Promise<number> {
        const db = this.options.db();
        if (!db || !this.options.sender.configured) return cleanInterval;
        const desktop = this.options.desktopId();
        const start = this.now();
        if (start >= this.cleanAt) {
            db.prepare(sql.expire).run(start - ttl);
            db.prepare(sql.interrupted).run(start - cleanInterval);
            db.prepare(sql.prune).run(start - 86400000);
            this.cleanAt = start + cleanInterval;
        }
        for (let i = 0; i < 32; i++) {
            const now = this.now();
            const due = db.prepare(sql.next).pluck().get(desktop) as number | null;
            if (due == null || due > now) return Math.min(cleanInterval, (due ?? now + cleanInterval) - now);
            const job = db.prepare(sql.claim).get(now, desktop, now) as Claim | undefined;
            if (!job || job.state === 'batched') continue;
            const result = await this.deliver(job, desktop);
            const finished = this.now();
            const retryAt = finished + (job.attempts === 1 ? 5000 : 30000);
            const retry = result.retryable && job.attempts < 3 && retryAt < job.created_ms + ttl;
            const state = retry ? 'queued' : result.state;
            db.prepare(sql.finish).run(state, finished, retry ? retryAt : finished, result.id ?? null, job.id);
            console.info('[CompletionPush]', { state, attempt: job.attempts, ms: finished - now });
        }
        return 0;
    }

    private async deliver(job: Claim, desktopId: string): Promise<UmengResult | { state: 'skipped' | 'expired'; id?: never; retryable?: never }> {
        const expiresAt = job.created_ms + ttl;
        if (expiresAt <= this.now()) return { state: 'expired' };
        const d = this.options.devices().find(d => d.provider === 'umeng' && deviceKey(d) === job.device_key);
        if (!d || (d.notify && d.notify.level !== 'all') || this.options.muted(job.thread_id)) return { state: 'skipped' };
        return this.options.sender.sendCompletion(d.token, {
            desktopId,
            threadId: job.thread_id,
            mac: this.options.pairingKey(),
            kind: 'reply',
            title: 'Alma',
            body: text[d.notify?.lang ?? 'en'],
            quiet: d.notify?.sound === false,
            expiresAt,
        });
    }
}
