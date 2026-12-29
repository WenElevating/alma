// ZCode app-server 的内存桩：不用真进程就能测 ndjson 分帧、请求关联、
// 反向请求应答与重启语义。形状对齐 process.ts 对 ChildProcess 的最小依赖面。
// 每次"spawn"产出全新的一套流——真实场景里新进程不会继承旧进程的管道，
// 桩照此办理，避免旧监听器把帧处理两遍。
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';

export interface FakeZcodeRequest {
    id?: string;
    method?: string;
    params?: Record<string, unknown>;
    result?: unknown;
}

/** 当前活着的那个"进程"的流；restart 后由 child() 换新。 */
interface FakeStreams {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    events: EventEmitter;
}

export class FakeZcodeHost {
    /** 适配器写进来的每一行（请求与应答都算，跨重启累计）。 */
    readonly received: FakeZcodeRequest[] = [];
    readonly kills: (string | undefined)[] = [];
    /** 自动应答器：返回非 undefined 就立即按 result 应答（列表等幂查询用）。 */
    responder: ((frame: FakeZcodeRequest) => unknown) | null = null;
    /** 定型应答：自定义 responder 不接的方法里，这些幂等调用给默认结果。 */
    readonly defaultResponses: Record<string, unknown> = {
        'session/list': { sessions: [] },
        'session/resume': {},
        'session/subscribe': {},
        'session/create': { session: { sessionId: 'new-1' } },
        // 幂等 setter：测试不关心时应答空对象，别让网关悬挂。
        'session/setModel': {},
        'session/setMode': {},
        // 回合结束后的后台任务快照：缺省没有运行中的后台任务。
        'session/read': { projection: { backgroundJobs: [] } },
    };
    #current: FakeStreams | null = null;
    #anyRequest = new EventEmitter(); // 任意一次请求到达（waitFor 用）
    #serverIdCounter = 0;

    /** 返回一个新的"子进程"；同时把它设为当前进程。 */
    child() {
        const streams: FakeStreams = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), events: new EventEmitter() };
        streams.stdin.setEncoding('utf8');
        let buffer = '';
        streams.stdin.on('data', (chunk: string) => {
            buffer += chunk;
            for (;;) {
                const idx = buffer.indexOf('\n');
                if (idx < 0) return;
                const line = buffer.slice(0, idx).trim();
                buffer = buffer.slice(idx + 1);
                if (line === '') continue;
                const frame = JSON.parse(line) as FakeZcodeRequest;
                this.received.push(frame);
                this.#anyRequest.emit('request', frame);
                if (frame.id !== undefined) {
                    const result = this.responder?.(frame) ?? (frame.method !== undefined ? this.defaultResponses[frame.method] : undefined);
                    if (result !== undefined) this.respond(frame.id, result);
                }
            }
        });
        this.#current = streams;
        // 退出状态是"当前进程"的局部量：getter 闭包取值，箭头函数捕获实例（不 this 别名）。
        let exitCode: number | null = null;
        return Object.assign(streams.events, {
            stdin: streams.stdin,
            stdout: streams.stdout,
            stderr: streams.stderr,
            kill: (signal?: string): boolean => {
                this.kills.push(signal);
                exitCode = 0;
                streams.events.emit('exit');
                return true;
            },
            get exitCode() {
                return exitCode;
            },
            get signalCode() {
                return null;
            },
        });
    }

    get #out(): PassThrough {
        return this.#current!.stdout;
    }

    /** 应答一个客户端请求。 */
    respond(id: string, result: unknown): void {
        this.#out.write(`${JSON.stringify({ id, result })}\n`);
    }
    /** 以错误应答一个客户端请求。 */
    respondError(id: string, code: string, message: string, dataMessage?: string): void {
        this.#out.write(`${JSON.stringify({ id, error: { code, message, ...(dataMessage === undefined ? {} : { data: { message: dataMessage } }) } })}\n`);
    }
    /** 推一条事件帧（无 id）。 */
    push(method: string, params: Record<string, unknown>): void {
        this.#out.write(`${JSON.stringify({ method, params })}\n`);
    }
    /** 发一个服务端反向请求；返回它的 id。 */
    serverRequest(method: string, params: Record<string, unknown> = {}): string {
        this.#serverIdCounter += 1;
        const id = `server-${this.#serverIdCounter}`;
        this.#out.write(`${JSON.stringify({ id, method, params })}\n`);
        return id;
    }
    /** 模拟进程异常退出（kill() 触发的正常退出不在这里）。 */
    exit(): void {
        this.#current?.events.emit('exit');
    }
    /** 直接往当前进程的 stdout 写原始字节（测坏帧用）。 */
    writeRaw(text: string): void {
        this.#out.write(text);
    }
    /** 最近一条客户端请求。 */
    lastRequest(): FakeZcodeRequest {
        return this.received.at(-1)!;
    }
    /** 等到适配器发来一个匹配谓词的请求/应答（测试里避免 sleep 竞态）。 */
    async waitFor(predicate: (frame: FakeZcodeRequest) => boolean, timeoutMs = 5000): Promise<FakeZcodeRequest> {
        const hit = this.received.find(predicate);
        if (hit !== undefined) return hit;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#anyRequest.off('request', onRequest);
                reject(new Error('waitFor timeout'));
            }, timeoutMs);
            const onRequest = (frame: FakeZcodeRequest) => {
                if (!predicate(frame)) return;
                clearTimeout(timer);
                this.#anyRequest.off('request', onRequest);
                resolve(frame);
            };
            this.#anyRequest.on('request', onRequest);
        });
    }
}

/** 产出一个 spawn 替身：每次"spawn"都接到同一个 host（桩内部换新流）。 */
export function fakeSpawnFactory(host: FakeZcodeHost): (exec: string, args: string[], options: unknown) => never {
    return () => host.child() as never;
}
