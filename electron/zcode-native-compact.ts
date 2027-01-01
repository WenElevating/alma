/**
 * ZCode 原生压缩（`session/compact`）接入层。
 *
 * 原则：
 * - 只在 ZCode ACP 会话上进行；直接调用桥的扩展方法 `_alma/zcode/compact`，
 *   由底层 ZCode app-server 执行它自己的压缩（与 ZCode 自动压缩同一套逻辑）。
 * - 不更换底层 ZCode `sessionId`：因此写入的指示行标 `compactionNative: true`、
 *   不带 `compactionSummary`，并排除在 `compactionMark` 之外——ACP 会话管理器
 *   不会把已原地压缩的 ZCode 会话误杀掉重建。
 * - 无任何活跃桥时，若知道底层 ZCode `sessionId`，临时拉起一个桥进程 `session/load`
 *   挂载原 ZCode 会话执行原生压缩，完成后关闭该临时桥，不污染用户正在用的会话。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { resolveZcodeAcpScript } from './acp-launch';

export interface ZcodeNativeCompactOutcome {
    attempted: boolean;
    ok: boolean;
    state?: 'compacted' | 'skipped' | 'failed' | 'unsupported';
    code?: string;
    message?: string;
    preTokens?: number;
    postTokens?: number;
    summary?: string;
}

/**
 * How long one native compaction may take, on every path that waits for one:
 * the live bridges here, the temporary bridge, and the Go host's `ext` relay
 * (acphost/node.go). A compaction summarises a full context and can run for
 * minutes; past this the caller gives up and says so.
 */
export const ZCODE_NATIVE_COMPACT_TIMEOUT_MS = 10 * 60_000;

/** Whether a thread runs on the ZCode ACP agent: its model, or the binding it saved. */
export function isZcodeAcpThread(thread: { model?: string | null; metadata?: unknown } | null | undefined): boolean {
    if (!thread) return false;
    const providerOf = (model: string | null | undefined) => model?.split(':')[0];
    const binding = (thread.metadata as { agentBinding?: { providerId?: unknown } } | undefined)?.agentBinding;
    return providerOf(thread.model) === 'zcode-acp' || binding?.providerId === 'zcode-acp';
}

interface BridgeHostOptions {
    zcodeEntry: string;
    cwd: string;
    sessionId: string;
    env?: Record<string, string>;
    timeoutMs?: number;
}

/** 临时挂载指定 ZCode 会话并执行原生压缩（用于没有活跃桥持有该会话的情况）。 */
export async function runZcodeCompactViaTempBridge(options: BridgeHostOptions): Promise<ZcodeNativeCompactOutcome> {
    const script = resolveZcodeAcpScript();
    if (!script || !fs.existsSync(script) || !fs.existsSync(options.zcodeEntry)) {
        return { attempted: false, ok: false, code: 'bridge_missing', message: 'ZCode bridge or CLI entry missing' };
    }
    const timeoutMs = options.timeoutMs ?? ZCODE_NATIVE_COMPACT_TIMEOUT_MS;
    return new Promise(resolve => {
        let settled = false;
        let dispatched = false;
        let child: ReturnType<typeof import('node:child_process').spawn>;
        try {
            child = spawn(process.execPath, [script], {
                cwd: options.cwd,
                env: {
                    ...process.env,
                    ...options.env,
                    ZCODE_BIN: options.zcodeEntry,
                    ZCODE_WORKSPACE_ROOT: options.cwd,
                },
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true,
            });
        } catch (error) {
            resolve({ attempted: false, ok: false, code: 'spawn_failed', message: error instanceof Error ? error.message : String(error) });
            return;
        }
        let killedTree = false;
        const killChildTree = () => {
            if (killedTree || child.exitCode !== null) return;
            killedTree = true;
            // child.kill() 只杀桥进程，桥拉起的 ZCode app-server 会变成孤儿进程；Windows 上用 taskkill /T 清理整棵临时进程树。
            if (process.platform === 'win32' && child.pid) {
                try {
                    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
                    killer.on('error', () => {
                        try {
                            child.kill('SIGKILL');
                        } catch {
                            /* ignore */
                        }
                    });
                    return;
                } catch {
                    /* fall through */
                }
            }
            try {
                child.kill();
            } catch {
                /* ignore */
            }
        };
        const closeGracefully = () => {
            // 先关闭桥 stdin 触发桥自身 shutdown → server.close()（会主动杀掉它的 app-server 子进程），
            // 再给 3s 兜底强杀进程树，确保临时 app-server 绝不残留。
            try {
                child.stdin?.end();
            } catch {
                /* ignore */
            }
            const grace = setTimeout(killChildTree, 3000);
            grace.unref?.();
            child.once('exit', () => clearTimeout(grace));
        };
        const finish = (outcome: ZcodeNativeCompactOutcome) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            closeGracefully();
            resolve(outcome);
        };
        const timer = setTimeout(() => {
            finish({ attempted: dispatched, ok: false, state: 'failed', code: 'timeout', message: dispatched ? 'session/compact timed out' : 'Bridge startup timed out' });
        }, timeoutMs);
        timer.unref?.();

        let seq = 1;
        const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
        const rl = createInterface({ input: child.stdout! });
        rl.on('line', line => {
            let frame: { id?: number; method?: string; result?: unknown; error?: { message?: string } };
            try {
                frame = JSON.parse(line);
            } catch {
                return;
            }
            if (frame.method === 'session/request_permission') {
                child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { outcome: { outcome: 'cancelled' } } }) + '\n');
                return;
            }
            if (frame.id !== undefined && pending.has(frame.id)) {
                const p = pending.get(frame.id)!;
                pending.delete(frame.id);
                if (frame.error) p.reject(new Error(frame.error.message || 'bridge error'));
                else p.resolve(frame.result);
            }
        });
        child.on('error', error => finish({ attempted: false, ok: false, code: 'spawn_error', message: error.message }));
        child.on('exit', code => {
            if (!settled) finish({ attempted: dispatched, ok: false, code: dispatched ? 'outcome_unknown' : 'bridge_exit', message: `bridge exited (${code})` });
        });

        const call = (method: string, params: Record<string, unknown>) =>
            new Promise<unknown>((res, rej) => {
                const id = seq++;
                pending.set(id, { resolve: res, reject: rej });
                child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
            });

        (async () => {
            try {
                await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } });
                await call('session/load', { sessionId: options.sessionId, cwd: options.cwd, mcpServers: [] });
                dispatched = true;
                const raw = (await call('_alma/zcode/compact', { sessionId: options.sessionId })) as Record<string, unknown>;
                if (!raw || typeof raw.ok !== 'boolean' || (raw.ok && raw.state !== 'compacted' && raw.state !== 'skipped')) {
                    finish({ attempted: true, ok: false, code: 'outcome_unknown', message: 'Invalid compact response' });
                    return;
                }
                finish({
                    attempted: true,
                    ok: raw.ok === true,
                    ...(raw.state ? { state: raw.state as ZcodeNativeCompactOutcome['state'] } : {}),
                    ...(raw.code ? { code: String(raw.code) } : {}),
                    ...(raw.message ? { message: String(raw.message) } : {}),
                    ...(raw.error ? { message: String(raw.error) } : {}),
                    ...(typeof raw.preTokens === 'number' ? { preTokens: raw.preTokens } : {}),
                    ...(typeof raw.postTokens === 'number' ? { postTokens: raw.postTokens } : {}),
                    ...(typeof raw.summary === 'string' ? { summary: raw.summary } : {}),
                });
            } catch (error) {
                finish({ attempted: dispatched, ok: false, state: 'failed', code: dispatched ? 'outcome_unknown' : 'load_failed', message: error instanceof Error ? error.message : String(error) });
            }
        })();
    });
}

export interface LiveExtCallers {
    goExt?: (threadId: string, method: string, params: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
    nodeExt?: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
    tempCompact?: (opts: BridgeHostOptions) => Promise<ZcodeNativeCompactOutcome>;
    resolveZcodeEntry?: () => string | undefined;
    env?: Record<string, string>;
}

/** 桥不支持扩展方法（旧桥抛 -32601 / method not found）时返回 true；这类失败说明压缩根本没开始，可安全回退。 */
function isMethodUnsupported(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /method not found|-32601/iu.test(msg);
}

/** Older bridges surface a waiter timeout as an ordinary failed RPC, even after acceptance. */
function classifyCompactOutcome(outcome: ZcodeNativeCompactOutcome): ZcodeNativeCompactOutcome {
    if (outcome.attempted && !outcome.ok && outcome.code === 'failed' && /\b(?:timed out|timeout|deadline exceeded)\b/iu.test(outcome.message ?? '')) {
        return { ...outcome, code: 'outcome_unknown' };
    }
    return outcome;
}

/** A promise that gives up after ms: the work goes on unseen where it runs; the caller stops waiting. */
function givesUpAfter<T>(ms: number, work: Promise<T>, onTimeout: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => resolve(onTimeout()), ms);
        timer.unref?.();
        work.then(
            value => {
                clearTimeout(timer);
                resolve(value);
            },
            error => {
                clearTimeout(timer);
                reject(error);
            }
        );
    });
}

/**
 * 依次尝试 Node 常驻桥、Go 常驻桥、临时只挂载桥，执行 ZCode 原生压缩。
 *
 * 并发安全约束：一旦常驻桥已经受理了这次 RPC（不是「找不到会话/不支持该方法」），
 * 即使它返回业务失败或超时，也绝不能退回去另起一个临时桥去 `session/load` 压同一个 ZCode session——
 * 两个 app-server 进程并发写同一个 session 会造成 DB/rollout 损坏。
 */
export async function runZcodeNativeCompact(
    input: { threadId: string; zcodeSessionId?: string; cwd?: string; instructions?: string },
    callers: LiveExtCallers,
    timeoutMs = ZCODE_NATIVE_COMPACT_TIMEOUT_MS
): Promise<ZcodeNativeCompactOutcome> {
    const params: Record<string, unknown> = { sessionId: input.zcodeSessionId ?? '' };
    if (input.instructions) params.instructions = input.instructions;

    const unwrap = (value: unknown): ZcodeNativeCompactOutcome | undefined => {
        if (!value || typeof value !== 'object') return undefined;
        const v = value as Record<string, unknown>;
        if (v.ok === true) {
            if (v.state !== undefined && v.state !== 'compacted' && v.state !== 'skipped') return undefined;
            return {
                attempted: true,
                ok: true,
                ...(v.state ? { state: v.state as ZcodeNativeCompactOutcome['state'] } : { state: 'compacted' }),
                ...(typeof v.preTokens === 'number' ? { preTokens: v.preTokens } : {}),
                ...(typeof v.postTokens === 'number' ? { postTokens: v.postTokens } : {}),
                ...(typeof v.summary === 'string' ? { summary: v.summary } : {}),
            };
        }
        const code = typeof v.code === 'string' ? v.code : undefined;
        if (code === 'busy' || v.state === 'skipped') {
            return {
                attempted: true,
                ok: false,
                ...(v.state === 'skipped' ? { state: 'skipped' as const } : {}),
                ...(code ? { code } : {}),
                message: typeof v.message === 'string' ? v.message : (code ?? 'busy'),
            };
        }
        if (code === 'unsupported' || code === 'session_not_found') {
            return { attempted: false, ok: false, code: code ?? 'session_not_found' };
        }
        if (code === 'failed' || typeof v.error === 'string' || typeof v.message === 'string') {
            return {
                attempted: true,
                ok: false,
                state: 'failed',
                ...(code ? { code } : {}),
                message: String(v.error ?? v.message),
            };
        }
        return undefined;
    };

    const tryLive = async (
        label: 'node' | 'go',
        fn: () => Promise<Record<string, unknown> | undefined>
    ): Promise<{ outcome?: ZcodeNativeCompactOutcome; fallThrough: boolean }> => {
        try {
            // Bounded like the temporary bridge: a bridge that never answers is a failure, not a wait.
            const raw = await givesUpAfter(timeoutMs, fn(), () => ({ ok: false, code: 'timeout', error: 'session/compact timed out' }));
            // Go ServeNode 返回 {found: false} 表示 Go 侧没有持有该会话：可以安全尝试下一级。
            if (raw === undefined || raw.found === false) return { fallThrough: true };
            // Go ServeNode 返回 {found: true, result: ...}：拆出内部 result。
            const payload = raw && raw.found === true && raw.result !== undefined ? raw.result : raw;
            // 结构化 ok/failed 字段直接识别；Go LiveExtMethod 把 ACP RPC 异常包装成 {error: "..."}。
            if (
                payload &&
                typeof payload === 'object' &&
                'error' in payload &&
                typeof (payload as Record<string, unknown>).error === 'string' &&
                !('code' in payload) &&
                !('ok' in payload)
            ) {
                throw new Error(String((payload as Record<string, unknown>).error));
            }
            const mapped = unwrap(payload);
            if (mapped && mapped.attempted) return { outcome: classifyCompactOutcome(mapped), fallThrough: false };
            if (mapped) {
                // 常驻桥已受理但执行失败：不另起临时桥抢同一 ZCode 会话。
                return { outcome: { ...mapped, code: mapped.code ?? `${label}_failed` }, fallThrough: false };
            }
            return { outcome: { attempted: true, ok: false, code: 'outcome_unknown' }, fallThrough: false };
        } catch (error) {
            if (isMethodUnsupported(error)) return { fallThrough: true };
            return {
                outcome: {
                    attempted: true,
                    ok: false,
                    state: 'failed',
                    code: 'outcome_unknown',
                    message: error instanceof Error ? error.message : String(error),
                },
                fallThrough: false,
            };
        }
    };

    if (callers.nodeExt) {
        const r = await tryLive('node', () => callers.nodeExt!('_alma/zcode/compact', params));
        if (r.outcome) return r.outcome;
    }
    if (callers.goExt) {
        const r = await tryLive('go', () => callers.goExt!(input.threadId, '_alma/zcode/compact', params));
        if (r.outcome) return r.outcome;
    }
    if (input.zcodeSessionId && input.cwd && callers.resolveZcodeEntry) {
        const entry = callers.resolveZcodeEntry();
        if (entry && fs.existsSync(entry)) {
            const fn = callers.tempCompact ?? runZcodeCompactViaTempBridge;
            return classifyCompactOutcome(await fn({ zcodeEntry: entry, cwd: input.cwd, sessionId: input.zcodeSessionId, timeoutMs, ...(callers.env ? { env: callers.env } : {}) }));
        }
    }
    return { attempted: false, ok: false, code: 'unavailable', message: 'No live ZCode bridge for this session' };
}

/** Resolve the ZCode CLI entry (`zcode.cjs`): the provider's `ZCODE_BIN`, else the desktop app's standard install. */
export function resolveZcodeCliEntry(env: Partial<NodeJS.ProcessEnv> = process.env): string | undefined {
    const fromEnv = env.ZCODE_BIN?.trim();
    if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
    const candidates = [
        env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs') : '',
        process.platform === 'darwin' ? '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs' : '',
    ].filter(Boolean);
    for (const c of candidates) if (fs.existsSync(c)) return c;
    return undefined;
}

export function zcodeNativeCompactMarker(): string {
    return `zcode-native-${randomUUID().slice(0, 8)}`;
}
