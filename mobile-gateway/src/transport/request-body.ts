import type { IncomingMessage } from 'node:http';
import { fail } from '../../protocol/src/index.ts';

/** Read a bounded body within one absolute deadline; no budget applies after dispatch. */
export async function readTransportBody(request: IncomingMessage, maxBytes: number, onChunk?: (bytes: number) => void, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    const cancelled = new Promise<never>(
        /** Reject even non-cooperating body iterators when the owning transport closes. */
        (_resolve, reject) => {
            cancel = /** Stop this reader before any late bytes can reach the dispatcher. */ () => {
                reject(signal?.reason ?? new Error('Request cancelled'));
                request.destroy?.();
            };
            signal?.addEventListener('abort', cancel, { once: true });
        }
    );
    const deadline = new Promise<never>(
        /** Interrupt a stalled body even if its async iterator never produces another chunk. */
        (_resolve, reject) => {
            timer = setTimeout(
                /** Close the slow reader; callers retain responsibility for the response. */
                () => {
                    reject(Object.assign(new Error('Request body deadline exceeded'), { code: 'REQUEST_TIMEOUT' }));
                    request.destroy?.();
                },
                5000
            );
            timer.unref();
        }
    );
    try {
        return await Promise.race([
            deadline,
            cancelled,
            (async () => {
                let length = 0;
                const chunks: Buffer[] = [];
                // A quota/body rejection must still be able to write its HTTP response.
                // The caller closes that connection rather than reusing unread request bytes.
                const source = typeof request.iterator === 'function' ? request.iterator({ destroyOnReturn: false }) : request;
                for await (const chunk of source) {
                    signal?.throwIfAborted();
                    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    length += bytes.length;
                    if (length > maxBytes) {
                        return fail('PAYLOAD_TOO_LARGE');
                    }
                    onChunk?.(bytes.length);
                    chunks.push(bytes);
                }
                return Buffer.concat(chunks);
            })(),
        ]);
    } finally {
        clearTimeout(timer);
        if (cancel !== undefined) {
            signal?.removeEventListener('abort', cancel);
        }
    }
}
