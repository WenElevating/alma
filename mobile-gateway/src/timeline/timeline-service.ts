import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fail } from '../../protocol/src/index.ts';
import type {
    AuthenticatedDeviceContext,
    TimelineOpenRequest,
    TimelinePageRequest,
    TimelineAroundRequest,
    TimelineBodyRequest,
    TimelineWatchRequest,
    TimelinePage,
    TimelineBodyChunk,
    TimelineStatusFrame,
    TimelineState,
    SessionAddress,
} from '../../protocol/src/index.ts';
import type { SessionAccess, SessionAuthorization, SessionGateway, RawRecord, RawFollowFrame } from '../sessions/ports.ts';
import { syncGeneration } from '../events/sync-service.ts';
import { boundedStream } from '../events/bounded-stream.ts';
import { TimelineCache } from './timeline-cache.ts';
import type { TimelineCacheState } from './cache-types.ts';
import { projectTimelineRecord } from './timeline-projector.ts';

interface SessionIndex {
    id: string;
    generation: string;
    address: SessionAddress;
    controller: AbortController;
    state: TimelineCacheState;
    buildState: TimelineState['build_state'];
    initializing: Promise<void>;
    task?: Promise<void>;
    backfill?: Promise<void>;
    write: Promise<void>;
    buildTask?: Promise<void>;
    touched: number;
}

interface View {
    id: string;
    device: string;
    revision: number;
    session: string;
    owner: SessionIndex;
    epoch: string;
    expires: number;
    cursors: Map<string, number>;
}

/** Shared, bounded transcript index; raw-sync checkpoints and ACK remain owned by SyncService. */
export class TimelineService {
    readonly #gateway: Pick<SessionGateway, 'history' | 'follow'>;
    readonly #sessions: SessionAuthorization;
    readonly #access: SessionAccess;
    readonly #cache: TimelineCache;
    readonly #instanceId: string;
    readonly #indexes = new Map<string, SessionIndex>();
    readonly #views = new Map<string, View>();
    readonly #controller = new AbortController();
    readonly #changes = new EventEmitter();
    readonly #reaper: ReturnType<typeof setInterval>;
    #building = 0;
    #closed = false;

    /** Own one independent worker and reuse existing host/public authorization boundaries. */
    constructor(options: {
        gateway: Pick<SessionGateway, 'history' | 'follow'>;
        sessions: SessionAuthorization;
        access: SessionAccess;
        hostInstanceId: string;
        cachePath: string;
        maxSessionBytes?: number;
        maxTotalBytes?: number;
    }) {
        this.#gateway = options.gateway;
        this.#sessions = options.sessions;
        this.#access = options.access;
        this.#instanceId = options.hostInstanceId;
        this.#cache = new TimelineCache(options.cachePath, options.maxSessionBytes ?? 128 * 1024 * 1024, options.maxTotalBytes ?? 1024 * 1024 * 1024);
        this.#changes.setMaxListeners(128);
        this.#reaper = setInterval(
            /** Release shared host listeners when no device has read the session for five minutes. */ () => {
                this.#pruneViews();
                for (const [session, index] of this.#indexes) {
                    if (index.touched + 300000 < Date.now() && index.backfill === undefined) {
                        index.controller.abort();
                        this.#indexes.delete(session);
                    }
                }
            },
            30000
        );
        this.#reaper.unref();
    }

    /** Open latest or anchored history without waiting for the complete old transcript. */
    async open(context: AuthenticatedDeviceContext, request: TimelineOpenRequest, signal = context.signal): Promise<TimelinePage> {
        const index = await this.#index(context, request.session_id, signal);
        this.#pruneViews();
        const owned = [...this.#views.values()].filter(/** Bound view ownership per authenticated device. */ view => view.device === context.device_id);
        while (owned.length >= 16) {
            this.#views.delete(owned.shift()!.id);
        }
        const view: View = {
            id: randomUUID(),
            device: context.device_id,
            revision: context.revision,
            session: index.id,
            owner: index,
            epoch: index.state.epoch,
            expires: Date.now() + 300000,
            cursors: new Map(),
        };
        this.#views.set(view.id, view);
        const result =
            request.anchor_row_id === undefined
                ? await this.#cache.request({
                      op: 'page',
                      session: index.id,
                      direction: 'before',
                      pivot: Number.MAX_SAFE_INTEGER,
                      limit: this.#limit(request.limit),
                  })
                : await this.#cache.request({ op: 'around', session: index.id, rowId: request.anchor_row_id, limit: this.#limit(request.limit) });
        await this.#authorize(context, index.id, signal);
        return this.#page(index, view, result);
    }

    /** Query a bounded keyset page; fetch older host data only when the cached edge needs it. */
    async page(context: AuthenticatedDeviceContext, request: TimelinePageRequest, signal = context.signal): Promise<TimelinePage> {
        const { index, view } = await this.#bound(context, request, signal);
        const pivot = view.cursors.get(request.cursor);
        if (pivot === undefined) {
            return fail('INVALID_REQUEST');
        }
        const limit = this.#limit(request.limit);
        let result = await this.#cache.request({ op: 'page', session: index.id, direction: request.direction, pivot, limit });
        let fetched = 0;
        while (request.direction === 'before' && result.items.length < limit && index.state.hasMore && fetched < 2) {
            await this.#backfill(index);
            fetched++;
            this.#validateView(index, view);
            signal.throwIfAborted();
            result = await this.#cache.request({ op: 'page', session: index.id, direction: request.direction, pivot, limit });
        }
        await this.#authorize(context, index.id, signal);
        this.#validateView(index, view);
        return this.#page(index, view, result, request.direction);
    }

    /** Restore a stable row anchor from the shared index without offset scans. */
    async around(context: AuthenticatedDeviceContext, request: TimelineAroundRequest, signal = context.signal): Promise<TimelinePage> {
        const { index, view } = await this.#bound(context, request, signal);
        const result = await this.#cache.request({ op: 'around', session: index.id, rowId: request.row_id, limit: this.#limit(request.limit) });
        await this.#authorize(context, index.id, signal);
        this.#validateView(index, view);
        return this.#page(index, view, result);
    }

    /** Return an immutable, verified UTF-8 byte segment; never decode the complete large body. */
    async body(context: AuthenticatedDeviceContext, request: TimelineBodyRequest, signal = context.signal): Promise<TimelineBodyChunk> {
        const { index, view } = await this.#bound(context, request, signal);
        if (!Number.isSafeInteger(request.offset) || request.offset < 0) {
            return fail('INVALID_REQUEST');
        }
        const maxBytes = request.max_bytes ?? 32768;
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 32768) {
            return fail('INVALID_REQUEST');
        }
        let result = await this.#cache.request({
            op: 'body',
            session: index.id,
            bodyId: request.body_id,
            revision: request.revision,
            offset: request.offset,
            maxBytes,
        });
        if (result === null && /^event:\d+$/.test(request.body_id)) {
            const seq = Number(request.body_id.slice(6));
            const page = await this.#gateway.history(index.address, { before_seq: seq + 1, through_seq: seq, max_messages: 1 }, signal);
            const raw = page.records.find(/** Restore only the exact publicly authorized source event. */ record => record.event.seq === seq);
            const restored = raw === undefined ? null : projectTimelineRecord(raw, index.id, index.generation);
            if (restored !== null && restored.item.body !== undefined && restored.item.revision === request.revision) {
                result = await this.#cache.request({
                    op: 'slice',
                    session: index.id,
                    bodyId: request.body_id,
                    revision: request.revision,
                    text: restored.text,
                    sha256: restored.item.body!.sha256,
                    offset: request.offset,
                    maxBytes,
                });
            }
        }
        await this.#authorize(context, index.id, signal);
        this.#validateView(index, view);
        if (result === null) {
            return fail('INVALID_REQUEST');
        }
        view.expires = Date.now() + 300000;
        return {
            ...this.#state(index, view),
            body_id: request.body_id,
            revision: request.revision,
            sha256: result.sha256,
            total_bytes: result.total,
            offset: request.offset,
            data_base64: result.data,
            next_offset: result.next,
            complete: result.next === result.total,
        };
    }

    /** Watch status only; every heartbeat rechecks device scope and version without raw ACK side effects. */
    async watch(context: AuthenticatedDeviceContext, request: TimelineWatchRequest, signal = context.signal): Promise<AsyncIterable<TimelineStatusFrame>> {
        const { index, view } = await this.#bound(context, request, signal);
        return this.#watch(context, index, view, AbortSignal.any([signal, context.signal, this.#controller.signal]));
    }

    /** Stop all shared host subscriptions before checkpointing and closing the worker. */
    async close(): Promise<void> {
        if (this.#closed) {
            return;
        }
        this.#closed = true;
        clearInterval(this.#reaper);
        this.#controller.abort();
        for (const index of this.#indexes.values()) {
            index.controller.abort();
        }
        await Promise.allSettled(
            [...this.#indexes.values()].flatMap(
                /** Drain owned follow and cache builds. */ index =>
                    [index.task, index.backfill, index.buildTask, index.write].filter(task => task !== undefined)
            )
        );
        this.#views.clear();
        this.#indexes.clear();
        await this.#cache.close();
    }

    /** Revalidate around async I/O; the current device revision is authoritative. */
    async #authorize(context: AuthenticatedDeviceContext, session: string, signal: AbortSignal) {
        signal.throwIfAborted();
        context.signal.throwIfAborted();
        if (this.#closed) {
            return fail('SUBSCRIPTION_CLOSED');
        }
        const authorized = await this.#sessions.authorizeSession(context, session, 'read.session');
        this.#access.require(context, 'read.session', authorized.workspace_id);
        return authorized;
    }

    /** Start exactly one follow snapshot per session, keeping global live index state bounded. */
    async #index(context: AuthenticatedDeviceContext, session: string, signal: AbortSignal): Promise<SessionIndex> {
        const auth = await this.#authorize(context, session, signal);
        let index = this.#indexes.get(session);
        if (index?.buildState === 'error' || index?.buildState === 'rebuild_required') {
            index.controller.abort();
            this.#indexes.delete(session);
            index = undefined;
        }
        if (index === undefined) {
            if (this.#indexes.size >= 32) {
                return fail('SLOW_CONSUMER');
            }
            const generation = syncGeneration(this.#instanceId, session);
            let resolve!: () => void;
            let reject!: (error: unknown) => void;
            const initializing = new Promise<void>((done, failed) => {
                resolve = done;
                reject = failed;
            });
            index = {
                id: session,
                generation,
                address: auth.address,
                controller: new AbortController(),
                state: { epoch: '', watermark: -1, oldest: 0, hasMore: true },
                buildState: 'building',
                initializing,
                write: Promise.resolve(),
                touched: Date.now(),
            };
            this.#indexes.set(session, index);
            index.task = this.#follow(index, resolve, reject);
        }
        await index.initializing;
        signal.throwIfAborted();
        index.touched = Date.now();
        if (index.buildState === 'error' || index.buildState === 'rebuild_required') {
            return fail('INVALID_REQUEST');
        }
        return index;
    }

    /** Consume the public stream serially so worker backpressure cannot accumulate a hidden plugin queue. */
    async #follow(index: SessionIndex, ready: () => void, reject: (error: unknown) => void): Promise<void> {
        let initialized = false;
        try {
            index.state = await this.#cache.request({ op: 'init', session: index.id, generation: index.generation });
            this.#requireOwner(index);
            const follow = boundedStream(
                /** Eagerly drain the host behind a byte limit even while the worker is busy. */ signal => this.#frames(index, signal),
                index.controller.signal,
                16 * 1024 * 1024,
                /** This internal shared subscription owns no device authorization. */ () => {}
            );
            for await (const frame of follow) {
                if (index.controller.signal.aborted) {
                    break;
                }
                if (frame.type === 'assistant-stream') {
                    continue;
                }
                if (!initialized) {
                    if (frame.type !== 'snapshot') {
                        throw new Error('TIMELINE_SNAPSHOT_REQUIRED');
                    }
                    this.#contiguous(frame.records, frame.cursor);
                    const oldest = frame.records[0]?.event.seq ?? frame.cursor + 1;
                    const overlaps = index.state.watermark >= oldest - 1;
                    const start = overlaps ? Math.min(index.state.oldest, oldest) : oldest;
                    const more = frame.hasMore && (!overlaps || index.state.hasMore);
                    await this.#apply(index, frame.records, start, frame.cursor, more, !overlaps);
                    this.#requireOwner(index);
                    initialized = true;
                    index.buildState = index.state.hasMore ? 'building' : 'ready';
                    this.#changes.emit(index.id);
                    ready();
                    index.buildTask = this.#buildAll(index);
                } else if (frame.type === 'event') {
                    if (frame.event.seq <= index.state.watermark) {
                        await this.#apply(index, [frame], index.state.oldest, index.state.watermark, index.state.hasMore);
                    } else {
                        if (frame.event.seq !== index.state.watermark + 1) {
                            throw new Error('TIMELINE_SEQUENCE_GAP');
                        }
                        await this.#apply(index, [frame], index.state.oldest, frame.event.seq, index.state.hasMore);
                    }
                } else {
                    throw new Error('TIMELINE_UNEXPECTED_SNAPSHOT');
                }
            }
            if (!index.controller.signal.aborted) {
                throw new Error(initialized ? 'TIMELINE_FOLLOW_ENDED' : 'TIMELINE_SNAPSHOT_REQUIRED');
            }
        } catch (error) {
            if (this.#owns(index)) {
                index.buildState = initialized ? 'rebuild_required' : 'error';
                index.controller.abort(error);
                this.#changes.emit(index.id);
            }
            reject(error);
        }
    }

    /** Admit only a bounded contiguous snapshot tail; omitted history is rebuilt through the public page API. */
    async *#frames(index: SessionIndex, signal: AbortSignal): AsyncIterable<RawFollowFrame> {
        for await (const frame of this.#gateway.follow(index.address, signal, { max_messages: 1, assistant_stream: false })) {
            if (frame.type === 'assistant-stream') {
                continue;
            }
            if (frame.type !== 'snapshot') {
                yield frame;
                continue;
            }
            this.#contiguous(frame.records, frame.cursor);
            // Older gateways may ignore the opening budget. Keep room in the unchanged 16 MiB queue for live events.
            let bytes = 512;
            let start = frame.records.length;
            while (start > 0) {
                const size = Buffer.byteLength(JSON.stringify(frame.records[start - 1])) + 1;
                if (bytes + size > 8 * 1024 * 1024) {
                    break;
                }
                bytes += size;
                start--;
            }
            yield { type: 'snapshot', cursor: frame.cursor, records: frame.records.slice(start), hasMore: frame.hasMore || start > 0 };
        }
    }

    /** Single-flight older-page construction shares a strict two-builder process budget. */
    async #backfill(index: SessionIndex): Promise<void> {
        if (index.backfill !== undefined) {
            return index.backfill;
        }
        index.backfill = this.#buildPage(index);
        try {
            await index.backfill;
        } finally {
            index.backfill = undefined;
        }
    }

    /** Build old history incrementally after first paint, yielding between bounded public pages. */
    async #buildAll(index: SessionIndex): Promise<void> {
        try {
            while (index.state.hasMore && !index.controller.signal.aborted && index.buildState === 'building') {
                await delay(10, undefined, { signal: index.controller.signal });
                await this.#backfill(index);
            }
        } catch {
            if (this.#owns(index)) {
                index.buildState = 'error';
                this.#changes.emit(index.id);
            }
        }
    }

    /** Read one progressing, contiguous public page and publish its coverage atomically. */
    async #buildPage(index: SessionIndex): Promise<void> {
        while (this.#building >= 2) {
            await delay(5, undefined, { signal: index.controller.signal });
        }
        this.#building++;
        try {
            this.#requireOwner(index);
            const before = index.state.oldest;
            const page = await this.#gateway.history(index.address, { before_seq: before, max_messages: 40 }, index.controller.signal);
            this.#requireOwner(index);
            const oldest = page.records[0]?.event.seq;
            if (oldest === undefined || oldest >= before) {
                if (page.hasMore || before > 0) {
                    throw new Error('TIMELINE_HISTORY_NO_PROGRESS');
                }
            } else {
                this.#contiguous(page.records, before - 1);
            }
            await this.#apply(index, page.records, oldest ?? before, index.state.watermark, page.hasMore);
            this.#requireOwner(index);
            index.buildState = page.hasMore ? 'building' : 'ready';
            this.#changes.emit(index.id);
        } catch (error) {
            if (this.#owns(index)) {
                index.buildState = 'error';
                index.controller.abort(error);
                this.#changes.emit(index.id);
            }
            throw error;
        } finally {
            this.#building--;
        }
    }

    /** Fail closed on event holes; host message pages must cover the requested event cut. */
    #contiguous(records: readonly RawRecord[], cursor: number): void {
        for (let position = 0; position < records.length; position++) {
            const seq = records[position]!.event.seq;
            if (!Number.isSafeInteger(seq) || seq < 0 || (position > 0 && seq !== records[position - 1]!.event.seq + 1)) {
                throw new Error('TIMELINE_SEQUENCE_GAP');
            }
        }
        if (records.length > 0 && records.at(-1)!.event.seq !== cursor) {
            throw new Error('TIMELINE_SEQUENCE_GAP');
        }
    }

    /** Preserve original human rows across model-surface replacement and publish safe descriptors only. */
    async #apply(
        index: SessionIndex,
        records: readonly RawRecord[],
        oldest: number,
        watermark: number,
        hasMore: boolean,
        resetCoverage = false
    ): Promise<void> {
        const task = index.write.then(
            /** Serialize follow and history batches before publishing coverage. */ () =>
                this.#writeBatch(index, records, oldest, watermark, hasMore, resetCoverage)
        );
        index.write = task.catch(/** A rejected write must not prevent later recovery attempts from settling. */ () => {});
        return task;
    }

    /** Serialize batch rows while retaining previous visible coverage until its final transaction. */
    async #writeBatch(
        index: SessionIndex,
        records: readonly RawRecord[],
        oldest: number,
        watermark: number,
        hasMore: boolean,
        resetCoverage: boolean
    ): Promise<void> {
        this.#requireOwner(index);
        const previous = { ...index.state };
        oldest = previous.watermark < 0 || resetCoverage ? oldest : Math.min(previous.oldest, oldest);
        watermark = Math.max(previous.watermark, watermark);
        hasMore = previous.watermark < 0 || resetCoverage ? hasMore : previous.hasMore && hasMore;
        let rows: import('./cache-types.ts').CachedTimelineRow[] = [];
        let bytes = 0;
        let replace = false;
        for (let start = 0; start < records.length; start++) {
            const raw = records[start]!;
            const projected = projectTimelineRecord(raw, index.id, index.generation);
            replace ||= typeof raw.event.surfaceOp === 'object' && raw.event.surfaceOp !== null && raw.event.seq > previous.watermark;
            if (projected !== null) {
                rows.push(projected);
                bytes += Buffer.byteLength(projected.text);
            }
            const last = start === records.length - 1;
            if (!last && rows.length < 16 && bytes < 2 * 1024 * 1024) {
                continue;
            }
            this.#requireOwner(index);
            const state = await this.#cache.request({
                op: 'apply',
                session: index.id,
                generation: index.generation,
                rows,
                oldest: last ? oldest : previous.oldest,
                watermark: last ? watermark : previous.watermark,
                hasMore: last ? hasMore : previous.hasMore,
                replace,
            });
            this.#requireOwner(index);
            index.state = state;
            rows = [];
            bytes = 0;
            replace = false;
        }
        if (records.length === 0) {
            this.#requireOwner(index);
            const state = await this.#cache.request({
                op: 'apply',
                session: index.id,
                generation: index.generation,
                rows: [],
                oldest,
                watermark,
                hasMore,
                replace: false,
            });
            this.#requireOwner(index);
            index.state = state;
        }
        this.#changes.emit(index.id);
    }

    /** Only the current noncancelled owner may enqueue cache writes or publish build state. */
    #owns(index: SessionIndex): boolean {
        return this.#indexes.get(index.id) === index && !index.controller.signal.aborted;
    }

    /** Reject late host results before they can write into a replacement owner's shared session. */
    #requireOwner(index: SessionIndex): void {
        if (!this.#owns(index)) {
            fail('SUBSCRIPTION_CLOSED');
        }
    }

    /** Validate opaque view identity, version and expiry before accessing the worker. */
    async #bound(context: AuthenticatedDeviceContext, request: TimelineWatchRequest, signal: AbortSignal): Promise<{ index: SessionIndex; view: View }> {
        const index = await this.#index(context, request.session_id, signal);
        try {
            index.state = await this.#cache.request({ op: 'state', session: index.id });
        } catch {
            index.buildState = 'rebuild_required';
            return fail('INVALID_REQUEST');
        }
        const view = this.#views.get(request.view_id);
        if (view === undefined) {
            return fail('INVALID_REQUEST', { reason: 'timeline_view_stale' });
        }
        if (view.device !== context.device_id || view.revision !== context.revision || view.session !== index.id) {
            return fail('INVALID_REQUEST');
        }
        if (request.generation !== index.generation || request.history_epoch !== index.state.epoch) {
            return fail('INVALID_REQUEST', { reason: 'timeline_view_stale' });
        }
        this.#validateView(index, view);
        return { index, view };
    }

    /** No MVCC: a changed published row or rebuilt index invalidates all older views. */
    #validateView(index: SessionIndex, view: View): void {
        if (view.expires <= Date.now()) {
            fail('INVALID_REQUEST', { reason: 'timeline_view_expired' });
        }
        if (this.#indexes.get(index.id) !== index || view.owner !== index || this.#views.get(view.id) !== view || view.epoch !== index.state.epoch) {
            fail('INVALID_REQUEST', { reason: 'timeline_view_stale' });
        }
    }

    /** Supply current independently measured index watermarks without claiming raw-sync completion. */
    #state(index: SessionIndex, view: View): TimelineState {
        return {
            session_id: index.id,
            generation: index.generation,
            history_epoch: index.state.epoch,
            view_id: view.id,
            watermark: index.state.watermark,
            indexed_through: index.state.watermark,
            build_state: index.buildState,
        };
    }

    /** Bound result bytes and emit identity-bound random cursor handles instead of offsets. */
    #page(
        index: SessionIndex,
        view: View,
        result: { items: TimelinePage['items']; before: boolean; after: boolean },
        direction: 'before' | 'after' = 'before'
    ): TimelinePage {
        this.#validateView(index, view);
        view.expires = Date.now() + 300000;
        const items = [...result.items];
        let encodedBytes =
            2 +
            items.reduce(
                /** Charge each descriptor once instead of repeatedly serializing the entire window. */ (total, item) =>
                    total + Buffer.byteLength(JSON.stringify(item)) + 1,
                0
            );
        let omitted = false;
        while (encodedBytes > 180 * 1024) {
            omitted = true;
            const removed = direction === 'before' ? items.shift()! : items.pop()!;
            encodedBytes -= Buffer.byteLength(JSON.stringify(removed)) + 1;
        }
        const first = items[0]?.sort_seq;
        const last = items.at(-1)?.sort_seq;
        /** Keep only the latest handful of cursor handles; callers retain stable row anchors for jumps. */
        const cursor = (seq: number): string => {
            while (view.cursors.size >= 32) {
                view.cursors.delete(view.cursors.keys().next().value!);
            }
            const key = randomUUID();
            view.cursors.set(key, seq);
            return key;
        };
        return {
            ...this.#state(index, view),
            items,
            ranges: index.state.watermark >= index.state.oldest ? [{ start_seq: index.state.oldest, end_seq: index.state.watermark }] : [],
            gaps: index.state.oldest > 0 ? [{ start_seq: 0, end_seq: index.state.oldest - 1 }] : [],
            ...(first === undefined && !index.state.hasMore ? {} : { before_cursor: cursor(first ?? index.state.oldest) }),
            ...(last === undefined ? {} : { after_cursor: cursor(last) }),
            has_more_before: result.before || index.state.hasMore || (omitted && direction === 'before'),
            has_more_after: result.after || (omitted && direction === 'after'),
        };
    }

    /** Clamp internal calls too; RPC validation is not the service's resource boundary. */
    #limit(limit: number | undefined): number {
        const value = limit ?? 40;
        if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
            return fail('INVALID_REQUEST');
        }
        return value;
    }

    /** Prune expired handles on opens so disconnected devices cannot accumulate views. */
    #pruneViews(): void {
        for (const [id, view] of this.#views) {
            if (view.expires <= Date.now()) {
                this.#views.delete(id);
            }
        }
    }

    /** Heartbeat-based hints remain recoverable by open even if every notification was lost. */
    async *#watch(context: AuthenticatedDeviceContext, index: SessionIndex, view: View, signal: AbortSignal): AsyncIterable<TimelineStatusFrame> {
        while (!signal.aborted) {
            await this.#authorize(context, index.id, signal);
            this.#validateView(index, view);
            view.expires = Date.now() + 300000;
            index.touched = Date.now();
            const version = JSON.stringify([index.state, index.buildState]);
            yield { ...this.#state(index, view), type: 'timeline.status', heartbeat_ms: 5000 };
            if (version !== JSON.stringify([index.state, index.buildState])) {
                continue;
            }
            try {
                await this.#waitForChange(index.id, signal);
            } catch (error) {
                if (signal.aborted) {
                    return;
                }
                throw error;
            }
        }
    }

    /** Coalesce arbitrary index changes into one pull, cleaning timer and abort listeners together. */
    async #waitForChange(session: string, signal: AbortSignal): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            /** Release all registrations regardless of heartbeat, version change or cancellation. */
            const cleanup = (): void => {
                clearTimeout(timer);
                this.#changes.off(session, changed);
                signal.removeEventListener('abort', aborted);
            };
            /** A single change wakes the consumer; no event payload backlog is retained. */
            const changed = (): void => {
                cleanup();
                resolve();
            };
            /** Cancellation never waits for the next five-second heartbeat. */
            const aborted = (): void => {
                cleanup();
                reject(signal.reason);
            };
            const timer = setTimeout(changed, 5000);
            this.#changes.once(session, changed);
            signal.addEventListener('abort', aborted, { once: true });
            if (signal.aborted) {
                aborted();
            }
        });
    }
}
