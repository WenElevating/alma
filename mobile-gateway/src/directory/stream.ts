/** Per-device directory projection with atomic snapshots and a bounded handoff. */
import { createHash, randomUUID } from 'node:crypto';
import type {
    AuthenticatedDeviceContext,
    DirectoryFrame,
    DirectoryRequest,
    DirectoryRow,
    DirectorySnapshotPart,
    DirectoryWorkspace,
} from '../../protocol/src/index.ts';
import { assertDirectoryFrame, directoryFrameBytes, fail, MAX_DIRECTORY_FRAME_BYTES, MAX_DIRECTORY_SNAPSHOT_BYTES } from '../../protocol/src/index.ts';
import { hasLiveWorkspaceScope } from '../access/workspace-grant.ts';
import type { SessionAccess } from '../sessions/ports.ts';
import type { DirectoryChange, DirectoryStateCache } from './state.ts';

export interface DirectoryStreamOptions {
    readonly heartbeatMs?: number;
    readonly maxQueueBytes?: number;
    readonly hostInstanceId: string;
    readonly now?: () => number;
    readonly log?: (event: string, data?: Record<string, unknown>) => void;
    /** Share device/process application queue bytes; rejection must not create a waiting queue. */
    readonly reserve?: (context: AuthenticatedDeviceContext, bytes: number) => () => void;
}

const CHUNK_TARGET_BYTES = 60 * 1024;

/** Owns authorization, snapshot/live handoff and per-subscription resource cleanup. */
export class DirectoryStreamService {
    readonly #cache: DirectoryStateCache;
    readonly #access: SessionAccess;
    readonly #options: DirectoryStreamOptions;

    /** Reuse the shared state cache without taking ownership of its lifetime. */
    constructor(cache: DirectoryStateCache, access: SessionAccess, options: DirectoryStreamOptions) {
        this.#cache = cache;
        this.#access = access;
        this.#options = options;
    }

    /**
     * 工作区集合发生变化：让状态机重建一版快照（宿主接线在 bootstrap）。
     *
     * 授权规则（`workspace_scope=all`）本身不依赖这一步；这里只负责把"多了/少了
     * 哪个工作区"及时推给订阅中的手机，避免列表等到下一次全量对账（60s）。
     * @returns 快照重建完成的 Promise；没有变化时几乎立即返回。
     */
    syncWorkspaces(): Promise<void> {
        return this.#cache.syncWorkspaces();
    }

    /**
     * 目录数据是否还能宣称"新鲜"。
     *
     * 只回答宿主读取是否还在产出：运输是否活着由心跳/连接层回答。两者必须分开——
     * 心跳继续发而宿主读不出来，会让客户端把一份停摆的列表当成实时数据。
     *
     * @returns 连续失败为 0（正常）或最近一次成功读仍在预算内时为 true。
     */
    #healthy(): boolean {
        const health = this.#cache.health();
        if (health.consecutiveFailures === 0) {
            return true;
        }
        const budget = (this.#options.heartbeatMs ?? 15_000) * 2;
        const last = health.lastSuccessAt;
        return last !== null && (this.#options.now ?? Date.now)() - last <= budget;
    }

    /** Subscribe before capturing the initial waterline; abort always releases the listener. */
    async *stream(context: AuthenticatedDeviceContext, request: DirectoryRequest, signal: AbortSignal): AsyncIterable<DirectoryFrame> {
        this.#workspaceFilter(context);
        await this.#cache.ensureStarted();
        this.#workspaceFilter(context);
        if (signal.aborted || context.signal.aborted) {
            return;
        }
        const generation = createHash('sha256')
            .update(JSON.stringify([this.#options.hostInstanceId, context.device_id, context.revision]))
            .digest('hex');
        const v2 = request.v === 2;
        const visible = new Set<string>();
        const queue: { change: DirectoryChange; bytes: number; release: () => void }[] = [];
        const reservations = new Set<() => void>();
        let queuedBytes = 0;
        let failure: unknown;
        let closed = false;
        let heartbeat = false;
        let wake: (() => void) | undefined;
        const reserve = this.#options.reserve;
        /** Own every queued change/current frame until transfer, cancellation or terminal rejection. */
        const reserveBytes = (bytes: number): (() => void) => {
            const releaseShared = reserve?.(context, bytes);
            let active = true;
            /** Abort and generator finally may both unwind the same local reservation. */
            const release = () => {
                if (!active) {
                    return;
                }
                active = false;
                reservations.delete(release);
                releaseShared?.();
            };
            reservations.add(release);
            return release;
        };
        /** No suspended consumer is needed to release a rejected or cancelled queue. */
        const releaseAll = () => {
            for (const release of reservations) {
                release();
            }
            queue.length = 0;
            queuedBytes = 0;
        };
        /** Wake a pending read without retaining a completed resolver. */
        const notify = () => {
            const current = wake;
            wake = undefined;
            current?.();
        };
        /** Bound source callbacks as well as the consumer-facing transport queue. */
        const unsubscribe = this.#cache.onChange(change => {
            if (closed || failure !== undefined) {
                return;
            }
            try {
                this.#workspaceFilter(context);
                const bytes = Buffer.byteLength(JSON.stringify(change));
                if (queuedBytes + bytes > (this.#options.maxQueueBytes ?? 256 * 1024)) {
                    throw new Error('DIRECTORY_QUEUE_OVERFLOW');
                }
                const release = reserveBytes(bytes);
                queue.push({ change, bytes, release });
                queuedBytes += bytes;
            } catch (error) {
                failure = error;
                releaseAll();
            }
            notify();
        });
        const timer = setInterval(() => {
            heartbeat = true;
            notify();
        }, this.#options.heartbeatMs ?? 15_000);
        timer.unref();
        /** Cancellation disposes producer resources immediately, even while yield is suspended. */
        const close = () => {
            if (closed) {
                return;
            }
            closed = true;
            unsubscribe();
            clearInterval(timer);
            signal.removeEventListener('abort', close);
            context.signal.removeEventListener('abort', close);
            releaseAll();
            notify();
        };
        signal.addEventListener('abort', close, { once: true });
        context.signal.addEventListener('abort', close, { once: true });
        if (signal.aborted || context.signal.aborted) {
            close();
        }
        try {
            /** Recheck authorization/cancellation on every pull, including delegated snapshot parts. */
            const authorize = () => this.#workspaceFilter(context);
            /** A terminal resync releases the whole subscription instead of only its snapshot helper. */
            const publish = function* (frames: Iterable<DirectoryFrame>): Generator<DirectoryFrame, boolean> {
                for (const frame of frames) {
                    authorize();
                    if (closed) {
                        return false;
                    }
                    if (failure !== undefined) {
                        yield { type: 'directory.resync', v: 1, ...(v2 ? { generation } : {}), reason: 'buffer_overflow' };
                        return false;
                    }
                    let release: () => void;
                    try {
                        release = reserveBytes(directoryFrameBytes(frame));
                    } catch (error) {
                        failure = error;
                        releaseAll();
                        yield { type: 'directory.resync', v: 1, ...(v2 ? { generation } : {}), reason: 'buffer_overflow' };
                        return false;
                    }
                    try {
                        yield frame;
                    } finally {
                        release();
                    }
                    if (frame.type === 'directory.resync') {
                        return false;
                    }
                }
                return true;
            };
            let snapshot = this.#cache.snapshot();
            if (v2 && request.generation !== undefined && request.generation !== generation) {
                yield* publish([{ type: 'directory.resync', v: 1, generation, reason: 'generation_changed' }]);
                return;
            }
            let caught = v2 && request.generation === generation && request.cursor !== undefined ? this.#cache.catchUp(request.cursor) : null;
            if (caught !== null && caught.every(change => change.kind === 'delta' && change.previous !== undefined)) {
                const previous = new Map(snapshot.rows.map(row => [row.session_id, row]));
                for (const change of [...caught].reverse()) {
                    if (change.kind !== 'delta') {
                        continue;
                    }
                    for (const row of change.upsert) {
                        previous.delete(row.session_id);
                    }
                    for (const row of change.previous ?? []) {
                        previous.set(row.session_id, row);
                    }
                }
                const allowed = this.#workspaceFilter(context);
                for (const row of previous.values()) {
                    if (allowed(row.workspace_id)) {
                        visible.add(row.session_id);
                    }
                }
                for (const change of caught) {
                    if (!(yield* publish(this.#project(context, change, visible, generation, true)))) {
                        return;
                    }
                }
                if (caught.length === 0) {
                    if (!(yield* publish([{ type: 'directory.delta', v: 1, generation, seq: snapshot.seq, upsert: [], remove: [] }]))) {
                        return;
                    }
                }
            } else {
                if (v2 && request.cursor !== undefined) {
                    yield* publish([{ type: 'directory.resync', v: 1, generation, reason: 'continuity_unproven' }]);
                    return;
                }
                if (!(yield* publish(this.#snapshot(context, snapshot, visible, generation, v2)))) {
                    return;
                }
            }
            if (v2 && !(yield* publish([{ type: 'directory.current', v: 2, generation, seq: snapshot.seq }]))) {
                return;
            }
            // Live processing needs only the handoff waterline, not retained baseline/history rows.
            snapshot = { seq: snapshot.seq, workspaces: [], rows: [] };
            caught = null;
            this.#options.log?.('directory.stream.opened', { device: context.device_id, v: v2 ? 2 : 1 });
            while (true) {
                this.#workspaceFilter(context);
                if (closed) {
                    return;
                }
                if (failure !== undefined) {
                    yield { type: 'directory.resync', v: 1, ...(v2 ? { generation } : {}), reason: 'buffer_overflow' };
                    return;
                }
                const item = queue.shift();
                if (item !== undefined) {
                    queuedBytes -= item.bytes;
                    item.release();
                    if (item.change.seq > snapshot.seq) {
                        if (!(yield* publish(this.#project(context, item.change, visible, generation, v2)))) {
                            return;
                        }
                    }
                    continue;
                }
                if (heartbeat) {
                    heartbeat = false;
                    if (!this.#healthy()) {
                        // 宿主读取已经停摆：心跳只证明运输活着，继续发等于宣称"数据新鲜"。
                        // 用既有的 resync 帧让客户端降级重连，重连仍失败就走既有失败/退避路径。
                        this.#options.log?.('directory.health_withheld', { device: context.device_id, ...this.#cache.health() });
                        yield { type: 'directory.resync', v: 1, ...(v2 ? { generation } : {}), reason: 'continuity_unproven' };
                        return;
                    }
                    if (
                        !(yield* publish([
                            { type: 'directory.heartbeat', v: 1, ...(v2 ? { generation } : {}), seq: this.#cache.seq, at: (this.#options.now ?? Date.now)() },
                        ]))
                    ) {
                        return;
                    }
                    continue;
                }
                await new Promise<void>(resolve => {
                    wake = resolve;
                });
            }
        } finally {
            close();
            this.#options.log?.('directory.stream.closed', { device: context.device_id });
        }
    }

    /** Validate current revision and read scope before any frame crosses the boundary. */
    #workspaceFilter(context: AuthenticatedDeviceContext): (workspaceId: string) => boolean {
        const device = this.#access.current(context);
        if (!device.scopes.includes('read.session')) {
            return fail('FORBIDDEN');
        }
        // `all` 授权按宿主当前注册表现算，不缓存设备：新建工作区的行随下一帧就能到手机。
        if (hasLiveWorkspaceScope(device)) {
            return () => true;
        }
        const allowed = new Set(device.workspace_ids);
        return (workspaceId: string): boolean => allowed.has(workspaceId);
    }

    /** Project deletions only from rows that this subscription has previously exposed. */
    *#project(context: AuthenticatedDeviceContext, change: DirectoryChange, visible: Set<string>, generation: string, v2: boolean): Iterable<DirectoryFrame> {
        if (change.kind === 'snapshot') {
            yield* this.#snapshot(context, change, visible, generation, v2);
            if (v2) {
                yield { type: 'directory.current', v: 2, generation, seq: change.seq };
            }
            return;
        }
        const allowed = this.#workspaceFilter(context);
        const upsert: DirectoryRow[] = [];
        const remove: string[] = [];
        for (const id of change.remove) {
            if (visible.delete(id)) {
                remove.push(id);
            }
        }
        for (const row of change.upsert) {
            if (allowed(row.workspace_id)) {
                visible.add(row.session_id);
                upsert.push(row);
            } else if (visible.delete(row.session_id)) {
                remove.push(row.session_id);
            }
        }
        const frame: DirectoryFrame = { type: 'directory.delta', v: 1, ...(v2 ? { generation } : {}), seq: change.seq, upsert, remove };
        if (directoryFrameBytes(frame) > MAX_DIRECTORY_FRAME_BYTES) {
            yield { type: 'directory.resync', v: 1, ...(v2 ? { generation } : {}), reason: 'delta_limit' };
            return;
        }
        yield assertDirectoryFrame(frame);
    }

    /** Build a bounded baseline; legacy clients receive one frame or explicit pagination fallback. */
    *#snapshot(
        context: AuthenticatedDeviceContext,
        snapshot: { seq: number; workspaces: readonly DirectoryWorkspace[]; rows: readonly DirectoryRow[] },
        visible: Set<string>,
        generation: string,
        v2: boolean
    ): Iterable<DirectoryFrame> {
        const allowed = this.#workspaceFilter(context);
        const workspaces = snapshot.workspaces.filter(workspace => allowed(workspace.workspace_id));
        const sessions = snapshot.rows.filter(row => allowed(row.workspace_id));
        visible.clear();
        for (const row of sessions) {
            visible.add(row.session_id);
        }
        if (!v2) {
            const frame: DirectoryFrame = {
                type: 'directory.snapshot',
                v: 1,
                host_instance_id: this.#options.hostInstanceId,
                seq: snapshot.seq,
                workspaces,
                sessions,
            };
            if (directoryFrameBytes(frame) > MAX_DIRECTORY_FRAME_BYTES) {
                yield { type: 'directory.resync', v: 1, reason: 'pagination_required' };
                return;
            }
            yield assertDirectoryFrame(frame);
            return;
        }
        const snapshotId = randomUUID();
        /** Re-scan fixed row references instead of retaining an entire encoded snapshot per consumer. */
        function* parts(): Iterable<DirectorySnapshotPart> {
            let index = 0;
            /** Both passes use identical identity, waterline, ordering and byte boundaries. */
            const part = (type: DirectorySnapshotPart['type'], ws: DirectoryWorkspace[] = [], rows: DirectoryRow[] = []): DirectorySnapshotPart => ({
                type,
                v: 2,
                generation,
                snapshot_id: snapshotId,
                seq: snapshot.seq,
                index: index++,
                workspaces: ws,
                sessions: rows,
            });
            yield part('directory.snapshot_begin');
            let ws: DirectoryWorkspace[] = [];
            let rows: DirectoryRow[] = [];
            let size = 0;
            for (const workspace of workspaces) {
                const length = Buffer.byteLength(JSON.stringify(workspace)) + 1;
                if (size + length > CHUNK_TARGET_BYTES) {
                    yield part('directory.snapshot_chunk', ws, rows);
                    ws = [];
                    rows = [];
                    size = 0;
                }
                ws.push(workspace);
                size += length;
            }
            for (const row of sessions) {
                const length = Buffer.byteLength(JSON.stringify(row)) + 1;
                if (size + length > CHUNK_TARGET_BYTES) {
                    yield part('directory.snapshot_chunk', ws, rows);
                    ws = [];
                    rows = [];
                    size = 0;
                }
                rows.push(row);
                size += length;
            }
            if (ws.length > 0 || rows.length > 0) {
                yield part('directory.snapshot_chunk', ws, rows);
            }
            yield part('directory.snapshot_end');
        }
        let totalBytes = 0;
        for (const frame of parts()) {
            const bytes = directoryFrameBytes(frame);
            totalBytes += bytes;
            if (bytes > MAX_DIRECTORY_FRAME_BYTES || totalBytes > MAX_DIRECTORY_SNAPSHOT_BYTES) {
                yield { type: 'directory.resync', v: 1, generation, reason: 'snapshot_limit' };
                return;
            }
        }
        for (const frame of parts()) {
            yield assertDirectoryFrame(frame);
        }
    }
}
