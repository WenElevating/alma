import type { TimelineItem } from '../../protocol/src/index.ts';

/** An allowlisted, immutable transcript row transferred to the cache worker. */
export interface CachedTimelineRow {
    item: TimelineItem;
    text: string;
}

/** Persisted coverage is separate from any client's view or raw-sync checkpoint. */
export interface TimelineCacheState {
    epoch: string;
    watermark: number;
    oldest: number;
    hasMore: boolean;
}

/** Worker operations keep SQL and full body buffers off the Node event loop. */
export type TimelineCacheCommand =
    | { op: 'init'; session: string; generation: string }
    | { op: 'apply'; session: string; generation: string; rows: CachedTimelineRow[]; oldest: number; watermark: number; hasMore: boolean; replace: boolean }
    | { op: 'page'; session: string; direction: 'before' | 'after'; pivot: number; limit: number }
    | { op: 'around'; session: string; rowId: string; limit: number }
    | { op: 'body'; session: string; bodyId: string; revision: string; offset: number; maxBytes: number }
    | { op: 'slice'; session: string; bodyId: string; revision: string; text: string; offset: number; maxBytes: number; sha256: string }
    | { op: 'state'; session: string }
    | { op: 'close' };

/** Typed replies are validated and dispatched by the owning worker client. */
export interface TimelineCacheReplies {
    init: TimelineCacheState;
    apply: TimelineCacheState;
    page: { items: TimelineItem[]; before: boolean; after: boolean };
    around: { items: TimelineItem[]; before: boolean; after: boolean };
    body: { data: string; next: number; total: number; sha256: string } | null;
    slice: { data: string; next: number; total: number; sha256: string } | null;
    state: TimelineCacheState;
    close: null;
}
