import { ProtocolError } from '../../protocol/src/index.ts';
import { jsonBytes } from './event-projector.ts';
import type { QueueReservation } from './ports.ts';

/** Pump independently of the reader so a slow reader cannot grow a hidden unbounded queue here. */
export async function* boundedStream<T>(
    source: (signal: AbortSignal) => AsyncIterable<T>,
    signal: AbortSignal,
    maxBytes: number,
    validate: () => void,
    reserve?: QueueReservation
): AsyncIterable<T> {
    const controller = new AbortController();
    const queue: { value: T; release: () => void }[] = [];
    let queuedBytes = 0;
    let currentRelease: (() => void) | undefined;
    let finished = false;
    let failure: unknown;
    let wake: (() => void) | undefined;
    /** Wake one pending pull without retaining a completed resolver. */
    const notify = (): void => {
        wake?.();
        wake = undefined;
    };
    /** Release queued values and a suspended yield without waiting for another pull. */
    const clear = (): void => {
        currentRelease?.();
        currentRelease = undefined;
        for (const item of queue) {
            item.release();
        }
        queue.length = 0;
    };
    /** Cancel the producer and immediately return owned application bytes. */
    const abort = (): void => {
        clear();
        controller.abort(signal.reason);
        notify();
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
        abort();
    }
    let iterator: AsyncIterator<T> | undefined;
    const pump = /** Drain the source independently while retaining only admitted frames. */ (async () => {
        try {
            if (controller.signal.aborted) {
                return;
            }
            iterator = source(controller.signal)[Symbol.asyncIterator]();
            while (!controller.signal.aborted) {
                const item = await iterator.next();
                if (item.done || controller.signal.aborted) {
                    break;
                }
                validate();
                const bytes = jsonBytes(item.value);
                if (queuedBytes + bytes > maxBytes) {
                    throw new ProtocolError('SLOW_CONSUMER');
                }
                const reserved = reserve?.(bytes);
                queuedBytes += bytes;
                let held = true;
                /** Abort cleanup and the yielding consumer may both release this exact item. */
                const release = (): void => {
                    if (!held) {
                        return;
                    }
                    held = false;
                    queuedBytes -= bytes;
                    reserved?.();
                };
                queue.push({ value: item.value, release });
                notify();
            }
        } catch (error) {
            failure = error;
            clear();
            controller.abort(error);
        } finally {
            finished = true;
            notify();
        }
    })();
    try {
        while (true) {
            if (failure !== undefined) {
                throw failure;
            }
            if (signal.aborted) {
                throw new ProtocolError('SUBSCRIPTION_CLOSED');
            }
            validate();
            const item = queue.shift();
            if (item !== undefined) {
                currentRelease = item.release;
                try {
                    yield item.value;
                } finally {
                    item.release();
                    currentRelease = undefined;
                }
                continue;
            }
            if (finished) {
                break;
            }
            await new Promise<void>(
                /** Retain one empty-queue consumer waiter. */ resolve => {
                    wake = resolve;
                }
            );
        }
    } finally {
        clear();
        controller.abort();
        signal.removeEventListener('abort', abort);
        // The source must observe its signal; an uncooperative producer cannot block transport cleanup.
        void Promise.resolve(iterator?.return?.()).catch(/** Source cleanup failure cannot reopen a cancelled queue. */ () => {});
        void pump.catch(/** The pump reports failures through the consumer boundary above. */ () => {});
    }
}
