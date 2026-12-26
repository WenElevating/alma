/**
 * Pairing page state machine, framework-free.
 *
 * The store owns every decision the page makes (when to open a pairing window,
 * when to poll for a scan, when a window counts as expired, what a failed call
 * means) and publishes immutable snapshots. Views subscribe and render; they
 * never call the Remote, never read timers, and never derive policy. Tests
 * drive this module with a fake clock and a fake {@link OwnerRemote}.
 *
 * Boundaries: this module imports the contract and nothing else — no React, no
 * transport, no Node built-ins — so it runs unchanged in the browser bundle and
 * in `node --test`.
 *
 * @module dsh-remote/client/store
 */

import {
    failureCodeOf,
    isPairingDescriptor,
    isPendingPairing,
    isPairedDevice,
    isPermissionPresetId,
    type LogEntry,
    type OwnerLogsInput,
    type OwnerRemote,
    type PairingDescriptor,
    type PairingFailureCode,
    type PairedDevice,
    type Diagnostics,
    type PendingPairing,
    type PermissionPresetId,
    type StageUpdateInput,
    type TunnelInput,
    type TunnelState,
    type UpdateSourceState,
    type WorkspaceScope,
} from '../ui/contract.ts';

/** 面板日志区最多留多少条：状态里绝不堆全量。 */
export const LOG_PANEL_LIMIT = 200;

/** Page phase. `expired` is a terminal view of the current window until reopened. */
export type PairingPhase = 'idle' | 'pending' | 'connected' | 'expired';

/** Which user action is in flight; views use it to disable controls. */
export type PairingBusy = 'open' | 'approve' | 'reject' | 'revoke' | 'grants' | null;

/** Everything a view needs, in one immutable value. */
export interface PairingSnapshot {
    /** Pairing gate: when off, no window is opened and no polling happens. */
    service: boolean;
    phase: PairingPhase;
    /** Current window; absent when the gate is off or opening failed. */
    descriptor: PairingDescriptor | null;
    /** Request waiting for this computer's decision; drives the pending card. */
    pending: PendingPairing | null;
    /** Paired devices, newest first. */
    devices: PairedDevice[];
    /**
     * 设备区的回执事实（文案由视图按语言拼，store 不产出人话）。
     *
     * 撤销是破坏性动作，行消失本身是反馈，但那需要用户盯着列表；给一句明确的回执，
     * 免得"消失了"和"点空了"分不清。下一次设备操作或失败时清空。
     */
    deviceNotice: DeviceNotice | null;
    /** Preset the next approval (or an existing device's grant change) uses. */
    preset: PermissionPresetId;
    /**
     * 工作区范围：`all`（默认，含以后新建的工作区）或 `selected`（冻结当前快照）。
     * 批准配对与改授权都用它，语义与宿主 `workspace_scope` 一致。
     */
    workspaceScope: WorkspaceScope;
    busy: PairingBusy;
    /** Last failure, cleared by the next successful action. */
    error: PairingFailureCode | null;
    /**
     * What produced {@link error}: the owner call and its code. Shown next to the
     * message so a support report names the failing step instead of "操作失败".
     */
    errorDetail: { operation: string; code: PairingFailureCode } | null;
    /** Host self-description for the footer; null until it loads. */
    diag: Diagnostics | null;
    /** 诊断日志区的最近记录（最多 {@link LOG_PANEL_LIMIT} 条）。 */
    logs: LogEntry[];
    /** 日志拉取中；用于禁用刷新按钮。 */
    logsBusy: boolean;
    /** 日志拉取失败的错误码；只影响日志区，成功后清空。 */
    logsError: PairingFailureCode | null;
    /** 更新分发现状（暂存版本与目录）；null 表示还没读到。 */
    update: UpdateSourceState | null;
    /** 更新卡片是否在忙（读现状或暂存）。 */
    updateBusy: boolean;
    /** 更新卡片自己的失败码；不污染配对页顶部的错误。 */
    updateError: PairingFailureCode | null;
    /** 暂存成功的提示（版本与摘要前缀）；下次操作或失败时清空。 */
    updateNotice: string | null;
    /** 公网中继（高级设置）现状；首次读取前为 null。 */
    tunnel: TunnelState | null;
    /** 中继配置是否有请求在飞。 */
    tunnelBusy: boolean;
    /** 最近一次保存的结果：成功提示或字段级错误。 */
    tunnelNotice: TunnelNotice | null;
    /** 读中继现状的失败码；只影响这一块，成功后清空。 */
    tunnelError: PairingFailureCode | null;
    /** 中继探测是否在飞（一次探测要出公网，按钮要能禁用）。 */
    tunnelProbeBusy: boolean;
    /**
     * 调试模式：控制「更新分发」「诊断日志」和页脚诊断行是否挂载。
     * 默认关闭，持久化在 localStorage；`?dshr_debug=1` 可强制开启本次会话。
     */
    debug: boolean;
}

/** 中继设置保存结果的展示数据（文案由视图决定，store 只给事实）。 */
export interface TunnelNotice {
    kind: 'saved' | 'error';
    text: string;
}

/** 设备区的回执：`{ kind: 'revoked', name }` → 由视图翻成「已撤销 X」。 */
export interface DeviceNotice {
    kind: 'revoked';
    name: string;
}

/** Collaborators the store cannot own. */
export interface PairingStoreDeps {
    /** Owner RPC face (real transport in the app, fake in tests). */
    readonly remote: OwnerRemote;
    /** Monotonic-ish wall clock in milliseconds; injected for deterministic expiry. */
    readonly clock?: () => number;
    /** Scan-detection cadence in milliseconds. */
    readonly pollMs?: number;
    /** Optional error sink for codes the page cannot explain; defaults to console.warn. */
    readonly onError?: (code: PairingFailureCode, error: unknown) => void;
    /**
     * Device-reachable entry address to advertise in the pairing window
     * (`http://192.168.1.12:51345`). Omitted, or returning `undefined` when the
     * desktop UI is only reachable over loopback, leaves the QR without an
     * endpoint and the phone falls back to manual address entry.
     */
    readonly endpoint?: () => string | undefined;
}

const DEFAULT_POLL_MS = 2000;

/** 调试模式的本地开关；关掉时维护者区块完全不挂载。 */
const DEBUG_STORAGE_KEY = 'dshr.debug';

/**
 * `?dshr_debug=1` 强制开启本次会话（远程排障时让用户直接贴链接），不落盘。
 * @returns 查询参数给出的取值；没有该参数时为 null。
 */
function debugOverride(): boolean | null {
    if (typeof location === 'undefined') return null;
    const value = new URLSearchParams(location.search).get('dshr_debug');
    if (value === null) return null;
    return value === '1' || value === 'true';
}

/** 初始调试模式：查询参数优先，其次本地存储，最后默认关闭。 */
function readDebug(): boolean {
    const override = debugOverride();
    if (override !== null) return override;
    try {
        return localStorage.getItem(DEBUG_STORAGE_KEY) === '1';
    } catch {
        return false;
    }
}

/** 持久化调试模式；存储不可用（隐私模式）时静默降级。 */
function writeDebug(value: boolean): void {
    try {
        localStorage.setItem(DEBUG_STORAGE_KEY, value ? '1' : '0');
    } catch {
        /* 忽略 */
    }
}

/**
 * One page instance. Create per mounted section and {@link PairingStore.dispose}
 * it on unmount: every timer and subscription is released there.
 */
export class PairingStore {
    private snapshot: PairingSnapshot = {
        service: true,
        phase: 'idle',
        descriptor: null,
        pending: null,
        devices: [],
        deviceNotice: null,
        preset: 'full',
        workspaceScope: 'all',
        busy: null,
        error: null,
        errorDetail: null,
        diag: null,
        logs: [],
        logsBusy: false,
        logsError: null,
        update: null,
        updateBusy: false,
        updateError: null,
        updateNotice: null,
        tunnel: null,
        tunnelBusy: false,
        tunnelNotice: null,
        tunnelError: null,
        tunnelProbeBusy: false,
        debug: readDebug(),
    };
    private readonly listeners = new Set<() => void>();
    private readonly clock: () => number;
    private readonly pollMs: number;
    private readonly onError: (code: PairingFailureCode, error: unknown) => void;
    private readonly deps: PairingStoreDeps;
    private pollTimer: ReturnType<typeof setInterval> | null = null;
    private expiryTimer: ReturnType<typeof setTimeout> | null = null;
    /** 批准之后的一次性设备刷新（等手机 claim 落库）。 */
    private readonly deviceRefreshTimers = new Set<ReturnType<typeof setTimeout>>();
    private disposed = false;

    constructor(deps: PairingStoreDeps) {
        this.deps = deps;
        this.clock = deps.clock ?? Date.now;
        this.pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
        this.onError = deps.onError ?? ((code, error) => console.warn('dsh-remote pairing:', code, error));
    }

    /** Current immutable snapshot; referentially stable until the next change. */
    getSnapshot(): PairingSnapshot {
        return this.snapshot;
    }

    /**
     * Subscribe to snapshot changes.
     * @param listener - called after every published snapshot.
     * @returns unsubscribe function.
     */
    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    /**
     * First load: fetch devices and open a window when the gate is on.
     * Safe to call again (for example when the section remounts).
     */
    async start(): Promise<void> {
        if (this.disposed) return;
        await this.loadDevices();
        await this.loadDiagnostics();
        if (this.snapshot.debug) await this.loadUpdate();
        if (this.snapshot.service) await this.ensureWindow();
        this.schedulePoll();
    }

    /** Re-read devices and the pending queue without opening a new window. */
    async refresh(): Promise<void> {
        if (this.disposed) return;
        await this.loadDevices();
        await this.pollPending();
    }

    /**
     * 拉一次公网中继配置。
     *
     * 与日志/更新分发一样：失败只影响这一块，不污染页面顶部的配对错误。
     * @returns 无。
     */
    async loadTunnel(): Promise<void> {
        if (this.disposed || this.snapshot.tunnelBusy) return;
        this.publish({ tunnelBusy: true });
        try {
            const response = await this.deps.remote.ownerTunnel();
            this.publish({ tunnel: response.tunnel, tunnelBusy: false, tunnelError: null });
        } catch (error) {
            const code = failureCodeOf(error);
            this.onError(code, error);
            this.publish({ tunnelBusy: false, tunnelError: code, tunnelNotice: { kind: 'error', text: `读取中继设置失败：${code}` } });
        }
    }

    /**
     * 保存中继配置。
     *
     * 校验在宿主侧完成，因此失败时把宿主给的原因原样显示（它能指出是哪个字段）。
     * @param input - 表单值；`token` 省略表示保持不变。
     * @returns 是否保存成功。
     */
    async saveTunnel(input: TunnelInput): Promise<boolean> {
        if (this.disposed || this.snapshot.tunnelBusy) return false;
        this.publish({ tunnelBusy: true, tunnelNotice: null });
        try {
            const result = await this.deps.remote.ownerSetTunnel(input);
            if (!result.ok) {
                this.publish({ tunnel: result.tunnel, tunnelBusy: false, tunnelNotice: { kind: 'error', text: result.error ?? '保存失败' } });
                return false;
            }
            this.publish({
                tunnel: result.tunnel,
                tunnelBusy: false,
                // 每次保存都提醒重启 frpc：它只在启动时读配置，这是本功能最容易踩的坑
                // （改端口/代理/token 后不重启，症状永远是「测试不可用」）。
                tunnelNotice: {
                    kind: 'saved',
                    text: result.tunnel.enabled
                        ? `已保存，公网地址：${result.tunnel.relay}；重启 frpc 后才会生效`
                        : '已保存（中继已关闭）；重启 frpc 后才会生效',
                },
            });
            // 保存改了配置，旧的探测结论已经作废：立刻按新配置探一次，
            // 用户不必再点一次「测试」才知道这条路通不通。
            if (result.tunnel.enabled) void this.probeTunnel(true);
            return true;
        } catch (error) {
            const code = failureCodeOf(error);
            this.onError(code, error);
            this.publish({ tunnelBusy: false, tunnelNotice: { kind: 'error', text: `保存失败：${code}` } });
            return false;
        }
    }

    /**
     * 探测一次公网中继。
     *
     * 和保存分开是有意的：保存改的是配置，探测回答的是「现在通不通」。后者要真的
     * 出趟公网，所以由用户点「测试」或保存成功后触发，不在轮询里跑。
     * @param force - 忽略宿主端 60s 缓存，强制重探。
     */
    async probeTunnel(force = false): Promise<void> {
        if (this.disposed || this.snapshot.tunnelProbeBusy) return;
        this.publish({ tunnelProbeBusy: true });
        try {
            const { probe } = await this.deps.remote.ownerProbeTunnel({ force });
            const tunnel = this.snapshot.tunnel;
            this.publish({
                tunnelProbeBusy: false,
                ...(tunnel === null ? {} : { tunnel: { ...tunnel, probe } }),
            });
        } catch (error) {
            const code = failureCodeOf(error);
            this.onError(code, error);
            this.publish({ tunnelProbeBusy: false, tunnelNotice: { kind: 'error', text: `探测失败：${code}` } });
        }
    }

    /**
     * 拉一次宿主最近日志（环形缓冲的窗口）。
     *
     * 只覆盖日志区：失败记在 `logsError` 上，不污染页面顶部的配对错误。
     * @param input - 过滤条件（级别/ trace / 条数）；省略时取 info 以上最近 200 条。
     */
    async loadLogs(input?: OwnerLogsInput): Promise<void> {
        if (this.disposed || this.snapshot.logsBusy) return;
        this.publish({ logsBusy: true, logsError: null });
        try {
            const response = await this.deps.remote.ownerLogs({ level: 'info', max: LOG_PANEL_LIMIT, ...input });
            const items = response.items;
            // 宿主给的是窗口；这里再兜一次上限，状态里不留全量。
            const kept = items.length > LOG_PANEL_LIMIT ? items.slice(items.length - LOG_PANEL_LIMIT) : items;
            this.publish({ logs: kept, logsBusy: false, logsError: null });
        } catch (error) {
            const code = failureCodeOf(error);
            this.publish({ logsBusy: false, logsError: code });
            this.report(code, error);
        }
    }

    /** Open (or reuse) the pairing window. */
    async open(): Promise<void> {
        if (this.disposed || !this.snapshot.service) return;
        await this.ensureWindow(true);
    }

    /**
     * 读一次更新分发现状（暂存版本与目录）。
     *
     * 只影响更新卡片：失败记在 `updateError`，不动配对页顶部的错误。
     */
    async loadUpdate(): Promise<void> {
        if (this.disposed || this.snapshot.updateBusy) return;
        this.publish({ updateBusy: true, updateError: null });
        try {
            const state = await this.deps.remote.updateSource();
            this.publish({ update: state, updateBusy: false, updateError: null });
        } catch (error) {
            const code = failureCodeOf(error);
            this.publish({ updateBusy: false, updateError: code });
            this.report(code, error);
        }
    }

    /**
     * 把一个已构建的 APK 暂存进分发目录，成功后刷新现状并给出提示。
     * @param input - APK 路径与版本事实（宿主不解析 APK 元信息）。
     */
    async stageUpdate(input: StageUpdateInput): Promise<void> {
        if (this.disposed || this.snapshot.updateBusy) return;
        this.publish({ updateBusy: true, updateError: null, updateNotice: null });
        try {
            const result = await this.deps.remote.stageUpdate(input);
            const state = await this.deps.remote.updateSource();
            const megabytes = (result.size / (1024 * 1024)).toFixed(1);
            this.publish({
                update: state,
                updateBusy: false,
                updateError: null,
                updateNotice: `已暂存 ${result.version_code}（${megabytes} MB · ${result.sha256.slice(0, 8)}）`,
            });
        } catch (error) {
            const code = failureCodeOf(error);
            this.publish({ updateBusy: false, updateError: code, updateNotice: null });
            this.report(code, error);
        }
    }

    /** Approve the pending request with the selected preset, then show the success state. */
    async approve(): Promise<void> {
        const pending = this.snapshot.pending;
        if (this.disposed || pending === null || this.snapshot.busy !== null) return;
        await this.run('approve', async () => {
            // 宿主拒绝「工作区为空」的授权（`validateGrants`），直接调用只会得到
            // 一个笼统的 INVALID_REQUEST。先自查一次，把原因说清楚。
            const workspaces = await this.deps.remote.ownerWorkspaces();
            if (workspaces.items.length === 0) throw Object.assign(new Error('no workspace'), { code: 'NO_WORKSPACE' });
            const response = await this.deps.remote.approvePairing({
                request_id: pending.request_id,
                preset: this.snapshot.preset,
                workspace_scope: this.snapshot.workspaceScope,
            });
            if (response.approved !== true) throw new Error('approve rejected');
            this.publish({ phase: 'connected', pending: null });
            // 手机在批准后才会去 claim 并落库：过一会儿再刷两次设备列表，
            // 否则「已配对设备」会一直等到下一次手动操作才更新。
            this.scheduleDeviceRefresh(2_000);
            this.scheduleDeviceRefresh(6_000);
            await this.loadDevices(true);
        });
    }

    /** Refuse the pending request; the window stays open for other devices. */
    async reject(): Promise<void> {
        const pending = this.snapshot.pending;
        if (this.disposed || pending === null || this.snapshot.busy !== null) return;
        await this.run('reject', async () => {
            const response = await this.deps.remote.rejectPairing({ request_id: pending.request_id });
            if (response.rejected !== true) throw new Error('reject rejected');
            this.publish({ phase: 'idle', pending: null });
        });
    }

    /** Leave the success state and return to the pairing view. */
    async dismissConnected(): Promise<void> {
        if (this.disposed) return;
        this.publish({ phase: 'idle', pending: null });
        if (this.snapshot.service) await this.ensureWindow();
    }

    /** Leave the success state and prepare the next pairing window. */
    async pairAgain(): Promise<void> {
        if (this.disposed) return;
        this.publish({ phase: 'idle', pending: null });
        await this.ensureWindow(true);
    }

    /**
     * Select the preset used for the next approval or grant change.
     * @param id - preset id from the segmented control.
     */
    setPreset(id: PermissionPresetId): void {
        if (!isPermissionPresetId(id) || id === this.snapshot.preset) return;
        this.publish({ preset: id });
    }

    /** Change one device's grant to the currently selected preset. */
    /**
     * Change one device's grant.
     * @param deviceId - target device.
     * @param preset - grant to apply; defaults to the page's current selection.
     * @param workspaceScope - 工作区范围；缺省用页面当前选择（默认 `all`）。
     */
    async updateGrants(
        deviceId: string,
        preset: PermissionPresetId = this.snapshot.preset,
        workspaceScope: WorkspaceScope = this.snapshot.workspaceScope
    ): Promise<void> {
        if (this.disposed || this.snapshot.busy !== null) return;
        // 独立忙态：以前借用 'revoke'，改权限时按钮会显示"撤销中…"。
        await this.run('grants', async () => {
            const response = await this.deps.remote.updateDeviceGrants({ device_id: deviceId, preset, workspace_scope: workspaceScope });
            if (response.updated !== true) throw new Error('update rejected');
            this.publish({ deviceNotice: null });
            await this.loadDevices();
        });
    }

    /**
     * 选择下一台设备/本次批准使用的工作区范围。
     * @param scope - `all`（含以后新建）或 `selected`（冻结当前快照）。
     */
    setWorkspaceScope(scope: WorkspaceScope): void {
        if (this.disposed || scope === this.snapshot.workspaceScope) return;
        this.publish({ workspaceScope: scope });
    }

    /**
     * Revoke one device.
     * @param deviceId - target device.
     * @param name - 显示名，仅用于成功回执（撤销后列表里就没有它了，取不到名字）。
     */
    async revoke(deviceId: string, name?: string): Promise<void> {
        if (this.disposed || this.snapshot.busy !== null) return;
        await this.run('revoke', async () => {
            const response = await this.deps.remote.revokeDevice({ device_id: deviceId });
            if (response.revoked !== true) throw new Error('revoke rejected');
            this.publish({ deviceNotice: { kind: 'revoked', name: name ?? '' } });
            await this.loadDevices();
        });
    }

    /**
     * Turn the pairing gate on or off. Off stops polling and hides the window but
     * keeps already-paired devices connected — the Host keeps serving them.
     * @param enabled - next gate value.
     */
    async setService(enabled: boolean): Promise<void> {
        if (this.disposed || enabled === this.snapshot.service) return;
        this.publish({ service: enabled, pending: null, phase: enabled ? 'idle' : 'idle', descriptor: enabled ? this.snapshot.descriptor : null });
        if (enabled) {
            await this.ensureWindow();
            this.schedulePoll();
        } else {
            this.stopPoll();
            this.clearExpiry();
        }
    }

    /**
     * 开关调试模式：只影响维护者区块是否挂载，不是权限边界。
     * 打开时顺手拉一次更新现状与日志，避免打开后还要再点刷新。
     * @param enabled - 目标状态。
     */
    setDebug(enabled: boolean): void {
        if (this.disposed || enabled === this.snapshot.debug) return;
        if (debugOverride() === null) writeDebug(enabled);
        this.publish({ debug: enabled });
        if (!enabled) return;
        void this.loadUpdate();
        void this.loadLogs();
    }

    /** Release timers and listeners; the instance is unusable afterwards. */
    dispose(): void {
        this.disposed = true;
        this.stopPoll();
        this.clearExpiry();
        for (const timer of this.deviceRefreshTimers) clearTimeout(timer);
        this.deviceRefreshTimers.clear();
        this.listeners.clear();
    }

    /** Refresh the device list once after `delayMs` (skipped when disposed). */
    private scheduleDeviceRefresh(delayMs: number): void {
        const timer = setTimeout(() => {
            this.deviceRefreshTimers.delete(timer);
            if (!this.disposed) void this.loadDevices(true);
        }, delayMs);
        this.deviceRefreshTimers.add(timer);
    }

    /**
     * Entry address to advertise: the plugin's LAN entry first (that is the one a
     * phone can actually reach), then the Host's own LAN addresses, then whatever
     * the page origin reports.
     */
    private preferredEndpoint(): string | undefined {
        const lan = this.snapshot.diag?.lan?.addresses?.[0];
        if (typeof lan === 'string' && lan !== '') return lan;
        const advertised = this.snapshot.diag?.addresses?.[0];
        if (typeof advertised === 'string' && advertised !== '') return advertised;
        return this.deps.endpoint?.();
    }

    private async ensureWindow(force = false): Promise<void> {
        const current = this.snapshot.descriptor;
        if (!force && current !== null && current.expires_at > this.clock()) return;
        await this.run('open', async () => {
            const endpoint = this.preferredEndpoint();
            // Only advertise an endpoint that exists; an empty string would fail the
            // Host's endpoint validation instead of degrading to manual entry.
            const descriptor = await this.deps.remote.openPairing(endpoint === undefined || endpoint === '' ? undefined : { endpoint });
            if (!isPairingDescriptor(descriptor)) throw new Error('descriptor shape');
            this.publish({ descriptor, phase: 'idle', pending: null });
            this.scheduleExpiry();
        });
    }

    /**
     * Load the Host self-description; a failure is non-fatal (footer stays empty).
     * While the LAN entry is still starting, keep polling it in the background and
     * re-open the pairing window once its address is known — otherwise the QR keeps
     * pointing at a loopback address the phone cannot use.
     */
    private async loadDiagnostics(): Promise<void> {
        try {
            const diag = await this.deps.remote.diagnostics();
            this.publish({ diag });
            if (diag.lan?.state === 'starting') void this.settleLan();
        } catch {
            /* footer and address fall back to the page origin */
        }
    }

    /** Poll the LAN entry until it settles, then re-issue the window with its address. */
    private async settleLan(attempts = 15): Promise<void> {
        for (let attempt = 0; attempt < attempts; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 300));
            if (this.disposed) return;
            let diag;
            try {
                diag = await this.deps.remote.diagnostics();
            } catch {
                return;
            }
            this.publish({ diag });
            const state = diag.lan?.state;
            if (state === undefined || state === 'starting') continue;
            // 新地址就位：重开一次窗口，让二维码/手填组合串带上它能用的地址。
            if (state === 'listening' && this.snapshot.busy === null && this.snapshot.service) {
                try {
                    await this.ensureWindow(true);
                } catch {
                    /* 页面会显示错误码 */
                }
            }
            return;
        }
    }

    /**
     * Read the device list. Internal calls may nest inside another action's busy window.
     * @param quiet - 批准成功后的刷新用：设备列表失败只影响这一块，不该把成功的批准
     *   变成页面上的红色错误（用户看到的就是「批准之后仍报操作失败」）。
     */
    private async loadDevices(quiet = false): Promise<void> {
        try {
            const response = await this.deps.remote.devices();
            // 已撤销的设备不该出现在「已配对」里：宿主新版已过滤，这里对老宿主兜底。
            // 之前两处都不过滤，撤销成功后那一行照旧在，看起来就是按钮没反应。
            this.publish({
                devices: response.items.filter(item => isPairedDevice(item) && item.revoked_at === null),
                error: null,
                errorDetail: null,
            });
        } catch (error) {
            if (quiet) {
                this.report(failureCodeOf(error), error);
                return;
            }
            this.publish({ error: failureCodeOf(error), errorDetail: { operation: 'devices', code: failureCodeOf(error) } });
            this.report(failureCodeOf(error), error);
        }
    }

    private async pollPending(): Promise<void> {
        if (!this.snapshot.service) return;
        if (this.snapshot.phase !== 'idle' && this.snapshot.phase !== 'pending') return;
        try {
            const response = await this.deps.remote.pendingPairings();
            const [first] = response.items.filter(isPendingPairing);
            // 轮询成功即说明链路恢复：把之前的红色错误清掉，否则一次瞬时失败会一直留在页面上。
            if (first === undefined) {
                const wasPending = this.snapshot.phase === 'pending';
                if (wasPending) this.publish({ phase: 'idle', pending: null, error: null, errorDetail: null });
                else this.publish({ error: null, errorDetail: null });
                // 待批准请求消失通常意味着手机刚领到凭据：顺手刷新一次设备列表，
                // 否则「已配对设备」会一直停在旧快照上。
                if (wasPending) await this.loadDevices(true);
                return;
            }
            if (this.isExpired()) {
                this.expire();
                return;
            }
            this.publish({ phase: 'pending', pending: first, error: null, errorDetail: null });
        } catch (error) {
            this.publish({ error: failureCodeOf(error), errorDetail: { operation: 'pendingPairings', code: failureCodeOf(error) } });
            this.report(failureCodeOf(error), error);
        }
    }

    private schedulePoll(): void {
        this.stopPoll();
        if (this.disposed || !this.snapshot.service) return;
        this.pollTimer = setInterval(() => {
            void this.pollPending();
        }, this.pollMs);
    }

    private stopPoll(): void {
        if (this.pollTimer !== null) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }

    private scheduleExpiry(): void {
        this.clearExpiry();
        const descriptor = this.snapshot.descriptor;
        if (descriptor === null) return;
        const remaining = descriptor.expires_at - this.clock();
        if (remaining <= 0) {
            this.expire();
            return;
        }
        this.expiryTimer = setTimeout(() => this.expire(), remaining);
    }

    private clearExpiry(): void {
        if (this.expiryTimer !== null) {
            clearTimeout(this.expiryTimer);
            this.expiryTimer = null;
        }
    }

    private isExpired(): boolean {
        const descriptor = this.snapshot.descriptor;
        return descriptor !== null && descriptor.expires_at <= this.clock();
    }

    private expire(): void {
        if (this.snapshot.phase === 'expired') return;
        this.publish({ phase: 'expired', pending: null });
    }

    /** Run one user action with busy/error bookkeeping; failures never throw to the view. */
    private async run(busy: PairingBusy, task: () => Promise<void>): Promise<void> {
        if (this.snapshot.busy !== null) return;
        this.publish({ busy, error: null, errorDetail: null });
        try {
            await task();
            this.publish({ busy: null });
        } catch (error) {
            this.publish({
                busy: null,
                deviceNotice: null,
                error: failureCodeOf(error),
                errorDetail: { operation: busy ?? 'action', code: failureCodeOf(error) },
            });
            this.report(failureCodeOf(error), error);
        }
    }

    private report(code: PairingFailureCode, error: unknown): void {
        if (code === 'UNKNOWN' || code === 'INTERNAL_ERROR') this.onError(code, error);
    }

    private publish(patch: Partial<PairingSnapshot>): void {
        if (this.disposed) return;
        const next = { ...this.snapshot, ...patch };
        if (shallowEqual(next, this.snapshot)) return;
        this.snapshot = next;
        for (const listener of this.listeners) listener();
    }
}

/** Compare two snapshots by owned fields; arrays compare by reference-then-length. */
/** 判定两个快照是否等价；每个自有字段都必须出现在这里，漏一个就会吞掉那次 publish。 */
function shallowEqual(a: PairingSnapshot, b: PairingSnapshot): boolean {
    return (
        a.service === b.service &&
        a.phase === b.phase &&
        a.descriptor === b.descriptor &&
        a.pending === b.pending &&
        a.devices === b.devices &&
        a.deviceNotice === b.deviceNotice &&
        a.preset === b.preset &&
        a.workspaceScope === b.workspaceScope &&
        a.diag === b.diag &&
        a.busy === b.busy &&
        a.error === b.error &&
        a.logs === b.logs &&
        a.logsBusy === b.logsBusy &&
        a.logsError === b.logsError &&
        a.update === b.update &&
        a.updateBusy === b.updateBusy &&
        a.updateError === b.updateError &&
        a.updateNotice === b.updateNotice &&
        a.tunnel === b.tunnel &&
        a.tunnelBusy === b.tunnelBusy &&
        a.tunnelNotice === b.tunnelNotice &&
        a.debug === b.debug
    );
}
