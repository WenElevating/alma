import { ProtocolError } from '../../protocol/src/index.ts';
import type { SessionAddress } from '../../protocol/src/index.ts';
import type { HistoryOptions, RawPage, SessionGateway } from '../sessions/ports.ts';
import type { QueueReservation } from './ports.ts';

export interface ReplayBudget {
    /** Maximum events one resume window may contain; exceeding resets instead of faking continuity. */
    readonly maxEvents: number;
    /** Maximum weighed bytes one resume window may contain. */
    readonly maxBytes: number;
    /** Per-page message budget forwarded to the public history API. */
    readonly pageSize: number;
}

export type ReplayWindow =
    | { readonly kind: 'window'; readonly records: RawPage['records']; readonly release?: () => void }
    | { readonly kind: 'gap' }
    | { readonly kind: 'stalled' }
    | { readonly kind: 'budget' };

/**
 * Collect the inclusive seq window (from, through] by walking public history
 * backwards and reordering it ascending. Continuity is proven only by exact
 * seq tiling across pages; any gap, non-advancing page or budget breach fails
 * the whole window. `weigh` accounts each raw record against the byte budget.
 */
export async function collectReplayWindow(
    gateway: Pick<SessionGateway, 'history'>,
    address: SessionAddress,
    from: number,
    through: number,
    budget: ReplayBudget,
    weigh: (record: RawPage['records'][number]) => number,
    signal: AbortSignal,
    authorizePage: () => void = () => {},
    reserve?: QueueReservation
): Promise<ReplayWindow> {
    const pages: RawPage['records'][] = [];
    const reservations: (() => void)[] = [];
    let records: RawPage['records'][number][] | undefined;
    let transferred = false;
    let released = false;
    /** Return every retained replay page on reset, exception, cancellation or consumption. */
    const release = (): void => {
        if (released) {
            return;
        }
        released = true;
        signal.removeEventListener('abort', release);
        for (const reservation of reservations) {
            reservation();
        }
        reservations.length = 0;
        pages.length = 0;
        if (records !== undefined) {
            records.length = 0;
        }
    };
    signal.addEventListener('abort', release, { once: true });
    let beforeSeq: number | undefined = through + 1;
    let coveredThrough = through;
    let bytes = 0;
    let count = 0;
    try {
        for (;;) {
            signal.throwIfAborted();
            authorizePage();
            const cut = Math.min(coveredThrough, (beforeSeq ?? coveredThrough + 1) - 1);
            if (cut < from) return { kind: 'gap' };
            const options: HistoryOptions = { through_seq: cut, ...(beforeSeq === undefined ? {} : { before_seq: beforeSeq }), max_messages: budget.pageSize };
            const page = await gateway.history(address, options, signal);
            signal.throwIfAborted();
            authorizePage();
            if (page.records.length > 0) {
                const oldest = page.records[0]!.event.seq;
                const newest = page.records.at(-1)!.event.seq;
                if (newest !== cut || oldest < 0 || newest - oldest + 1 !== page.records.length) return { kind: 'gap' };
                for (const record of page.records) {
                    if (record.event.seq <= from) continue;
                    const recordBytes = weigh(record);
                    bytes += recordBytes;
                    if (++count > budget.maxEvents || bytes > budget.maxBytes) return { kind: 'budget' };
                    let reservation: (() => void) | undefined;
                    try {
                        reservation = reserve?.(recordBytes);
                    } catch (error) {
                        // 补齐预留被拒时窗口还没有交付任何事件：按补齐上限收尾，
                        // 让调用方给出明确的重置原因，而不是在订阅开始之后半途抛错。
                        if (isRateLimited(error)) {
                            return { kind: 'budget' };
                        }
                        throw error;
                    }
                    if (reservation !== undefined) {
                        reservations.push(reservation);
                    }
                }
                pages.push(page.records.filter(record => record.event.seq > from));
                coveredThrough = oldest - 1;
                if (oldest <= from + 1) break;
            }
            if (!page.hasMore) return { kind: 'gap' };
            const next = page.records[0]?.event.seq;
            if (next === undefined || (beforeSeq !== undefined && next >= beforeSeq)) return { kind: 'stalled' };
            beforeSeq = next;
        }
        records = pages.reverse().flat();
        if (records.length === 0 || records[0]!.event.seq !== from + 1 || records.at(-1)!.event.seq !== through) return { kind: 'gap' };
        for (let index = 1; index < records.length; index++) {
            if (records[index]!.event.seq !== records[index - 1]!.event.seq + 1) return { kind: 'gap' };
        }
        transferred = true;
        return { kind: 'window', records, release };
    } finally {
        if (!transferred) {
            release();
        }
    }
}

/** 预留回调抛出的是否为准入拒绝；其它错误原样上抛。 */
function isRateLimited(error: unknown): boolean {
    return error instanceof ProtocolError && error.code === 'RATE_LIMITED';
}
