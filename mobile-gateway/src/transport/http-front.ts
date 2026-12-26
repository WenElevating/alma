// 宿主无关的设备传输前端：HTTP RPC（NDJSON 流）与 WebSocket mux。
//
// 这份本体不认识任何宿主：路由注册、信任栅栏、设备准入、RPC 分发与 WebSocket
// 模块全部由 seams 注入——DSH 用 ctx.webServer/typertGateway/宿主依赖树里的 ws，
// zcode sidecar 用自带 http server/方法表/自己的依赖。行为契约（包络校验、背压、
// 心跳、错误形状）只有一份，两边由同一组行为测试覆盖（test/device-carrier.test.ts）。
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { WebSocket, WebSocketServer } from 'ws';
import { fail, object, MAX_CONTROL_BYTES, LOG_CODES, type LogCode, type LogLevel } from '../../protocol/src/index.ts';
import type { LogHub } from '../diagnostics/log-hub.ts';
import { admissionLane, runAdmitted, transportAdmission, type AdmissionLane, type AdmissionLease } from './admission.ts';
import { readTransportBody } from './request-body.ts';
import { runInRequestScope, traceOfFrame, traceOfHeaders, type LogRequestScope } from '../diagnostics/request-scope.ts';

/** 设备会话的最小形状：撤销即 abort；宿主前端可以携带自己的附加字段。 */
export interface DevicePeer {
    readonly signal: AbortSignal;
    /** Stable authenticated identity; credentials and sockets may rotate independently. */
    readonly device_id?: string;
}

/** 设备载体的日志钩子：关联盖章 + 每次 RPC 记一条。 */
export interface DeviceTransportLogging {
    /** 目标中枢；省略即不记录（测试与最小装配用）。 */
    logs: LogHub;
    /** 超过这个耗时就补一条 rpc.slow；默认 200ms。 */
    slowMs?: number;
    /** 从 peer 反查设备标识 —— 设备归属过滤全靠它。 */
    deviceIdOf?: (peer: DevicePeer) => string | undefined;
}

export interface DeviceTransportSeams {
    /** 注册 HTTP 路由（DSH=ctx.webServer.register；zcode=自带 server 的前缀表）。返回卸载函数。 */
    registerHttp(route: { path: string; handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void }): () => void;
    /** 注册 WebSocket 升级路由。返回卸载函数。 */
    registerUpgrade(route: { path: string; handler: (request: IncomingMessage, socket: Duplex, head: Buffer) => void }): () => void;
    /** Host/Origin 信任栅栏：LAN 代理把 Host 改写成回环后才放行；浏览器伪造会话在此被拦。 */
    trustFence(request: IncomingMessage): boolean;
    /** Bearer → 会话 peer；解析失败返回 undefined（前端回 401）。 */
    admit(request: IncomingMessage): DevicePeer | undefined;
    /** unary RPC 分发（DSH=typertGateway.invoke；zcode=mobile-api 方法表）。 */
    invoke(parts: { namespace: string; method: string; args: Record<string, unknown>; peer: DevicePeer; signal: AbortSignal }): Promise<unknown>;
    /** 流式 RPC 分发。 */
    stream(parts: { namespace: string; method: string; args: Record<string, unknown>; peer: DevicePeer; signal: AbortSignal }): Promise<AsyncIterable<unknown>>;
    /** WebSocket 模块（DSH 借宿主依赖树里的同一实例；zcode 用自己的依赖）。 */
    webSocketModule: { WebSocketServer: typeof WebSocketServer };
    /** 传输层错误 → 线上 {code,message,details}；两边形状必须一致。 */
    wireError(error: unknown): { code: string; message: string; details: Record<string, unknown> };
    maxQueueBytes: number;
    /**
     * 以流形式下发的方法名集合；由各宿主的**方法表**派生后注入。
     *
     * 前端不认识具体方法，所以这份名单必须来自注入：谁登记了 stream 方法，
     * 谁就把名字交过来。写死字面量会让新加的流方法静默失效（见 mobile-api 的注释）。
     */
    streamMethods: ReadonlySet<string>;
    /**
     * 流静默多久之后可以被同设备的新流顶替；缺省 30 秒。
     *
     * 断开信号传不到宿主时（手机切网、Doze、被系统杀掉），旧流会一直占着
     * 每设备 4 条的流槽位；超过这个静默阈值的旧流视同客户端已消失。
     */
    evictIdleMs?: number;
    /**
     * 一条流最长存活时间；到期即使仍在写心跳也要回收。
     *
     * 写回调只证明数据进了内核发送缓冲，不证明客户端还活着。手机网络消失后
     * 小的心跳写可能持续成功，单靠 [evictIdleMs] 永远顶不掉旧流；用硬上限
     * 保证每设备 4 个槽位最终能回收，客户端靠 resume 透明续上。
     */
    maxStreamLifetimeMs?: number;
    /**
     * 首帧宽限：流建立后还没写出第一帧时，至少等这么久才按 idle 顶替。
     * 宽限只影响 idle；[maxStreamLifetimeMs] 仍独立生效。缺省 60 秒。
     */
    firstFrameGraceMs?: number;
    /**
     * 客户端心跳超时；超过这么久没收到 `streamHeartbeat` 就回收该流。缺省 30 秒。
     *
     * 只对带 `stream_id` 的流生效；旧客户端没有这一位时继续用 idle/lifetime。
     */
    streamHeartbeatTimeoutMs?: number;
    /** 客户端心跳扫描周期；缺省 1 秒。测试可注入毫秒级周期。 */
    streamHeartbeatSweepMs?: number;
    /**
     * 心跳超时 abort 后等待处理器自然收尾的宽限；超时则强制归还准入名额。
     * 缺省 2 秒；测试可注入更短值。
     */
    streamHeartbeatReleaseGraceMs?: number;
    logging?: DeviceTransportLogging;
}

const endpointParts = (endpoint: string) => {
    if (!/^mobile\.v1\/[a-zA-Z]+$/.test(endpoint)) return fail('FORBIDDEN');
    return { namespace: 'mobile.v1', method: endpoint.slice('mobile.v1/'.length) };
};
/** Own only device transport; dispatch comes in through the seams. */
export function createDeviceTransport(seams: DeviceTransportSeams) {
    const { WebSocketServer } = seams.webSocketModule;
    const STREAM_METHODS = seams.streamMethods;
    /** 断开传不到宿主的旧流，静默超过这个时长就视同客户端已消失。 */
    const EVICT_IDLE_MS = seams.evictIdleMs ?? 30_000;
    /** 写回调不能证明可达性：即使心跳一直写成功，也最多占这么久。 */
    const MAX_STREAM_LIFETIME_MS = seams.maxStreamLifetimeMs ?? 5 * 60_000;
    /** 首帧宽限；内核写回调之前源可能安静超过 idle 阈值。 */
    const FIRST_FRAME_GRACE_MS = seams.firstFrameGraceMs ?? 60_000;
    /** 客户端心跳方法名；与手机端 `RemoteTransport.call` 的 method 一致。 */
    const STREAM_HEARTBEAT_METHOD = 'streamHeartbeat';
    /** 客户端心跳超时；缺省 30 秒。 */
    const STREAM_HEARTBEAT_TIMEOUT_MS = seams.streamHeartbeatTimeoutMs ?? 30_000;
    /** 心跳扫描周期；缺省 1 秒。 */
    const STREAM_HEARTBEAT_SWEEP_MS = seams.streamHeartbeatSweepMs ?? 1_000;
    /** abort 后等待处理器自然收尾的宽限；超时则强制归还准入名额。 */
    const STREAM_HEARTBEAT_RELEASE_GRACE_MS = seams.streamHeartbeatReleaseGraceMs ?? 2_000;
    const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_CONTROL_BYTES, perMessageDeflate: false });
    const tasks = new Set<Promise<void>>();
    const shutdown = new AbortController();
    const identities = new WeakMap<AbortSignal, string>();

    /** 一条在途流的登记项：顶替决策读它的方法与最近一次写出时刻。 */
    interface TrackedStream {
        readonly method: string;
        /** 客户端提供的流实例标识；缺失表示旧客户端，不启用双向心跳。 */
        streamId?: string;
        /** 最近一次收到客户端心跳的时刻；undefined 表示未启用客户端心跳。 */
        lastClientHeartbeatAt?: number;
        /** 已因心跳超时被回收，避免同一个流重复 abort 和重复记日志。 */
        heartbeatExpired?: boolean;
        /** 释放准入名额的幂等句柄；心跳超时且处理器未及时收尾时强制归还。 */
        releaseWork?: () => void;
        /** 顶替专用的中止句柄；与客户端取消、撤销、关停并列进流信号。 */
        readonly controller: AbortController;
        /** 最近一次成功向客户端写帧的时刻；登记时视为"刚写过"。 */
        lastWriteAt: number;
        /** 登记时刻；存活超过 maxStreamLifetimeMs 的流即使仍在写也要回收。 */
        startedAt: number;
        /** 是否至少成功写出过一帧；首帧前走 firstFrameGraceMs 宽限。 */
        wroteAny: boolean;
        /** 首次顶替的有界等待；保留记录，避免卡住的旧流被重复选中。 */
        evicting?: Promise<void>;
        /** 请求处理器真正收尾的信号；顶替后必须等它归还槽位再重试准入。 */
        settled: Promise<void>;
        /** 完成上面那份 promise；处理器 finally 里调用一次。 */
        settle: () => void;
    }

    /** 每台设备的在途流登记；HTTP 与 mux 共用同一份。 */
    const inFlightStreams = new Map<string, Set<TrackedStream>>();
    /** 每设备每通道尚未完成的顶替等待；并发请求复用同一次回收，不连锁取消其他流。 */
    const pendingEvictions = new Map<string, Promise<void>>();

    /** 顶替等待按设备 + 通道隔离：目录流的回收不能被会话流的等待复用，反之亦然。 */
    function evictionKey(deviceId: string, lane: AdmissionLane): string {
        return `${deviceId}\u0000${lane}`;
    }

    /** 登记一条在途流；同一设备的多条流按登记顺序自然比较最近写出时刻。 */
    function trackStream(deviceId: string, entry: TrackedStream): void {
        let entries = inFlightStreams.get(deviceId);
        if (entries === undefined) {
            entries = new Set();
            inFlightStreams.set(deviceId, entries);
        }
        entries.add(entry);
    }

    /** 注销一条已收尾的在途流；设备没有任何在途流时移除空集合。 */
    function untrackStream(deviceId: string, entry: TrackedStream): void {
        const entries = inFlightStreams.get(deviceId);
        if (entries === undefined) {
            return;
        }
        entries.delete(entry);
        if (entries.size === 0) {
            inFlightStreams.delete(deviceId);
        }
    }

    /**
     * 读取客户端流实例标识；只接受短的普通字符串，坏值按未启用心跳处理。
     *
     * 设备方法的业务参数统一包在 `request` 里（网关描述符要求的形状），`stream_id`
     * 在其中而不在 `args` 顶层。这里不能用 `object()`：它对非对象会直接抛
     * `INVALID_REQUEST`，而缺 `request` 的请求只需按"未启用心跳"处理。
     */
    function clientStreamId(args: Record<string, unknown>): string | undefined {
        const request = args.request;
        if (typeof request !== 'object' || request === null || Array.isArray(request)) {
            return undefined;
        }
        const value = (request as Record<string, unknown>).stream_id;
        if (typeof value !== 'string' || value.length === 0 || value.length > 200) {
            return undefined;
        }
        return value;
    }

    /** 处理一次客户端心跳；只刷新当前设备自己的流，未知或已回收的流返回 false。 */
    function acknowledgeStreamHeartbeat(deviceId: string, streamId: string): boolean {
        const entries = inFlightStreams.get(deviceId);
        if (entries === undefined) {
            return false;
        }
        for (const entry of entries) {
            if (entry.streamId !== streamId) {
                continue;
            }
            if (entry.heartbeatExpired === true) {
                return false;
            }
            entry.lastClientHeartbeatAt = Date.now();
            return true;
        }
        return false;
    }

    /**
     * 扫描客户端心跳；超时的流立即 abort，并在宽限期后强制归还准入名额。
     *
     * 写回调成功只说明宿主到中继的发送缓冲还能收数据，不代表手机还活着。
     * 心跳超时才是回收依据；处理器正常收尾时自己会 untrack 和 release，
     * 这里只在 2 秒宽限后仍占着槽位时兜底，避免半开连接把目录名额永久占住。
     */
    function sweepStreamHeartbeats(): void {
        const now = Date.now();
        for (const [deviceId, entries] of inFlightStreams) {
            for (const entry of entries) {
                if (entry.streamId === undefined || entry.lastClientHeartbeatAt === undefined || entry.heartbeatExpired === true) {
                    continue;
                }
                const silence = now - entry.lastClientHeartbeatAt;
                if (silence < STREAM_HEARTBEAT_TIMEOUT_MS) {
                    continue;
                }
                entry.heartbeatExpired = true;
                logTransport('warn', LOG_CODES.transportStreamEvicted, deviceId, {
                    method: entry.method,
                    reason: 'heartbeat_timeout',
                    stream_id: entry.streamId,
                    heartbeat_timeout_ms: STREAM_HEARTBEAT_TIMEOUT_MS,
                    idle_ms: silence,
                });
                entry.controller.abort();
                const deadline = setTimeout(() => {
                    if (inFlightStreams.get(deviceId)?.has(entry) !== true) {
                        return;
                    }
                    untrackStream(deviceId, entry);
                    entry.releaseWork?.();
                    entry.settle();
                    logTransport('warn', LOG_CODES.transportStreamEvicted, deviceId, {
                        method: entry.method,
                        reason: 'heartbeat_timeout',
                        stream_id: entry.streamId,
                        forced_release: true,
                    });
                }, STREAM_HEARTBEAT_RELEASE_GRACE_MS);
                deadline.unref();
            }
        }
    }

    const streamHeartbeatSweeper = setInterval(sweepStreamHeartbeats, STREAM_HEARTBEAT_SWEEP_MS);
    streamHeartbeatSweeper.unref();

    /**
     * 顶替同设备**同通道**静默最久或存活超限的旧流，并等它归还槽位。
     *
     * 静默超过 [EVICT_IDLE_MS] 的流视同客户端已消失；写心跳的半开连接可能
     * 永远“有写出”，所以再加 [MAX_STREAM_LIFETIME_MS] 硬上限。刚建立的流
     * 既不算静默也不算超限，不会被顶。
     *
     * 候选只在同一 lane 内挑选：目录流与会话流各有独立预算，互相顶替只会把
     * 对方的实时能力一起打掉（历史故障：列表重连顶掉 sync，随后两者都连不上）。
     *
     * @param lane 发起请求所在通道；只回收同通道的流，找不到候选就如实返回 false。
     * @returns 是否发生了顶替（并已等待其收尾）。
     */
    async function evictIdleStream(deviceId: string, lane: AdmissionLane, signal: AbortSignal): Promise<boolean> {
        signal.throwIfAborted();
        const key = evictionKey(deviceId, lane);
        const pending = pendingEvictions.get(key);
        if (pending !== undefined) {
            await waitForEviction(pending, signal);
            return true;
        }
        const entries = inFlightStreams.get(deviceId);
        if (entries === undefined || entries.size === 0) {
            return false;
        }
        const now = Date.now();
        let victim: TrackedStream | undefined;
        let victimOverLifetime = false;
        for (const entry of entries) {
            if (entry.evicting !== undefined) {
                continue;
            }
            if (admissionLane(entry.method, true) !== lane) {
                continue;
            }
            const overLifetime = now - entry.startedAt >= MAX_STREAM_LIFETIME_MS;
            const idle = entry.wroteAny ? now - entry.lastWriteAt >= EVICT_IDLE_MS : now - entry.startedAt >= FIRST_FRAME_GRACE_MS;
            if (!overLifetime && !idle) {
                continue;
            }
            if (victim === undefined || entry.startedAt < victim.startedAt) {
                victim = entry;
                victimOverLifetime = overLifetime;
            }
        }
        if (victim === undefined) {
            return false;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<void>(
            /** Bound shared recovery even when the old producer ignores cancellation. */
            resolve => {
                timer = setTimeout(resolve, 2000);
                timer.unref();
            }
        );
        const eviction = Promise.race([victim.settled, deadline]).finally(
            /** Clear the shared deadline on settlement and permit the next recovery attempt. */
            () => {
                clearTimeout(timer);
                pendingEvictions.delete(key);
            }
        );
        victim.evicting = eviction;
        pendingEvictions.set(key, eviction);
        transportAdmission.recordEviction(lane);
        let reason = 'first_frame';
        if (victimOverLifetime) {
            reason = 'lifetime';
        } else if (victim.wroteAny) {
            reason = 'idle';
        }
        logTransport('warn', LOG_CODES.transportStreamEvicted, deviceId, {
            method: victim.method,
            idle_ms: now - victim.lastWriteAt,
            lifetime_ms: now - victim.startedAt,
            reason,
            first_frame: !victim.wroteAny,
        });
        victim.controller.abort();
        // 真实工作仍由处理器 finally 归还槽位；本次等待超时后保留 attempted 标记，
        // 后续重试才能跳过卡住的 victim，继续回收同设备其他合格旧流。
        await waitForEviction(eviction, signal);
        return true;
    }

    /** Stop one disconnected waiter promptly while shared cleanup keeps its own deadline. */
    async function waitForEviction(eviction: Promise<void>, signal: AbortSignal): Promise<void> {
        signal.throwIfAborted();
        let onAbort: (() => void) | undefined;
        const cancelled = new Promise<never>(
            /** Reject only this request's wait, preserving the old stream's work reservation. */
            (_resolve, reject) => {
                /** Forward the original cancellation reason without starting another eviction. */
                onAbort = () => {
                    reject(signal.reason);
                };
                signal.addEventListener('abort', onAbort, { once: true });
            }
        );
        try {
            await Promise.race([eviction, cancelled]);
        } finally {
            if (onAbort !== undefined) {
                signal.removeEventListener('abort', onAbort);
            }
        }
    }

    /**
     * 流方法的准入：满员时先顶替本设备**同通道**静默最久的旧流，再试一次。
     *
     * 顶替不跨设备、也不跨 lane：目录流与会话流各自持有预算，目录请求永远看不到
     * 会话流作为候选（反之亦然），因此列表重连不会再打掉会话同步。没有可顶的
     * 旧流时保持原有的 RATE_LIMITED 失败，由调用方回 429（响应头尚未发出，
     * 客户端可以重试）。重试仍失败时，错误对象带 `evicted` 标记，供 429 日志
     * 区分"无可顶替"与"顶了还是满"。
     *
     * @param lane 请求所在通道；决定预算维度与可顶替的候选集合。
     */
    async function acquireStreamLease(deviceId: string, lane: AdmissionLane, signal: AbortSignal): Promise<AdmissionLease> {
        try {
            return transportAdmission.acquire(deviceId, lane, signal);
        } catch (error) {
            const limited = error !== null && typeof error === 'object' && (error as { code?: unknown }).code === 'RATE_LIMITED';
            if (!limited) {
                throw error;
            }
            const evicted = await evictIdleStream(deviceId, lane, signal);
            if (!evicted) {
                markEvicted(error, false);
                throw error;
            }
            try {
                return transportAdmission.acquire(deviceId, lane, signal);
            } catch (retryError) {
                markEvicted(retryError, true);
                throw retryError;
            }
        }
    }

    /** 在准入失败对象上标记本次是否发生过顶替；日志据此区分两种拒绝。 */
    function markEvicted(error: unknown, evicted: boolean): void {
        if (error !== null && typeof error === 'object') {
            (error as { evicted?: boolean }).evicted = evicted;
        }
    }

    /** 传输层的自有日志：429 与顶替发生在请求作用域之外，必须自带设备标识。 */
    function logTransport(level: LogLevel, code: LogCode, deviceId: string, data: Record<string, unknown>): void {
        const logs = seams.logging?.logs;
        if (logs === undefined) {
            return;
        }
        try {
            logs.record({ level, code, scope: 'transport', context: { device_id: deviceId }, data });
        } catch {
            // 记录失败绝不干扰传输。
        }
    }

    /** Use the authenticated device identity across changing credentials and sockets. */
    function deviceIdOf(peer: DevicePeer): string {
        const known = peer.device_id ?? seams.logging?.deviceIdOf?.(peer);
        if (known !== undefined) {
            return known;
        }
        let identity = identities.get(peer.signal);
        if (identity === undefined) {
            identity = randomUUID();
            identities.set(peer.signal, identity);
        }
        return identity;
    }
    let closed = false;
    let disposeHttp: (() => void) | undefined;
    let disposeUpgrade: (() => void) | undefined;
    /** 组装一次请求的作用域：trace 来自头，设备归属来自 peer。 */
    function requestScopeOf(headers: IncomingHttpHeaders, method: string, rpcId: string, peer: DevicePeer): LogRequestScope {
        const deviceId = seams.logging?.deviceIdOf?.(peer);
        return { ...traceOfHeaders(headers), rpc_id: rpcId, method, ...(deviceId === undefined ? {} : { device_id: deviceId }) };
    }
    /** mux 的 open 帧没有 HTTP 头：升级时的 trace + 帧上的 trace 都收。 */
    function requestScopeOfFrame(
        message: Record<string, unknown>,
        upgradeTrace: { trace_id?: string; span_id?: string },
        streamId: string,
        peer: DevicePeer
    ): LogRequestScope {
        const deviceId = seams.logging?.deviceIdOf?.(peer);
        return { ...upgradeTrace, ...traceOfFrame(message), rpc_id: streamId, method: 'follow', ...(deviceId === undefined ? {} : { device_id: deviceId }) };
    }
    /**
     * 一次 RPC/流的结局：成功记 rpc.served（debug），失败记 rpc.fail，超阈值补 rpc.slow。
     *
     * 流方法的耗时是**这次流活了多久**（`sync` 一次订阅 20 秒到两分钟都正常），
     * 与"单次调用慢"不是同一件事：拿阈值去卡它只会把真正的慢调用埋掉
     * （实测 1617 条 rpc.slow 里 126 条是 sync，占日志九成以上）。因此流只记
     * served/fail，不参与 slow 判定。带 `reason` 时（流结束原因）补 `lifetime_ms`：
     * 排查"手机消失后槽位不释放"靠的就是这一段存活时长。
     */
    function noteServed(scope: LogRequestScope, startedAt: number, failure?: unknown, reason?: string): void {
        const logs = seams.logging?.logs;
        if (logs === undefined) return;
        try {
            const ms = Date.now() - startedAt;
            const lifetime = reason === undefined ? {} : { reason, lifetime_ms: ms };
            if (failure === undefined)
                logs.record({ level: 'debug', code: LOG_CODES.rpcServed, scope: 'rpc', context: scope, data: { method: scope.method, ms, ...lifetime } });
            else
                logs.record({
                    level: 'error',
                    code: LOG_CODES.rpcFail,
                    scope: 'rpc',
                    context: scope,
                    data: { method: scope.method, ms, ...lifetime },
                    error: failure,
                });
            const threshold = seams.logging?.slowMs ?? 200;
            const streamed = scope.method !== undefined && STREAM_METHODS.has(scope.method);
            if (!streamed && ms > threshold) {
                logs.record({ level: 'warn', code: LOG_CODES.rpcSlow, scope: 'rpc', context: scope, data: { method: scope.method, ms, threshold } });
            }
        } catch {
            // 记录本身失败绝不干扰传输。
        }
    }
    try {
        disposeHttp = seams.registerHttp({
            path: '/dsh-remote/api',
            handler: async (request, response) => {
                const task = serveHttp(request, response);
                tasks.add(task);
                try {
                    await task;
                } finally {
                    tasks.delete(task);
                }
            },
        });
        disposeUpgrade = seams.registerUpgrade({
            path: '/dsh-remote/remote.mux',
            handler: (request, socket, head) => {
                const status = closed ? 503 : !seams.trustFence(request) ? 403 : undefined;
                const peer = status === undefined ? seams.admit(request) : undefined;
                if (!peer) {
                    socket.end(`HTTP/1.1 ${status ?? 401} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
                    return;
                }
                sockets.handleUpgrade(request, socket, head, websocket => {
                    if (closed || peer.signal.aborted) {
                        websocket.terminate();
                        return;
                    }
                    const task = serve(websocket, peer, traceOfHeaders(request.headers)).catch(() => {
                        websocket.terminate();
                    });
                    tasks.add(task);
                    void task.finally(() => tasks.delete(task));
                });
            },
        });
    } catch (error) {
        disposeUpgrade?.();
        disposeHttp?.();
        sockets.close();
        throw error;
    }
    async function serveHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
        if (closed || !seams.trustFence(request)) {
            response.writeHead(closed ? 503 : 403);
            response.end();
            return;
        }
        const peer = seams.admit(request);
        if (!peer) {
            response.writeHead(401);
            response.end();
            return;
        }
        if (request.method !== 'POST') {
            response.writeHead(405);
            response.end();
            return;
        }
        const abort = new AbortController();
        // 顶替专用的中止句柄：被顶时走与断开相同的清理路径（销毁响应、结束处理器）。
        const eviction = new AbortController();
        const signal = AbortSignal.any([abort.signal, eviction.signal, peer.signal, shutdown.signal]);
        const cancel = () => response.destroy();
        signal.addEventListener('abort', cancel, { once: true });
        const disconnected = () => {
            if (!response.writableEnded) abort.abort();
        };
        response.on('close', disconnected);
        let rpcId = '';
        let work: AdmissionLease | undefined;
        let lane: AdmissionLane = 'unary';
        /** 请求路径里的方法名；catch 里写 429 日志时请求可能还没解析完。 */
        let method: string | undefined;
        /** 流方法登记的在途流；unary 请求保持 undefined。 */
        let tracked: TrackedStream | undefined;
        const input: AdmissionLease[] = [];
        const deviceId = deviceIdOf(peer);
        const startedAt = Date.now();
        let scope: LogRequestScope | undefined;
        try {
            signal.throwIfAborted();
            const endpoint = new URL(request.url ?? '/', 'http://local').pathname.slice('/dsh-remote/api/'.length);
            const parts = endpointParts(endpoint);
            method = parts.method;
            lane = parts.method === STREAM_HEARTBEAT_METHOD ? 'control' : admissionLane(parts.method, STREAM_METHODS.has(parts.method));
            if (STREAM_METHODS.has(parts.method)) {
                work = await acquireStreamLease(deviceId, lane, signal);
                // 登记放在准入成功之后：失败路径不留半条记录；fresh 时间戳保护新流不被顶。
                let settle!: () => void;
                const settled = new Promise<void>(resolve => {
                    settle = resolve;
                });
                tracked = {
                    method: parts.method,
                    controller: eviction,
                    releaseWork: () => work?.release(),
                    lastWriteAt: Date.now(),
                    startedAt: Date.now(),
                    wroteAny: false,
                    settled,
                    settle: () => settle(),
                };
                trackStream(deviceId, tracked);
            } else {
                work = transportAdmission.acquire(deviceId, lane, signal);
            }
            const body = await readTransportBody(
                request,
                MAX_CONTROL_BYTES,
                /** Hold input bytes until parsing completes, with no pending admission queue. */
                bytes => {
                    input.push(transportAdmission.reserveBytes(deviceId, bytes, signal, lane));
                },
                signal
            );
            const envelope = object(JSON.parse(body.toString('utf8')));
            for (const lease of input) {
                lease.release();
            }
            if (envelope.type !== 'client-request' || envelope.method !== endpoint || typeof envelope.rpcId !== 'string' || envelope.rpcId.length > 200)
                fail('INVALID_REQUEST');
            rpcId = envelope.rpcId as string;
            const args = object(object(envelope.payload).args);
            if (tracked !== undefined) {
                // 只有带 stream_id 的流启用双向心跳；旧客户端仍走 idle/lifetime 兜底。
                const streamId = clientStreamId(args);
                if (streamId !== undefined) {
                    tracked.streamId = streamId;
                    tracked.lastClientHeartbeatAt = Date.now();
                }
            }
            if (parts.method === STREAM_HEARTBEAT_METHOD) {
                const streamId = clientStreamId(args);
                const known = streamId !== undefined && acknowledgeStreamHeartbeat(deviceId, streamId);
                answer(response, rpcId, { ok: true, value: { known } }, deviceId, signal, lane);
                return;
            }
            // 整段分发都跑在请求作用域里：期间产生的宿主日志会带上同一组关联标识。
            const requestScope = requestScopeOf(request.headers, parts.method, rpcId, peer);
            scope = requestScope;
            await runInRequestScope(requestScope, () =>
                runAdmitted(async () => {
                    if (STREAM_METHODS.has(parts.method)) {
                        // 应用层心跳会持续写小帧；再开 TCP keepalive 让半开连接在
                        // 内核层最终报错，和 maxStreamLifetimeMs 一起兜住槽位回收。
                        request.socket.setKeepAlive(true, 30_000);
                        const outcome = await followHttp(
                            response,
                            signal,
                            async () => seams.stream({ ...parts, args, peer, signal }),
                            seams.maxQueueBytes,
                            seams.wireError,
                            deviceId,
                            /** 每次成功写出都刷新在途记录的活跃时刻，保护这条流不被顶替。 */
                            () => {
                                if (tracked !== undefined) {
                                    tracked.lastWriteAt = Date.now();
                                    tracked.wroteAny = true;
                                }
                            }
                        );
                        // 断开是正常收尾（客户端消失），记 served；流自身失败才记 fail。
                        if (outcome.reason === 'failed' || outcome.reason === 'queue_exceeded') {
                            noteServed(requestScope, startedAt, outcome.error ?? new Error(`流以 ${outcome.reason} 结束`), outcome.reason);
                        } else {
                            noteServed(requestScope, startedAt, undefined, outcome.reason);
                        }
                        return;
                    }
                    const value = await seams.invoke({ ...parts, args, peer, signal });
                    answer(response, rpcId, { ok: true, value }, deviceId, signal, lane);
                })
            );
            noteServed(scope, startedAt);
        } catch (error) {
            if (scope !== undefined) noteServed(scope, startedAt, error);
            if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'RATE_LIMITED' && !response.headersSent) {
                // 429 发生在请求作用域建立之前：这是它唯一的落盘痕迹。
                logTransport('warn', LOG_CODES.transportAdmissionRejected, deviceId, {
                    lane,
                    ...(method === undefined ? {} : { method }),
                    evicted: (error as { evicted?: boolean }).evicted === true,
                    device_streams: inFlightStreams.get(deviceId)?.size ?? 0,
                    process_streams: transportAdmission.snapshot().current.stream,
                });
                response.setHeader('connection', 'close');
                answer(response, rpcId, { ok: false, error: seams.wireError(error) }, deviceId, signal, 'control', 429);
            } else if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'PAYLOAD_TOO_LARGE' && !response.headersSent) {
                response.writeHead(413, { connection: 'close' });
                response.end();
            } else {
                answer(response, rpcId, { ok: false, error: seams.wireError(error) }, deviceId, signal, lane);
            }
        } finally {
            work?.release();
            if (tracked !== undefined) {
                untrackStream(deviceId, tracked);
                tracked.settle();
            }
            for (const lease of input) {
                lease.release();
            }
            response.off('close', disconnected);
            signal.removeEventListener('abort', cancel);
        }
    }
    async function serve(socket: WebSocket, peer: DevicePeer, upgradeTrace: { trace_id?: string; span_id?: string }): Promise<void> {
        const active = new Map<string, AbortController>();
        const deviceId = deviceIdOf(peer);
        const runs = new Set<Promise<void>>();
        const revoke = () => socket.terminate();
        peer.signal.addEventListener('abort', revoke, { once: true });
        if (peer.signal.aborted) revoke();
        let alive = true;
        const heartbeat = setInterval(() => {
            if (!alive) {
                socket.terminate();
                return;
            }
            alive = false;
            socket.ping();
        }, 10000);
        heartbeat.unref();
        /** 写出一帧；`entry` 存在时把这次写出记为该流的活跃时刻。 */
        const send = (value: unknown, entry?: TrackedStream) =>
            new Promise<void>((resolve, reject) => {
                const encoded = JSON.stringify(value);
                if (socket.readyState !== socket.OPEN || socket.bufferedAmount + Buffer.byteLength(encoded) > seams.maxQueueBytes) {
                    socket.terminate();
                    reject(new Error('Device stream queue exceeded'));
                    return;
                }
                let queued: AdmissionLease;
                try {
                    queued = transportAdmission.reserveBytes(deviceId, Buffer.byteLength(encoded), peer.signal);
                } catch (error) {
                    socket.terminate();
                    reject(error);
                    return;
                }
                socket.send(encoded, error => {
                    queued.release();
                    if (entry !== undefined) {
                        entry.lastWriteAt = Date.now();
                        entry.wroteAny = true;
                    }
                    if (error) {
                        reject(error);
                    } else {
                        resolve();
                    }
                });
            });
        const done = onceSocketClosed(socket);
        socket.on('pong', () => {
            alive = true;
        });
        socket.on('message', (data, binary) => {
            if (closed || peer.signal.aborted) {
                socket.terminate();
                return;
            }
            alive = true;
            try {
                if (binary) throw new Error('Text frames required');
                const message = object(JSON.parse(data.toString()));
                if (typeof message.streamId !== 'string' || message.streamId.length > 200) throw new Error('Invalid stream');
                const streamId = message.streamId;
                if (message.type === 'cancel') {
                    active.get(streamId)?.abort();
                    return;
                }
                if (message.type !== 'open' || typeof message.endpoint !== 'string' || active.has(streamId) || active.size >= 16)
                    throw new Error('Invalid open');
                const parts = endpointParts(message.endpoint);
                if (!STREAM_METHODS.has(parts.method)) throw new Error('Unsupported stream endpoint');
                // mux 与 HTTP 共用同一套通道预算：目录推送在两条载体上都不能被会话流挤掉。
                const lane = admissionLane(parts.method, true);
                const args = object(object(message.payload).args);
                const control = new AbortController();
                // 顶替专用句柄：与客户端取消、撤销、关停并列进流信号。
                const eviction = new AbortController();
                const streamSignal = AbortSignal.any([peer.signal, control.signal, eviction.signal, shutdown.signal]);
                let settle!: () => void;
                const settled = new Promise<void>(resolve => {
                    settle = resolve;
                });
                const tracked: TrackedStream = {
                    method: parts.method,
                    streamId: clientStreamId(args),
                    lastClientHeartbeatAt: clientStreamId(args) === undefined ? undefined : Date.now(),
                    controller: eviction,
                    lastWriteAt: Date.now(),
                    startedAt: Date.now(),
                    wroteAny: false,
                    settled,
                    settle: () => settle(),
                };
                // 先占住 streamId 再等准入：异步准入期间同 id 的重复 open 与 16 条上限语义不变。
                active.set(streamId, control);
                const scope = requestScopeOfFrame(message, upgradeTrace, streamId, peer);
                const startedAt = Date.now();
                const run = (async () => {
                    await runInRequestScope(scope, () =>
                        runAdmitted(async () => {
                            let work: AdmissionLease;
                            try {
                                work = await acquireStreamLease(deviceId, lane, streamSignal);
                            } catch (error) {
                                active.delete(streamId);
                                void send({ type: 'error', streamId, error: seams.wireError(error) }).catch(() => socket.terminate());
                                return;
                            }
                            tracked.releaseWork = () => work.release();
                            if (tracked.streamId !== undefined) {
                                // 准入等待期间不应消耗心跳预算；真正登记时重新起算。
                                tracked.lastClientHeartbeatAt = Date.now();
                            }
                            trackStream(deviceId, tracked);
                            try {
                                const source = await seams.stream({ ...parts, args, peer, signal: streamSignal });
                                streamSignal.throwIfAborted();
                                for await (const value of source) await send({ type: 'item', streamId, value }, tracked);
                                if (socket.readyState === socket.OPEN) await send({ type: 'end', streamId }, tracked);
                                noteServed(scope, startedAt, undefined, 'end');
                            } catch (error) {
                                // mux 的取消（客户端 cancel 帧 / 断开 / 撤销）与 HTTP 断开同归 client_closed；
                                // 只有流自身失败才记 fail，避免把客户端离场写成服务端错误。
                                if (streamSignal.aborted) {
                                    noteServed(scope, startedAt, undefined, 'client_closed');
                                } else {
                                    noteServed(scope, startedAt, error, 'failed');
                                }
                                if (socket.readyState === socket.OPEN) await send({ type: 'error', streamId, error: seams.wireError(error) });
                            } finally {
                                untrackStream(deviceId, tracked);
                                tracked.settle();
                                active.delete(streamId);
                                work.release();
                            }
                        })
                    );
                })().catch(() => {
                    socket.terminate();
                });
                runs.add(run);
                void run.finally(() => runs.delete(run));
            } catch {
                socket.close(1008, 'Invalid device stream frame');
            }
        });
        try {
            await done;
        } finally {
            clearInterval(heartbeat);
            peer.signal.removeEventListener('abort', revoke);
            for (const controller of active.values()) controller.abort();
            await Promise.all(runs);
        }
    }
    let disposal: Promise<void> | undefined;
    return () =>
        (disposal ??= (async () => {
            closed = true;
            clearInterval(streamHeartbeatSweeper);
            shutdown.abort();
            disposeUpgrade?.();
            disposeHttp?.();
            for (const socket of sockets.clients) socket.terminate();
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    (async () => {
                        await new Promise<void>((resolve, reject) => sockets.close(error => (error ? reject(error) : resolve())));
                        await Promise.all(tasks);
                    })(),
                    new Promise<never>((_resolve, reject) => {
                        timer = setTimeout(() => reject(new Error(`Device transport shutdown deadline exceeded (${tasks.size} active tasks)`)), 5000);
                    }),
                ]);
            } finally {
                clearTimeout(timer);
            }
        })());
}

/** 一次 HTTP 流的结局：给日志区分"正常结束 / 客户端消失 / 流自身失败 / 队列超限"。 */
interface StreamOutcome {
    readonly reason: 'end' | 'client_closed' | 'failed' | 'queue_exceeded';
    /** 流自身失败时的原始错误；其余结局为 undefined。 */
    readonly error?: unknown;
}

/** 按错误形态归类流的中途失败；客户端不在场的优先归为断开。 */
function classifyStreamFailure(error: unknown, signal: AbortSignal, response: ServerResponse): StreamOutcome {
    if (signal.aborted || response.destroyed) {
        return { reason: 'client_closed' };
    }
    if (error instanceof Error && error.message === 'Device stream queue exceeded') {
        return { reason: 'queue_exceeded', error };
    }
    return { reason: 'failed', error };
}

/** Fetch supports Bearer headers; serial writes bound buffering without URL credentials. */
async function followHttp(
    response: ServerResponse,
    signal: AbortSignal,
    source: () => Promise<AsyncIterable<unknown>>,
    maxQueueBytes: number,
    wireError: DeviceTransportSeams['wireError'],
    deviceId: string,
    onWrite?: () => void
): Promise<StreamOutcome> {
    const cancel = () => response.destroy();
    signal.addEventListener('abort', cancel, { once: true });
    try {
        signal.throwIfAborted();
        response.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        response.flushHeaders();
        const send = async (frame: unknown) => {
            signal.throwIfAborted();
            const encoded = JSON.stringify(frame) + '\n';
            if (response.destroyed || response.writableLength + Buffer.byteLength(encoded) > maxQueueBytes) throw new Error('Device stream queue exceeded');
            const queued = transportAdmission.reserveBytes(deviceId, Buffer.byteLength(encoded), signal);
            try {
                await new Promise<void>((resolve, reject) => response.write(encoded, error => (error ? reject(error) : resolve())));
                // 成功写出即活跃：顶替判定据此区分"客户端已消失"与"只是安静"。
                if (onWrite !== undefined) {
                    onWrite();
                }
            } finally {
                queued.release();
            }
        };
        try {
            const stream = await source();
            signal.throwIfAborted();
            for await (const value of stream) {
                await send({ type: 'item', value });
            }
            await send({ type: 'end' });
            return { reason: 'end' };
        } catch (error) {
            if (!signal.aborted && !response.destroyed) await send({ type: 'error', error: wireError(error) });
            return classifyStreamFailure(error, signal, response);
        } finally {
            // 正常结束与"已发过 error 帧"都要收口响应；已销毁时 end 是无害空操作。
            response.end();
        }
    } catch (error) {
        // 建连/响应头阶段的失败：先分类再销毁，避免 destroy() 把 response
        // 标成 destroyed 后所有失败都被误记成 client_closed。
        const outcome = classifyStreamFailure(error, signal, response);
        response.destroy();
        if (signal.aborted) {
            return { reason: 'client_closed' };
        }
        return outcome;
    } finally {
        signal.removeEventListener('abort', cancel);
    }
}

/** Hold encoded output bytes until Node has completed or aborted the response. */
function answer(response: ServerResponse, rpcId: string, result: unknown, deviceId: string, signal: AbortSignal, lane: AdmissionLane = 'unary', status = 200) {
    if (response.destroyed || response.writableEnded) return;
    const encoded = JSON.stringify({ type: 'server-response', rpcId, result });
    let queued: AdmissionLease;
    try {
        queued = transportAdmission.reserveBytes(deviceId, Buffer.byteLength(encoded), signal, lane);
    } catch {
        response.destroy();
        return;
    }
    response.once('close', queued.release);
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(encoded, () => queued.release());
}
function onceSocketClosed(socket: WebSocket): Promise<void> {
    return new Promise(resolve => {
        socket.once('close', () => resolve());
        socket.once('error', () => socket.terminate());
    });
}
