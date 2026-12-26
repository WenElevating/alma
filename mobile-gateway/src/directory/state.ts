// 目录状态机：唯一持有"工作区 + 会话行"快照的地方。
//
// 职责（也只做这些）：
//  1. 收变更信号 → 打脏（不打日志、不读数据）；
//  2. 100ms 合批 → 只对脏会话做**定向读** → 与旧行比对 → 产出增量；
//  3. 维护 seq 与最近 N 条增量（供断线续传）；
//  4. 60s 全量对账（事件源漏了也能自愈）；
//  5. 读失败时按独立退避重试，并把健康度交给推送层判断"还能不能宣称新鲜"。
//
// 明确不做：授权过滤（在推送层）、背压（boundedStream）、协议帧（stream.ts）。
// 这样它能被单测直接驱动：喂 reader/source，断言产出的增量。
import type { DirectoryRow, DirectoryWorkspace } from '../../protocol/src/index.ts';
import type { ChangeReason, DirectoryChangeSource, DirectoryHealth, DirectoryReader, DirectoryRowsResult, DirectoryRowTier } from './ports.ts';

/** 一条已产出的变更；`seq` 单调递增，续传按它对账。 */
export type DirectoryChange =
    | {
          readonly kind: 'snapshot';
          readonly seq: number;
          readonly workspaces: readonly DirectoryWorkspace[];
          readonly rows: readonly DirectoryRow[];
      }
    | {
          readonly kind: 'delta';
          readonly seq: number;
          readonly upsert: readonly DirectoryRow[];
          readonly remove: readonly string[];
          /** Previous changed/deleted rows allow a safe per-device resume projection. */
          readonly previous?: readonly DirectoryRow[];
      };

export interface DirectoryStateOptions {
    /** 合批窗口：窗口内的多次打脏合并成一次读 + 一帧。 */
    readonly flushMs?: number;
    /** 全量对账间隔（事件源漏事件时的自愈）。 */
    readonly reconcileMs?: number;
    /**
     * 工作区集合的兜底轮询间隔（毫秒）；0 表示关闭。
     *
     * 正常路径由宿主在注册表写入后直接调用 {@link DirectoryStateCache.syncWorkspaces}
     * （DSH 用 `domain/changed` 事件），这条轮询只兜"宿主不发事件"的情况：只读工作区
     * 列表、比 id 序列，不读会话行。
     */
    readonly workspacePollMs?: number;
    /** 单次 flush 的脏集合上限；超过就退化成全量读（比逐条读便宜）。 */
    readonly maxDirty?: number;
    /** 保留多少条增量用于续传。 */
    readonly historyLength?: number;
    readonly now?: () => number;
    /** 抖动源注入点：退避带 ±10% 抖动，测试要能复现。 */
    readonly random?: () => number;
    readonly log?: (event: string, data?: Record<string, unknown>) => void;
}

const DEFAULTS = {
    flushMs: 100,
    reconcileMs: 60_000,
    workspacePollMs: 30_000,
    maxDirty: 200,
    historyLength: 256,
} as const;

/**
 * 失败重试的共享退避：500ms 起、指数增长至 5s，附带有界抖动（±10%）。
 *
 * 与正常合批的 100ms 分开：正常更新追求的是"一次事件一次读"，失败重试追求的是
 * "不要把一个读不动的宿主按住猛打"。连续 token/status 只合并脏集合，不重置退避。
 *
 * @param failures 连续失败次数（≥1）。
 * @param random 返回 [0,1) 的抖动源。
 * @returns 毫秒延迟。
 */
export function retryDelayOf(failures: number, random: () => number): number {
    const base = Math.min(500 * 2 ** Math.max(0, failures - 1), 5_000);
    const jitter = 0.9 + random() * 0.2;
    return Math.round(base * jitter);
}

/** 行差异：只产出真正变化的行，字段级等价走 JSON 比较（行很短，够快也够稳）。 */
export function diffRows(previous: ReadonlyMap<string, DirectoryRow>, next: readonly DirectoryRow[]): { upsert: DirectoryRow[]; remove: string[] } {
    const upsert: DirectoryRow[] = [];
    const seen = new Set<string>();
    for (const row of next) {
        seen.add(row.session_id);
        const before = previous.get(row.session_id);
        if (before === undefined || JSON.stringify(before) !== JSON.stringify(row)) upsert.push(row);
    }
    const remove: string[] = [];
    for (const id of previous.keys()) if (!seen.has(id)) remove.push(id);
    return { upsert, remove };
}

/**
 * 全量读结果的提交栅栏。
 *
 * 全量读期间，定向读可能已经发布了更新的状态（例如全量读是宿主的列表快照，
 * 而同一时刻的 `agent/status` 已经把某条会话读成 `running`）。此时若直接用全量
 * 结果覆盖，列表会退回到读前的状态——而它会被铸成一个**更"新"的 seq**，客户端
 * 按序号接受，无从纠正。所以：
 *
 * - 读开始之后发布过的行，保留缓存里的那一行，并交给调用方重新打脏；
 * - 候选里缺席、但读开始之后发布过的行，同样保留（不当成删除）。
 *
 * 在"权威全量读"（读取开始不早于本次调用）的契约下，本栅栏不会触发；它保护的是
 * 宿主/闸门未来放宽为有界复用时，绝不允许更旧的全量覆盖更新的行。
 *
 * @param previous 当前快照。
 * @param publishedAt 每条会话最近一次发布的提交时钟。
 * @param readStartStamp 全量读开始时的提交时钟。
 * @param rows 全量读返回的行。
 * @returns 合并后的候选快照与被栅栏挡下（需要重新读取）的会话 id。
 */
export function fenceFullRead(
    previous: ReadonlyMap<string, DirectoryRow>,
    publishedAt: ReadonlyMap<string, number>,
    readStartStamp: number,
    rows: readonly DirectoryRow[]
): { next: Map<string, DirectoryRow>; superseded: string[] } {
    const next = new Map<string, DirectoryRow>();
    const superseded: string[] = [];
    const publishedAfter = (sessionId: string): boolean => (publishedAt.get(sessionId) ?? -1) > readStartStamp;
    for (const row of rows) {
        if (publishedAfter(row.session_id)) {
            const current = previous.get(row.session_id);
            if (current !== undefined) {
                next.set(row.session_id, current);
                superseded.push(row.session_id);
                continue;
            }
        }
        next.set(row.session_id, row);
    }
    for (const [sessionId, row] of previous) {
        if (next.has(sessionId)) {
            continue;
        }
        if (publishedAfter(sessionId)) {
            next.set(sessionId, row);
            superseded.push(sessionId);
        }
    }
    return { next, superseded };
}

/**
 * 变更原因 → 定向读档位。
 *
 * 流式输出会以毫秒级密度产生 `session/event`，但其中绝大多数只改变运行态；
 * 把这类变更压到「状态档」后，宿主不再为每个 token 重算标题/计划/统计投影。
 * 未分类原因一律按整行重读：多算一次好过让展示字段停在旧值。
 */
export function tierOf(reason: ChangeReason): DirectoryRowTier {
    return reason === 'turn' || reason === 'approval' ? 'state' : 'display';
}

/** 状态档结果并入缓存行：只接受易变字段，其余字段保留缓存里的值。 */
function mergeStateRow(previous: DirectoryRow | undefined, partial: DirectoryRow): DirectoryRow {
    if (previous === undefined) {
        return partial;
    }
    const merged: DirectoryRow = {
        ...previous,
        // 状态档可能拿不到工作区归属（子代理不在注册表里）：沿用它，别让行被当成"删除"。
        workspace_id: partial.workspace_id === '' ? previous.workspace_id : partial.workspace_id,
        run_state: partial.run_state,
        updated_at: Math.max(previous.updated_at, partial.updated_at),
    };
    if (partial.pending_approvals === undefined) {
        delete merged.pending_approvals;
    } else {
        merged.pending_approvals = partial.pending_approvals;
    }
    return merged;
}

export class DirectoryStateCache {
    readonly #reader: DirectoryReader;
    readonly #source: DirectoryChangeSource;
    readonly #flushMs: number;
    readonly #reconcileMs: number;
    readonly #workspacePollMs: number;
    readonly #maxDirty: number;
    readonly #historyLength: number;
    readonly #now: () => number;
    readonly #random: () => number;
    readonly #log: (event: string, data?: Record<string, unknown>) => void;

    readonly #rows = new Map<string, DirectoryRow>();
    #workspaces: DirectoryWorkspace[] = [];
    #seq = 0;
    /** 单调提交时钟：每安装一行前进一格，用于全量读的提交栅栏。 */
    #stamp = 0;
    /** 每会话最近一次发布的提交时钟。 */
    readonly #publishStamp = new Map<string, number>();
    readonly #history: DirectoryChange[] = [];
    readonly #listeners = new Set<(change: DirectoryChange) => void>();
    /** 脏会话及其读档位；同一会话在窗口内取最高档（display 覆盖 state）。 */
    readonly #dirty = new Map<string, DirectoryRowTier>();
    /** 变更源带来的事件时间：定向读时用来补 `updated_at`。 */
    readonly #touchedAt = new Map<string, number>();
    #dirtyAll = false;
    #unsubscribeSource: (() => void) | null = null;
    #flushTimer: ReturnType<typeof setTimeout> | null = null;
    #reconcileTimer: ReturnType<typeof setInterval> | null = null;
    #workspaceTimer: ReturnType<typeof setInterval> | null = null;
    #flushing = false;
    #syncingWorkspaces = false;
    #workspaceSyncQueued = false;
    #starting: Promise<void> | null = null;
    #stopped = false;
    #initializing = false;
    /** 连续失败次数与当前退避：失败重试与正常合批分开计时。 */
    #failures = 0;
    #retryDelayMs = 0;
    #lastSuccessAt: number | null = null;

    constructor(reader: DirectoryReader, source: DirectoryChangeSource, options: DirectoryStateOptions = {}) {
        this.#reader = reader;
        this.#source = source;
        this.#flushMs = options.flushMs ?? DEFAULTS.flushMs;
        this.#reconcileMs = options.reconcileMs ?? DEFAULTS.reconcileMs;
        this.#workspacePollMs = options.workspacePollMs ?? DEFAULTS.workspacePollMs;
        this.#maxDirty = options.maxDirty ?? DEFAULTS.maxDirty;
        this.#historyLength = options.historyLength ?? DEFAULTS.historyLength;
        this.#now = options.now ?? Date.now;
        this.#random = options.random ?? Math.random;
        this.#log = options.log ?? (() => {});
    }

    get seq(): number {
        return this.#seq;
    }

    /** 当前快照（不含 seq 之外的协议字段；组装成帧是 stream 层的事）。 */
    snapshot(): { workspaces: readonly DirectoryWorkspace[]; rows: readonly DirectoryRow[]; seq: number } {
        return { workspaces: this.#workspaces, rows: [...this.#rows.values()].sort(byRecent), seq: this.#seq };
    }

    onChange(listener: (change: DirectoryChange) => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    /** 从 `sinceSeq` 之后补发；返回 null 表示"补不了，请要快照"。 */
    catchUp(sinceSeq: number): DirectoryChange[] | null {
        if (sinceSeq === this.#seq) return [];
        if (sinceSeq > this.#seq) return null;
        const oldest = this.#history[0];
        if (oldest === undefined || sinceSeq < oldest.seq - 1) return null;
        return this.#history.filter(change => change.seq > sinceSeq);
    }

    /** 懒启动 + 单飞：多条订阅同时到达只做一次全量。 */
    ensureStarted(): Promise<void> {
        this.#starting ??= this.#start().catch(error => {
            this.#starting = null;
            throw error;
        });
        return this.#starting;
    }

    /** Subscribe before host reads and retain dirtiness until the captured baseline is installed. */
    async #start(): Promise<void> {
        if (this.#stopped) {
            return;
        }
        this.#initializing = true;
        this.#unsubscribeSource = this.#source.onDirty(
            /** Preserve host changes that race the initial asynchronous projection. */
            (sessionId, reason, at) => this.markDirty(sessionId, reason, at)
        );
        try {
            const [workspaces, rows] = await Promise.all([this.#reader.workspaces(), this.#reader.all()]);
            if (this.#stopped) {
                return;
            }
            this.#workspaces = [...workspaces];
            this.#rows.clear();
            for (const row of rows) {
                this.#rows.set(row.session_id, row);
                this.#publishStamp.set(row.session_id, ++this.#stamp);
            }
            this.#lastSuccessAt = this.#now();
            this.#emit({ kind: 'snapshot', seq: ++this.#seq, workspaces: this.#workspaces, rows: [...this.#rows.values()].sort(byRecent) });
            this.#initializing = false;
            if (this.#dirtyAll) {
                await this.reconcile();
            } else {
                await this.flush();
            }
            if (this.#stopped) {
                return;
            }
            this.#reconcileTimer = setInterval(
                /** Periodically repair missed upstream notifications. */
                () => {
                    void this.reconcile();
                },
                this.#reconcileMs
            );
            this.#reconcileTimer.unref?.();
            if (this.#workspacePollMs > 0) {
                this.#workspaceTimer = setInterval(
                    /**
                     * Safety net for hosts that never push workspace changes: compare the
                     * workspace id set only, so a missed event cannot strand new workspaces.
                     */
                    () => {
                        void this.syncWorkspaces();
                    },
                    this.#workspacePollMs
                );
                this.#workspaceTimer.unref?.();
            }
        } catch (error) {
            this.#unsubscribeSource?.();
            this.#unsubscribeSource = null;
            throw error;
        } finally {
            this.#initializing = false;
        }
    }

    stop(): void {
        this.#stopped = true;
        this.#unsubscribeSource?.();
        this.#unsubscribeSource = null;
        if (this.#flushTimer !== null) clearTimeout(this.#flushTimer);
        this.#flushTimer = null;
        if (this.#reconcileTimer !== null) clearInterval(this.#reconcileTimer);
        this.#reconcileTimer = null;
        if (this.#workspaceTimer !== null) clearInterval(this.#workspaceTimer);
        this.#workspaceTimer = null;
        this.#listeners.clear();
    }

    /** 打脏：只入集合，绝不做 I/O。 */
    markDirty(sessionId: string | null, reason: ChangeReason = 'session-event', at?: number): void {
        if (this.#stopped) return;
        if (sessionId === null) this.#dirtyAll = true;
        else {
            const tier = tierOf(reason);
            // 同一会话在窗口内被多类事件打脏时取最高档：展示字段变了就必须整行重读。
            if (tier === 'display' || !this.#dirty.has(sessionId)) this.#dirty.set(sessionId, tier);
            if (at !== undefined && at > (this.#touchedAt.get(sessionId) ?? 0)) this.#touchedAt.set(sessionId, at);
        }
        if (this.#dirty.size > this.#maxDirty) {
            // 脏太多就别一条条读了：一次全量比 N 次定向读便宜，也更不容易漏。
            this.#dirtyAll = true;
            this.#dirty.clear();
        }
        this.#log('directory.dirty', { session: sessionId, reason, tier: sessionId === null ? 'all' : this.#dirty.get(sessionId), size: this.#dirty.size });
        this.#scheduleFlush();
    }

    /** Preserve a wakeup when a dirty timer fires while another host read is still pending. */
    #scheduleFlush(): void {
        if (this.#stopped || this.#initializing || this.#flushTimer !== null) {
            return;
        }
        // 失败退避优先于正常合批：宿主读不动时不要把 100ms 当成重试节奏。
        const delay = this.#retryDelayMs > 0 ? this.#retryDelayMs : this.#flushMs;
        this.#flushTimer = setTimeout(
            /** Flush owns dirty-set capture and re-arms this timer if another batch arrives. */
            () => {
                void this.flush();
            },
            delay
        );
        this.#flushTimer.unref?.();
    }

    /** 目录数据健康度：宿主读取是否还在产出（推送层据此决定还能不能宣称新鲜）。 */
    health(): DirectoryHealth {
        return { lastSuccessAt: this.#lastSuccessAt, consecutiveFailures: this.#failures };
    }

    /** 立即冲刷（测试与"用户下拉刷新"用；生产路径靠定时器）。 */
    async flush(): Promise<void> {
        if (this.#flushTimer !== null) {
            clearTimeout(this.#flushTimer);
            this.#flushTimer = null;
        }
        if (this.#flushing || this.#stopped || this.#initializing) return;
        const tiers = new Map(this.#dirty);
        const ids = [...tiers.keys()];
        const all = this.#dirtyAll;
        if (!all && ids.length === 0) return;
        this.#flushing = true;
        // 先清再读：读失败就重新打脏，避免把旧值当成新值推出去。
        this.#dirty.clear();
        this.#dirtyAll = false;
        const stateIds = ids.filter(id => tiers.get(id) === 'state');
        const displayIds = ids.filter(id => tiers.get(id) === 'display');
        const startedAt = this.#now();
        // 全量读开始时的提交时钟：读期间发布过的行不能被这份可能更旧的结果覆盖。
        const readStartStamp = this.#stamp;
        try {
            // 全量（对账/超上限退化）与定向读走两条路径：状态档只问易变字段，
            // 避免流式输出期间为每批事件重算标题与展示投影。
            let candidate: Map<string, DirectoryRow>;
            let partialFailures = 0;
            /**
             * 这一批是否产出了宿主事实（读到了行，或确认某条已不存在）。
             *
             * 只用来判断"宿主还在供数"：单个会话永久失败不能把整条目录流判成停摆，
             * 否则一条坏会话会让健康门撤销资格、把整台桌面的推送反复打断。
             */
            let progressed = true;
            if (all) {
                const rows = await this.#reader.all();
                if (this.#stopped) {
                    return;
                }
                const fenced = fenceFullRead(this.#rows, this.#publishStamp, readStartStamp, rows);
                candidate = fenced.next;
                for (const id of fenced.superseded) this.#remarkDirty(id, 'state');
                if (fenced.superseded.length > 0) {
                    this.#log('directory.fence', { superseded: fenced.superseded.length });
                }
            } else {
                const result = await this.#readTargeted(stateIds, displayIds);
                if (this.#stopped) {
                    return;
                }
                for (const id of ids) this.#touchedAt.delete(id);
                // 定向读只带回来这几条：必须与"现有全量"合并后再 diff，
                // 否则没被读到的行会被误判成"删除了"。
                candidate = mergeTargeted(this.#rows, result);
                for (const id of result.failed ?? []) this.#remarkDirty(id, tiers.get(id) ?? 'display');
                partialFailures = result.failed?.length ?? 0;
                progressed = result.rows.length > 0 || (result.missing?.length ?? 0) > 0;
                if (partialFailures > 0) {
                    this.#log('directory.targeted_failed', { count: partialFailures, state: stateIds.length, display: displayIds.length });
                }
            }
            if (partialFailures === 0) {
                this.#failures = 0;
                this.#retryDelayMs = 0;
            } else {
                // 失败行仍按独立退避重试，但不影响"宿主还在供数"的判断。
                this.#failures += 1;
                this.#retryDelayMs = retryDelayOf(this.#failures, this.#random);
            }
            if (progressed) {
                this.#lastSuccessAt = this.#now();
            }
            const { upsert, remove } = diffRows(this.#rows, [...candidate.values()]);
            const changedIds = new Set([...upsert.map(row => row.session_id), ...remove]);
            const previous = [...changedIds].flatMap(id => {
                const before = this.#rows.get(id);
                return before === undefined ? [] : [before];
            });
            for (const row of upsert) {
                this.#rows.set(row.session_id, row);
                this.#publishStamp.set(row.session_id, ++this.#stamp);
            }
            for (const id of remove) {
                this.#rows.delete(id);
                this.#publishStamp.delete(id);
            }
            this.#log('directory.flush', {
                dirty: all ? 'all' : ids.length,
                state: stateIds.length,
                display: displayIds.length,
                upsert: upsert.length,
                remove: remove.length,
                failed: partialFailures,
                retry_ms: this.#retryDelayMs,
                ms: this.#now() - startedAt,
            });
            if (upsert.length === 0 && remove.length === 0) return;
            this.#emit({ kind: 'delta', seq: ++this.#seq, upsert, remove, previous });
        } catch (error) {
            // 整批读失败：把这批按原档位重新打脏，退避之后再试。旧行继续对外服务，绝不发半截增量。
            if (all) this.#dirtyAll = true;
            else for (const id of ids) this.#remarkDirty(id, tiers.get(id) ?? 'display');
            this.#failures += 1;
            this.#retryDelayMs = retryDelayOf(this.#failures, this.#random);
            this.#log('directory.flush_failed', { error: String(error), failures: this.#failures, retry_ms: this.#retryDelayMs });
        } finally {
            this.#flushing = false;
            if (this.#dirtyAll || this.#dirty.size > 0) {
                this.#scheduleFlush();
            }
        }
    }

    /**
     * 把一条会话按档位重新打脏（不碰事件时间）。
     *
     * 与 `markDirty` 的区别：这里不安排新的定时器，由 flush 的收尾统一调度，
     * 因此不会在"读失败重试"和"部分失败重试"之间制造第二个计时器。
     */
    #remarkDirty(sessionId: string, tier: DirectoryRowTier): void {
        if (tier === 'display' || !this.#dirty.has(sessionId)) {
            this.#dirty.set(sessionId, tier);
        }
    }

    /**
     * 按档位读脏行，并把状态档结果并入缓存行。
     *
     * 两个档位各发一次定向读；只有状态档需要合并（它允许只带易变字段），
     * 展示档返回的就是完整行。空档位不产生宿主调用。
     *
     * 逐会话结果被原样汇总：`missing` 才是删除依据，`failed`（以及请求了却没有任何
     * 回答的 id）交给调用方保留旧行并重试。
     */
    async #readTargeted(stateIds: readonly string[], displayIds: readonly string[]): Promise<DirectoryRowsResult> {
        const [display, state] = await Promise.all([
            displayIds.length === 0 ? EMPTY_ROWS_RESULT : this.#reader.some(displayIds, this.#touchedAt, 'display'),
            stateIds.length === 0 ? EMPTY_ROWS_RESULT : this.#reader.some(stateIds, this.#touchedAt, 'state'),
        ]);
        const displayRows = display.rows.map(row => touch(row, this.#touchedAt.get(row.session_id), this.#rows.get(row.session_id)?.updated_at));
        const stateRows = state.rows.map(row =>
            mergeStateRow(this.#rows.get(row.session_id), touch(row, this.#touchedAt.get(row.session_id), this.#rows.get(row.session_id)?.updated_at))
        );
        const missing = new Set([...(display.missing ?? []), ...(state.missing ?? [])]);
        const failed = new Set([...(display.failed ?? []), ...(state.failed ?? [])]);
        // 请求了却既没读到、也没说明不存在/失败的 id：按失败处理，绝不当成删除。
        for (const [requested, result] of [
            [displayIds, display],
            [stateIds, state],
        ] as const) {
            const reported = new Set([...result.rows.map(row => row.session_id), ...(result.missing ?? []), ...(result.failed ?? [])]);
            for (const id of requested) if (!reported.has(id)) failed.add(id);
        }
        for (const id of missing) failed.delete(id);
        return {
            rows: [...displayRows, ...stateRows],
            ...(missing.size === 0 ? {} : { missing: [...missing] }),
            ...(failed.size === 0 ? {} : { failed: [...failed] }),
        };
    }

    /**
     * 工作区集合变化时立即重建一版快照（宿主事件驱动的正常路径）。
     *
     * 只读工作区列表并比较 id 序列；真的变了才做一次全量行读——新工作区里原本
     * "无归属"的会话必须被重新归属，否则手机只会看到一个空分组。宿主的列表缓存
     * 先失效，避免其 TTL 把这批行拖后几秒。
     *
     * @returns 失败不抛给调用方（宿主事件回调不能炸），只记一条日志。
     */
    async syncWorkspaces(): Promise<void> {
        if (this.#stopped) return;
        // 进行中再来的事件只置一个标记：跑完当前这一轮后立刻补一轮，避免"恰好在读的
        // 那一刻新建的工作区"被丢掉（兜底轮询要 30s 才发现）。
        if (this.#syncingWorkspaces) {
            this.#workspaceSyncQueued = true;
            return;
        }
        this.#syncingWorkspaces = true;
        try {
            do {
                this.#workspaceSyncQueued = false;
                await this.#syncWorkspacesOnce();
            } while (this.#workspaceSyncQueued && !this.#stopped);
        } finally {
            this.#syncingWorkspaces = false;
        }
    }

    /**
     * 单轮工作区比较：真的变了才失效宿主缓存并重建快照。
     * @returns 无返回值；失败只记日志，不抛给宿主事件回调。
     */
    async #syncWorkspacesOnce(): Promise<void> {
        try {
            const workspaces = await this.#reader.workspaces();
            if (this.#stopped) return;
            if (JSON.stringify(workspaces) === JSON.stringify(this.#workspaces)) return;
            this.#reader.invalidate?.();
            this.#log('directory.workspaces_changed', { count: workspaces.length });
            await this.reconcile();
        } catch (error) {
            this.#log('directory.workspaces_failed', { error: String(error) });
        }
    }

    /** 全量对账：把事件源可能漏掉的变更补回来。 */
    async reconcile(): Promise<void> {
        if (this.#stopped) return;
        this.#dirtyAll = true;
        await this.flush();
        // 工作区列表也可能变（新建/改名/删除），一起对。
        try {
            const workspaces = await this.#reader.workspaces();
            if (this.#stopped) {
                return;
            }
            if (JSON.stringify(workspaces) === JSON.stringify(this.#workspaces)) return;
            this.#workspaces = [...workspaces];
            this.#setWorkspaces();
        } catch {
            /* 对账失败保持旧值 */
        }
    }

    #setWorkspaces(): void {
        // 工作区变化用一条 delta 表达不了（客户端靠 snapshot 换工作区表），
        // 所以直接补一条 snapshot：这本来也很少发生。
        this.#emit({
            kind: 'snapshot',
            seq: ++this.#seq,
            workspaces: this.#workspaces,
            rows: [...this.#rows.values()].sort(byRecent),
        });
    }

    #emit(change: DirectoryChange): void {
        this.#history.push(change);
        if (this.#history.length > this.#historyLength) this.#history.shift();
        for (const listener of this.#listeners) {
            try {
                listener(change);
            } catch (error) {
                this.#log('directory.listener_failed', { error: String(error) });
            }
        }
    }
}

/** 空档位短路结果：不产生宿主调用，也不需要分配新对象。 */
const EMPTY_ROWS_RESULT: DirectoryRowsResult = { rows: [] };

/**
 * 定向读结果合并进现有快照。
 *
 * 只有宿主**确认不存在**（`missing`）的 id 才删除；读失败（`failed`）与"请求了
 * 却没有任何回答"的 id 保留旧行等待重试——半截成功数组不能当成"会话消失"。
 */
function mergeTargeted(previous: ReadonlyMap<string, DirectoryRow>, result: DirectoryRowsResult): Map<string, DirectoryRow> {
    const merged = new Map(previous);
    for (const row of result.rows) merged.set(row.session_id, row);
    for (const id of result.missing ?? []) merged.delete(id);
    return merged;
}

/**
 * 定向读可能拿不到准确的 updated_at：用事件时间兜底。
 *
 * 同时以**旧行**为下限：宿主两次读之间的时间可能前后不一致（事件时间早于上一次
 * 读到的时间），列表的"最近活动"顺序不能因此倒流。
 */
function touch(row: DirectoryRow, at: number | undefined, floor: number | undefined): DirectoryRow {
    const merged = Math.max(row.updated_at, at ?? 0, floor ?? 0);
    return merged === row.updated_at ? row : { ...row, updated_at: merged };
}

function byRecent(a: DirectoryRow, b: DirectoryRow): number {
    if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
    return a.session_id < b.session_id ? -1 : 1;
}
