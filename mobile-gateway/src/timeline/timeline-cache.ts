import { Worker } from 'node:worker_threads';
import type { TimelineCacheCommand, TimelineCacheReplies } from './cache-types.ts';

/** Bounded single-worker cache client; SQL, body slicing and quota scans stay off-thread. */
export class TimelineCache {
    #worker: Worker | undefined;
    readonly #options: { path: string; maxSessionBytes: number; maxTotalBytes: number };
    readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; bytes: number }>();
    #sequence = 0;
    #queuedBytes = 0;
    #closed = false;
    #failure: Error | undefined;

    /** Retain explicit budgets without starting a worker for applications that never read timeline. */
    constructor(path: string, maxSessionBytes: number, maxTotalBytes: number) {
        this.#options = { path, maxSessionBytes, maxTotalBytes };
    }

    /** Lazily start one owned worker; first request and subsequent requests share its failure boundary. */
    #start(): Worker {
        const workerName = import.meta.url.endsWith('.ts') ? './timeline-cache-worker.ts' : './timeline-cache-worker.js';
        const worker = new Worker(new URL(workerName, import.meta.url), { workerData: this.#options });
        this.#worker = worker;
        worker.on(
            'message',
            /** Settle exactly one admitted request and return its queue reservation. */ (message: { id: number; result?: unknown; error?: string }) => {
                const pending = this.#pending.get(message.id);
                if (pending === undefined) {
                    return;
                }
                this.#pending.delete(message.id);
                this.#queuedBytes -= pending.bytes;
                if (message.error !== undefined) {
                    pending.reject(new Error(message.error));
                } else {
                    pending.resolve(message.result);
                }
            }
        );
        worker.on(
            'error',
            /** Reject outstanding work if the isolated worker crashes. */ error =>
                this.#fail(error instanceof Error ? error : new Error('TIMELINE_WORKER_FAILED'))
        );
        worker.on(
            'exit',
            /** Unexpected worker termination must not leave awaiters hanging. */ code => {
                if (!this.#closed || code !== 0) {
                    this.#fail(new Error(`TIMELINE_WORKER_EXIT_${code}`));
                }
            }
        );
        return worker;
    }

    /** Admit at most 128 requests and 16 MiB of serialized safe payloads. */
    async request<T extends TimelineCacheCommand>(command: T): Promise<TimelineCacheReplies[T['op']]> {
        if (this.#closed) {
            throw new Error('TIMELINE_CACHE_CLOSED');
        }
        if (this.#failure !== undefined) {
            throw this.#failure;
        }
        const bytes =
            command.op === 'apply'
                ? command.rows.reduce(
                      /** Account raw UTF-8 text without allocating an escaped JSON copy. */ (total, row) =>
                          total + Buffer.byteLength(row.text) + Buffer.byteLength(JSON.stringify(row.item)),
                      512
                  )
                : command.op === 'slice'
                  ? Buffer.byteLength(command.text) + 512
                  : Buffer.byteLength(JSON.stringify(command));
        if (this.#pending.size >= 128 || this.#queuedBytes + bytes > 16 * 1024 * 1024) {
            throw new Error('TIMELINE_CACHE_BACKPRESSURE');
        }
        const worker = this.#worker ?? this.#start();
        const id = ++this.#sequence;
        this.#queuedBytes += bytes;
        return (await new Promise<unknown>((resolve, reject) => {
            this.#pending.set(id, { resolve, reject, bytes });
            worker.postMessage({ id, command });
        })) as TimelineCacheReplies[T['op']];
    }

    /** Checkpoint and stop the worker after earlier queued operations have settled. */
    async close(): Promise<void> {
        if (this.#closed) {
            return;
        }
        if (this.#worker === undefined) {
            this.#closed = true;
            return;
        }
        try {
            if (this.#failure === undefined) {
                await this.request({ op: 'close' });
            }
        } finally {
            this.#closed = true;
            await this.#worker.terminate();
            this.#fail(new Error('TIMELINE_CACHE_CLOSED'));
        }
    }

    /** Fail the entire owned queue without retaining payloads or unresolved promises. */
    #fail(error: Error): void {
        this.#failure = error;
        for (const pending of this.#pending.values()) {
            pending.reject(error);
        }
        this.#pending.clear();
        this.#queuedBytes = 0;
    }
}
