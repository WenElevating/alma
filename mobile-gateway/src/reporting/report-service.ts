// 报告上报的协议语义层：阶段分发、幂等、错误归类与一条人看得懂的收据。
//
// 这里**不碰文件系统**（`reporting/ports.ts` 的端口负责），也**不做形状校验**
// （`mobile-protocol/log.ts` 的 `parseLogReportArgs` 在边界上已经做过）。因此这个文件
// 只有一个职责：把四个阶段翻译成存储动作，并在两端日志里留下可追溯的一句话。
import type {
    AuthenticatedDeviceContext,
    LogReportAbortResult,
    LogReportArgs,
    LogReportBeginResult,
    LogReportChunkResult,
    LogReportCommitResult,
} from '../../protocol/src/index.ts';
import { LOG_REPORT_MAX_BYTES, LOG_REPORT_MAX_CHUNK_BYTES } from '../../protocol/src/index.ts';
import type { LogHub } from '../diagnostics/log-hub.ts';
import type { HostLogSource, LogReportStore, ReportAppendix } from './ports.ts';

/** 宿主那一半的字节上限：报告总上限的一半，避免宿主日志把手机那份挤没。 */
const HOST_LOG_MAX_BYTES = Math.floor(LOG_REPORT_MAX_BYTES / 2);

export interface LogReportServiceOptions {
    /** 宿主日志中枢；省略即不记录（测试与最小装配用）。 */
    logs?: LogHub;
    /** 宿主日志尾部来源；省略时报告只有手机那一半。 */
    hostLogs?: HostLogSource;
    /** 时钟注入点（毫秒）；测试可固定窗口。 */
    now?: () => number;
}

/**
 * 一次上报可能落在四种回执上。
 *
 * 四种都回同一个方法（`logReport`），客户端按自己发出的 `phase` 取对应形状——
 * 这样白名单只多一项，而分片语义天然聚在一处。
 */
export class LogReportService {
    readonly #store: LogReportStore;
    readonly #logs: LogHub | undefined;
    readonly #hostLogs: HostLogSource | undefined;
    readonly #now: () => number;

    /** Reuses the existing store while retaining trusted device identity through every report phase. */
    constructor(store: LogReportStore, options: LogReportServiceOptions = {}) {
        this.#store = store;
        this.#logs = options.logs;
        this.#hostLogs = options.hostLogs;
        this.#now = options.now ?? Date.now;
    }

    /**
     * 处理一次上报阶段。
     *
     * @param context - 已认证设备上下文；设备身份用于报告归属校验及日志关联。
     * @param args - 已通过 `parseLogReportArgs` 校验的请求。
     */
    async report(
        context: AuthenticatedDeviceContext,
        args: LogReportArgs
    ): Promise<LogReportBeginResult | LogReportChunkResult | LogReportCommitResult | LogReportAbortResult> {
        try {
            switch (args.phase) {
                case 'begin': {
                    const begun = await this.#store.begin(context.device_id, args.manifest);
                    const bytes = args.manifest.sections.reduce((sum, section) => sum + section.bytes, 0);
                    const chunks = args.manifest.sections.reduce((sum, section) => sum + section.chunks, 0);
                    this.#record('info', 'log.report.start', context, {
                        report_id: begun.report_id,
                        reason: args.manifest.reason,
                        sections: args.manifest.sections.map(section => section.name),
                        bytes,
                        chunks,
                        // 有已收分片说明这是续传：日志里区分「新报告」与「补片」，否则看不出重试代价。
                        resumed: begun.received.length,
                        truncated: args.manifest.truncated === true,
                    });
                    return { report_id: begun.report_id, max_chunk_bytes: LOG_REPORT_MAX_CHUNK_BYTES, received: begun.received };
                }
                case 'chunk': {
                    await this.#store.putChunk(context.device_id, args.report_id, {
                        section: args.section,
                        index: args.index,
                        sha256: args.sha256,
                        ...(args.text === undefined ? {} : { text: args.text }),
                        ...(args.base64 === undefined ? {} : { base64: args.base64 }),
                    });
                    return { received: args.index };
                }
                case 'commit': {
                    // 宿主那一半：按手机声明的窗口读自己的落盘日志。读不到就不带这段，
                    // 报告照样成立——"少一半"比"整份失败"有用得多。
                    const appendices: ReportAppendix[] = [];
                    const manifest = await this.#store.manifest(context.device_id, args.report_id);
                    const minutes = manifest.host_window_minutes;
                    if (minutes !== undefined && minutes > 0 && this.#hostLogs !== undefined) {
                        const since = this.#now() - minutes * 60_000;
                        const excerpt = await this.#hostLogs.read(since, HOST_LOG_MAX_BYTES).catch(() => null);
                        if (excerpt !== null && excerpt.bytes > 0) {
                            appendices.push({ name: 'host.log', content: Buffer.from(excerpt.text, 'utf8') });
                        }
                    }
                    const stored = await this.#store.commit(context.device_id, args.report_id, { appendices });
                    // 裁剪是"提交之后顺手做"的事：失败不能让已经落好的报告变成失败。
                    const pruned = await this.#store.prune().catch(() => ({ removed: 0, remaining: 0 }));
                    this.#record('info', 'log.report.received', context, {
                        report_id: stored.report_id,
                        bytes: stored.bytes,
                        sections: stored.sections,
                        written_to: stored.written_to,
                        pruned: pruned.removed,
                        host_log: appendices.length > 0,
                    });
                    return stored;
                }
                case 'abort': {
                    await this.#store.abort(context.device_id, args.report_id);
                    this.#record('info', 'log.report.failed', context, { report_id: args.report_id, aborted: true });
                    return { aborted: true };
                }
            }
        } catch (error) {
            this.#record('warn', 'log.report.failed', context, {
                phase: args.phase,
                code: error !== null && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : 'INTERNAL_ERROR',
                ...(args.phase === 'chunk' || args.phase === 'commit' || args.phase === 'abort' ? { report_id: args.report_id } : {}),
                ...(error instanceof Error && error.message !== '' ? { detail: error.message } : {}),
            });
            throw error;
        }
    }

    /** 启动时按保留策略清一次（插件装配调用；失败不影响启动）。 */
    async prune(): Promise<{ removed: number; remaining: number }> {
        return this.#store.prune();
    }

    #record(level: 'info' | 'warn', code: string, context: AuthenticatedDeviceContext, data: Record<string, unknown>): void {
        try {
            this.#logs?.record({ level, code, scope: 'report', context: { device_id: context.device_id }, data });
        } catch {
            // 记账失败绝不影响上报本身。
        }
    }
}
