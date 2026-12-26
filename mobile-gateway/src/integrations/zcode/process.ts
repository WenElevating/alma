// ZCode app-server 的进程运行时。
//
// 一个 sidecar 只 spawn **一个** app-server（stdio ndjson），所有会话共享这一条
// 连接：请求-响应按 id 关联，服务端反向请求按方法分派（自动应答无歧义的
// runtime preferences，interaction/* 交给注册的处理者），事件推送广播给监听者。
// 进程意外退出按指数退避重启（1s→30s 加抖动）；重启期间在途请求全部拒绝——
// 调用方（网关）随后重新订阅即可，会话数据在 ZCode 自己的库里，不丢。
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { ZcodeProtocolError, errorOfFrame, obj, str, AUTO_ANSWER_METHODS, RUNTIME_PREFERENCES, type ZcodePush } from './protocol.ts';

export interface ZcodeProcessOptions {
    /** ZCode 的 CLI 入口（打包后的 zcode.cjs）。 */
    zcodeEntry: string;
    /** app-server 的工作目录；决定它读写哪个 ZCode 家目录。 */
    cwd: string;
    /** Node 可执行文件；缺省用当前进程的。 */
    nodeExecutable?: string;
    /** 单行上限：超限丢弃该行（事件帧可能很大，但 16MiB 之外只可能是坏事）。 */
    maxFrameBytes?: number;
    /** 意外退出的重启退避；缺省 1s→30s，稳定运行 60s 后重置。 */
    restart?: { minMs?: number; maxMs?: number };
    /** Optional deadline for RPC replies, including startup and restart probes. */
    requestTimeoutMs?: number;
    /** Notify consumers of a lost connection before attempting recovery. */
    onExit?: () => void;
    /** spawn 的替身（测试用）；缺省真 spawn。 */
    spawnImpl?: typeof spawn;
    /** 只传给 app-server 的附加环境变量（在当前进程环境之上）；缺省完全继承当前进程的环境。 */
    env?: Record<string, string>;
    /** 进程日志（启动/退出/重启）；缺省静默。 */
    log?: (message: string) => void;
}

export type ZcodeProcessState = 'starting' | 'ready' | 'restarting' | 'stopped';

/** 服务端反向请求（id 形如 server-N）：处理者用 respond() 应答一次。 */
export interface ZcodeInteraction {
    readonly id: string;
    readonly method: string;
    readonly params: Record<string, unknown>;
    respond(result: unknown): void;
}

interface Pending {
    resolve: (value: unknown) => void;
    reject: (error: ZcodeProtocolError) => void;
    timer?: NodeJS.Timeout;
}

const DEFAULT_MAX_FRAME = 16 * 1024 * 1024;
const STABLE_RUN_MS = 60_000;

export class ZcodeAppServer {
    readonly #options: Required<Pick<ZcodeProcessOptions, 'zcodeEntry' | 'cwd'>> & ZcodeProcessOptions;
    readonly #log: (message: string) => void;
    #child: ChildProcess | null = null;
    #buffer = '';
    #pending = new Map<string, Pending>();
    #pushListeners = new Set<(push: ZcodePush) => void>();
    #interactionListeners = new Set<(interaction: ZcodeInteraction) => void>();
    #restartListeners = new Set<() => void>();
    #spawnCount = 0;
    #state: ZcodeProcessState = 'stopped';
    #attempt = 0;
    #startedAt = 0;
    #stopping = false;
    #restartTimer: NodeJS.Timeout | null = null;

    constructor(options: ZcodeProcessOptions) {
        // zcodeEntry/cwd 在 options 里就是必填，展开即可满足 Required<Pick<…>>。
        this.#options = { ...options };
        this.#log = options.log ?? (() => {});
    }

    get state(): ZcodeProcessState {
        return this.#state;
    }

    /** 启动并等到 ready（进程活着且能应答一次探测）。 */
    async start(): Promise<void> {
        this.#stopping = false;
        this.#spawn();
        await this.request('session/list', {}); // 探测：能应答即协议通了
        this.#state = 'ready';
    }

    /** 事件推送（session/event 等）订阅；返回退订函数。 */
    onPush(listener: (push: ZcodePush) => void): () => void {
        this.#pushListeners.add(listener);
        return () => this.#pushListeners.delete(listener);
    }

    /** interaction/* 反向请求处理者（审批/提问网关在 M4 接入；未处理即挂起直到宿主超时）。 */
    onInteraction(listener: (interaction: ZcodeInteraction) => void): () => void {
        this.#interactionListeners.add(listener);
        return () => this.#interactionListeners.delete(listener);
    }

    /** A replacement child has passed the protocol probe; subscriptions must be renewed. */
    onRestart(listener: () => void): () => void {
        this.#restartListeners.add(listener);
        return () => this.#restartListeners.delete(listener);
    }

    /** 一次 RPC；进程不在（含重启窗口）时直接拒绝。 */
    request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
        if (this.#stopping) return Promise.reject(new ZcodeProtocolError('ZCODE_STOPPING', 'app-server is stopping'));
        const child = this.#child;
        if (child === null || child.stdin === null) {
            return Promise.reject(new ZcodeProtocolError('ZCODE_NOT_READY', 'app-server is not running'));
        }
        const id = randomUUID();
        return new Promise<T>((resolve, reject) => {
            const pending: Pending = { resolve: resolve as (value: unknown) => void, reject };
            if (this.#options.requestTimeoutMs !== undefined) {
                pending.timer = setTimeout(() => {
                    this.#pending.delete(id);
                    reject(new ZcodeProtocolError('ZCODE_TIMEOUT', `${method} timed out`));
                }, this.#options.requestTimeoutMs);
            }
            this.#pending.set(id, pending);
            const broken = () => {
                clearTimeout(pending.timer);
                this.#pending.delete(id);
                reject(new ZcodeProtocolError('ZCODE_PIPE_BROKEN', 'failed to write to app-server'));
            };
            try {
                child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`, error => {
                    if (error) broken();
                });
            } catch {
                broken();
            }
        });
    }

    /** 优雅停止：不再重启，等进程退出（杀不掉 5s 后强杀）。 */
    async close(): Promise<void> {
        this.#stopping = true;
        if (this.#restartTimer !== null) {
            clearTimeout(this.#restartTimer);
            this.#restartTimer = null;
        }
        const child = this.#child;
        if (child !== null) {
            this.#rejectAll(new ZcodeProtocolError('ZCODE_STOPPING', 'app-server is stopping'));
            // 先挂 exit 等待再 kill：kill 可能同步触发 exit，后挂监听会白等整个超时。
            let timer: NodeJS.Timeout | undefined;
            const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
            child.kill();
            await Promise.race([
                exited,
                new Promise<void>(resolve => {
                    timer = setTimeout(resolve, 5000);
                }),
            ]);
            clearTimeout(timer);
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
        this.#state = 'stopped';
    }

    #spawn(): void {
        this.#state = 'starting';
        const spawnImpl = this.#options.spawnImpl ?? spawn;
        const child = spawnImpl(this.#options.nodeExecutable ?? process.execPath, [this.#options.zcodeEntry, 'app-server'], {
            cwd: this.#options.cwd,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            // 附加变量只给 app-server：调用方（例如鲸港的桥进程）自己的环境不被污染。
            ...(this.#options.env === undefined ? {} : { env: { ...process.env, ...this.#options.env } }),
        });
        this.#child = child;
        const replacement = this.#spawnCount++ > 0;
        this.#startedAt = Date.now();
        child.stdout!.setEncoding('utf8');
        child.stdout!.on('data', chunk => {
            if (child === this.#child) this.#onData(chunk as string);
        });
        child.stdin!.on('error', () => {
            if (child === this.#child && !this.#stopping) child.kill();
        });
        child.stderr!.setEncoding('utf8');
        child.stderr!.on('data', (chunk: string) => {
            for (const line of chunk.split('\n')) if (line.trim() !== '') this.#log(`[app-server] ${line}`);
        });
        let ended = false;
        const onExit = () => {
            if (ended) return;
            ended = true;
            if (this.#child === child) this.#child = null;
            this.#buffer = '';
            this.#rejectAll(new ZcodeProtocolError('ZCODE_PROCESS_EXITED', 'app-server exited'));
            if (this.#stopping) {
                this.#state = 'stopped';
                return;
            }
            // 稳定跑过一轮后重置退避；否则指数增长，封顶 30s。
            const stable = Date.now() - this.#startedAt > STABLE_RUN_MS;
            this.#attempt = stable ? 1 : this.#attempt + 1;
            const minMs = this.#options.restart?.minMs ?? 1000;
            const maxMs = this.#options.restart?.maxMs ?? 30_000;
            const delay = Math.min(minMs * 2 ** (this.#attempt - 1), maxMs) + Math.random() * 250;
            this.#state = 'restarting';
            this.#options.onExit?.();
            this.#log(`app-server exited; restarting in ${Math.round(delay)}ms (attempt ${this.#attempt})`);
            this.#restartTimer = setTimeout(() => {
                this.#restartTimer = null;
                if (!this.#stopping) this.#spawn();
            }, delay);
        };
        child.on('error', error => {
            this.#log(`app-server spawn failed: ${error.message}`);
            onExit();
        });
        child.on('exit', onExit);
        if (replacement) {
            void this.request('session/list', {})
                .then(() => {
                    if (this.#child !== child || this.#stopping) return;
                    for (const listener of this.#restartListeners) listener();
                })
                .catch(() => {
                    if (this.#child === child && !this.#stopping) child.kill();
                });
        }
    }

    #onData(chunk: string): void {
        this.#buffer += chunk;
        const maxFrame = this.#options.maxFrameBytes ?? DEFAULT_MAX_FRAME;
        for (;;) {
            const idx = this.#buffer.indexOf('\n');
            if (idx < 0) {
                // 半行攒着；超限的"行"只可能是坏帧，掐掉头保留尾巴没有意义——直接丢弃。
                if (this.#buffer.length > maxFrame) this.#buffer = '';
                return;
            }
            const line = this.#buffer.slice(0, idx).trim();
            this.#buffer = this.#buffer.slice(idx + 1);
            if (line === '') continue;
            if (line.length > maxFrame) {
                this.#log(`dropped oversized frame (${line.length} bytes)`);
                continue;
            }
            this.#onFrame(line);
        }
    }

    #onFrame(line: string): void {
        let frame: Record<string, unknown>;
        try {
            frame = obj(JSON.parse(line));
        } catch {
            this.#log('dropped non-JSON frame');
            return;
        }
        const id = frame.id;
        // 响应帧：{"id","result"} | {"id","error"}
        if (id !== undefined && frame.method === undefined) {
            const key = String(id);
            const pending = this.#pending.get(key);
            if (pending === undefined) return;
            this.#pending.delete(key);
            clearTimeout(pending.timer);
            if (this.#state === 'starting') this.#state = 'ready';
            if (frame.error !== undefined) pending.reject(errorOfFrame(frame));
            else pending.resolve(frame.result);
            return;
        }
        // 服务端反向请求：{"id":"server-N","method",...}——先应答再分派，别让它等。
        if (id !== undefined && frame.method !== undefined) {
            const method = str(frame.method);
            const child = this.#child;
            let answered = false;
            const interaction: ZcodeInteraction = {
                id: String(id),
                method,
                params: obj(frame.params),
                respond: result => {
                    if (child === null || child !== this.#child || this.#stopping)
                        throw new ZcodeProtocolError('ZCODE_PROCESS_EXITED', 'interaction belongs to an exited app-server');
                    if (answered) return;
                    answered = true;
                    child.stdin?.write(`${JSON.stringify({ id, result })}\n`);
                },
            };
            if (AUTO_ANSWER_METHODS.has(method)) {
                interaction.respond(RUNTIME_PREFERENCES);
                return;
            }
            for (const listener of this.#interactionListeners) listener(interaction);
            return;
        }
        // 事件推送：{"method",...}
        if (frame.method !== undefined) {
            const push: ZcodePush = { method: str(frame.method), params: obj(frame.params) };
            for (const listener of this.#pushListeners) listener(push);
        }
    }

    #rejectAll(error: ZcodeProtocolError): void {
        for (const [key, pending] of this.#pending) {
            this.#pending.delete(key);
            clearTimeout(pending.timer);
            pending.reject(error);
        }
    }
}
