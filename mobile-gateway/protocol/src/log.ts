/**
 * 诊断日志的线协议：手机与宿主共用一份记录模型。
 *
 * 字段名与语义的唯一真值在手机端 `apps/mobile/lib/log/log_entry.dart`，本文件是它的
 * TypeScript 镜像：`LogEntry` 的 JSON 形状、级别、上限与事件码都按 dart 侧对齐，
 * 落盘（JSONL）与 `logBundle` 回传用的是同一份形状。
 *
 * 纯数据与解析，不依赖 Node 内建，也不触碰宿主服务。
 *
 * @module mobile-protocol/log
 */

import { ProtocolError, fail } from './error.ts';
import { MAX_CONTROL_BYTES, byteLength, id, object } from './validation.ts';

/** 记录模型的 schema 版本；字段含义变化时递增。 */
export const LOG_SCHEMA_VERSION = 1;

/** 手机端声明该能力后才提供日志 RPC（wire minor ≥ 2）。 */
export const LOG_CAPABILITY = 'diagnostic-logs';

/** 与 dart 侧 `LogLimits` 一致的上限。 */
export const LOG_LIMITS = {
    maxDataBytes: 8 * 1024,
    maxStackBytes: 16 * 1024,
    maxLineBytes: 32 * 1024,
    maxCodeLength: 64,
    maxScopeLength: 64,
    previewChars: 512,
} as const;

/** 级别字面值，数值越大越严重。 */
export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** 级别 → 严重度（与 dart 侧 `LogLevel.severity` 一致）。 */
export const LOG_LEVEL_SEVERITY: Record<LogLevel, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5 };

/** 来源侧。 */
export type LogSide = 'mobile' | 'host';

/** 异常快照；`message` 与 `stack` 已脱敏并截断。 */
export interface LogError {
    name: string;
    message: string;
    code?: string;
    stack?: string;
}

/**
 * 一条日志记录。可选字段缺省即不出现（与 dart 侧 `toJson()` 的写法一致）。
 */
export interface LogEntry {
    v: number;
    seq: number;
    at: string;
    mono: number;
    side: LogSide;
    level: LogLevel;
    code: string;
    scope: string;
    trace_id?: string;
    span_id?: string;
    parent_span_id?: string;
    session_id?: string;
    command_id?: string;
    rpc_id?: string;
    device_id?: string;
    host_instance_id?: string;
    data?: Record<string, unknown>;
    error?: LogError;
    build?: Record<string, unknown>;
    dropped?: number;
}

/**
 * 事件码表：与 dart 侧 `log_codes.dart` 同名同值。
 *
 * 宿主侧实际产出 `host.log`、`rpc.served`、`log.sink.failed`、`log.dropped`；
 * 其余码由手机端产出，列在这里是为了 bundle 的两侧读取方共用一份真值。
 */
export const LOG_CODES = {
    appStart: 'app.start',
    appResume: 'app.resume',
    appPause: 'app.pause',
    appStop: 'app.stop',
    appError: 'app.error',
    appCrash: 'app.crash',
    linkState: 'link.state',
    linkDegraded: 'link.degraded',
    linkFlap: 'link.flap',
    linkRtt: 'link.rtt',
    authRefreshStart: 'auth.refresh.start',
    authRefreshOk: 'auth.refresh.ok',
    authRefreshFail: 'auth.refresh.fail',
    authUnauthorized: 'auth.unauthorized',
    rpcCall: 'rpc.call',
    rpcServed: 'rpc.served',
    rpcRetry: 'rpc.retry',
    rpcFail: 'rpc.fail',
    rpcSlow: 'rpc.slow',
    // 设备传输前端（HTTP 载体 / mux）自有的事件码：准入拒绝与旧流顶替都发生在
    // 请求作用域建立之前或之外，rpc.fail 挂不上关联字段，必须自带设备标识落盘。
    transportAdmissionRejected: 'transport.admission.rejected',
    transportStreamEvicted: 'transport.stream.evicted',
    syncSubscribe: 'sync.subscribe',
    syncBaselineReady: 'sync.baseline.ready',
    syncApply: 'sync.apply',
    syncApplyFailed: 'sync.apply.failed',
    syncGap: 'sync.gap',
    syncReset: 'sync.reset',
    syncAck: 'sync.ack',
    syncStall: 'sync.stall',
    syncThrottled: 'sync.throttled',
    syncHistoryPage: 'sync.history.page',
    /** Bounded mobile reading diagnostics, independent of sync progress and ACK. */
    historyOperationStarted: 'history.operation.started',
    historyOperationFinished: 'history.operation.finished',
    historyStageRecorded: 'history.stage.recorded',
    historyInvariantFailed: 'history.invariant.failed',
    syncLag: 'sync.lag',
    uiRoutePush: 'ui.route.push',
    uiRoutePop: 'ui.route.pop',
    uiActionSend: 'ui.action.send',
    uiActionInterrupt: 'ui.action.interrupt',
    uiActionPermissionSelect: 'ui.action.permission.select',
    uiActionModelSelect: 'ui.action.model.select',
    uiActionApprovalDecide: 'ui.action.approval.decide',
    uiActionExportLogs: 'ui.action.logs.export',
    settingsLoad: 'settings.load',
    settingsLoadFailed: 'settings.load.failed',
    settingsApply: 'settings.apply',
    settingsApplyFailed: 'settings.apply.failed',
    settingsReadbackMismatch: 'settings.readback.mismatch',
    msgSend: 'msg.send',
    msgAck: 'msg.ack',
    msgFail: 'msg.fail',
    approvalSeen: 'approval.seen',
    approvalDecide: 'approval.decide',
    approvalApplied: 'approval.applied',
    dbRead: 'db.read',
    dbWrite: 'db.write',
    dbError: 'db.error',
    perfFrame: 'perf.frame',
    perfSlow: 'perf.slow',
    logDropped: 'log.dropped',
    logSinkFailed: 'log.sink.failed',
    logUnregistered: 'log.code.unregistered',
    hostLog: 'host.log',
    // 更新分发（桌面即更新源）：插件侧一次清单/包请求的结局与拒绝原因。
    updateFeedManifest: 'update.feed.manifest',
    updateFeedApk: 'update.feed.apk',
    updateFeedRejected: 'update.feed.rejected',
    // 附件读取（手机按事件引用从桌面取图片字节）：一次读取的结局与拒绝原因。
    attachmentRead: 'attachment.read',
    attachmentRejected: 'attachment.rejected',
    /** 手机上传图片（wire minor 9）：只记设备/会话/字节/媒体类型/耗时，不记内容。 */
    attachmentUpload: 'attachment.upload',
    attachmentUploadRejected: 'attachment.upload.rejected',
    // 计划审阅（手机接到 plan-review 问答并作答）：发现卡片与决策结局。
    planQuestionSeen: 'plan.question.seen',
    planQuestionDecided: 'plan.question.decided',
    // 手机侧的更新来源选择与文件导入；码表与 dart 侧同名同值。
    updateSourceSelect: 'update.source.select',
    updatePick: 'update.pick',
    // 诊断报告上报（wire minor 15）：手机侧一次上报的开始/结局，宿主侧收到一份报告。
    // 只记编号、分区、字节与耗时，不记内容。
    logReportStart: 'log.report.start',
    logReportUploaded: 'log.report.uploaded',
    logReportFailed: 'log.report.failed',
    logReportReceived: 'log.report.received',
} as const;

/** 一个事件码。 */
export type LogCode = (typeof LOG_CODES)[keyof typeof LOG_CODES];

/** 级别是否达到阈值。 */
export function isLogLevelAtLeast(level: LogLevel, threshold: LogLevel): boolean {
    return LOG_LEVEL_SEVERITY[level] >= LOG_LEVEL_SEVERITY[threshold];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** 是否为合法级别字面值。 */
export function isLogLevel(value: unknown): value is LogLevel {
    return typeof value === 'string' && (LOG_LEVELS as readonly string[]).includes(value);
}

function isOptionalString(value: unknown): boolean {
    return value === undefined || isString(value);
}

function isLogError(value: unknown): value is LogError {
    return isRecord(value) && isString(value.name) && isString(value.message) && isOptionalString(value.code) && isOptionalString(value.stack);
}

/** 结构性守卫：`logTail`/`logBundle` 的入参与出参都在边界上过这一关。 */
export function isLogEntry(value: unknown): value is LogEntry {
    if (!isRecord(value)) return false;
    if (!isFiniteNumber(value.v) || !isFiniteNumber(value.seq) || !isFiniteNumber(value.mono)) return false;
    if (!isString(value.at) || Number.isNaN(Date.parse(value.at))) return false;
    if (value.side !== 'mobile' && value.side !== 'host') return false;
    if (!isLogLevel(value.level)) return false;
    if (!isString(value.code) || value.code.length === 0 || value.code.length > LOG_LIMITS.maxCodeLength) return false;
    if (!isString(value.scope) || value.scope.length === 0 || value.scope.length > LOG_LIMITS.maxScopeLength) return false;
    if (!isOptionalString(value.trace_id) || !isOptionalString(value.span_id) || !isOptionalString(value.parent_span_id)) return false;
    if (!isOptionalString(value.session_id) || !isOptionalString(value.command_id) || !isOptionalString(value.rpc_id)) return false;
    if (!isOptionalString(value.device_id) || !isOptionalString(value.host_instance_id)) return false;
    if (value.data !== undefined && !isRecord(value.data)) return false;
    if (value.build !== undefined && !isRecord(value.build)) return false;
    if (value.error !== undefined && !isLogError(value.error)) return false;
    return value.dropped === undefined || isFiniteNumber(value.dropped);
}

/** `logTail` 的单条上限：默认 200，硬上限 500。 */
export const LOG_TAIL_DEFAULT_MAX = 200;
export const LOG_TAIL_MAX = 500;

/** `logTail` 的入参。 */
export interface LogTailArgs {
    after_seq?: number;
    level?: LogLevel;
    trace_id?: string;
    session_id?: string;
    max?: number;
}

/**
 * 解析 `logTail` 入参。省略即无过滤；给出非法值属请求畸形。
 * @param value - 未受信任的请求体。
 */
export function parseLogTailArgs(value: unknown): LogTailArgs {
    const r = value === undefined || value === null ? {} : object(value);
    const args: LogTailArgs = {};
    if (r.after_seq !== undefined) {
        if (!isFiniteNumber(r.after_seq) || !Number.isSafeInteger(r.after_seq) || r.after_seq < 0) return fail('INVALID_REQUEST');
        args.after_seq = r.after_seq;
    }
    if (r.level !== undefined) {
        if (!isLogLevel(r.level)) return fail('INVALID_REQUEST');
        args.level = r.level;
    }
    if (r.trace_id !== undefined) args.trace_id = id(r.trace_id);
    if (r.session_id !== undefined) args.session_id = id(r.session_id);
    if (r.max !== undefined) {
        if (!isFiniteNumber(r.max) || !Number.isSafeInteger(r.max) || r.max < 1 || r.max > LOG_TAIL_MAX) return fail('INVALID_REQUEST');
        args.max = r.max;
    }
    return args;
}

/**
 * `logBundle` 请求里手机端自带的那一份。
 *
 * 请求体走设备 HTTP 载体，整体受 `MAX_CONTROL_BYTES`（256 KiB）约束；
 * 这里把手机端的条目预算压到 200 KiB，给信封与其它字段留余量。
 */
export interface LogBundleApp {
    entries: LogEntry[];
    build?: Record<string, unknown>;
    state?: Record<string, unknown>;
}

/** `logBundle` 入参。 */
export interface LogBundleArgs {
    app?: LogBundleApp;
}

/** 手机端自带条目的条数与字节预算。 */
export const LOG_BUNDLE_MAX_APP_ENTRIES = 2000;
export const LOG_BUNDLE_MAX_APP_BYTES = 200 * 1024;

/**
 * `logBundle` 响应的字节预算。
 *
 * 手机端把单次 RPC 响应限在 `maxWireFrameBytes`（256 KiB）以内，超出即判契约违例；
 * 这里留 64 KiB 余量给信封与其它字段，剩余全部用来装宿主条目。
 */
export const LOG_BUNDLE_RESPONSE_BUDGET = 192 * 1024;

/** `logBundle` 出参。 */
export interface LogBundleResult {
    bundle_id: string;
    written_to?: string;
    host_entries: LogEntry[];
    host_build: Record<string, unknown>;
    clock_probe?: unknown;
}

/**
 * 解析 `logBundle` 入参。
 * @param value - 未受信任的请求体。
 */
export function parseLogBundleArgs(value: unknown): LogBundleArgs {
    const r = value === undefined || value === null ? {} : object(value);
    if (r.app === undefined) return {};
    const app = object(r.app);
    const rawEntries = app.entries;
    if (!Array.isArray(rawEntries)) return fail('INVALID_REQUEST');
    if (rawEntries.length > LOG_BUNDLE_MAX_APP_ENTRIES) return fail('PAYLOAD_TOO_LARGE');
    if (app.build !== undefined && !isRecord(app.build)) return fail('INVALID_REQUEST');
    if (app.state !== undefined && !isRecord(app.state)) return fail('INVALID_REQUEST');
    const entries: LogEntry[] = [];
    for (const entry of rawEntries) {
        if (!isLogEntry(entry)) return fail('INVALID_REQUEST');
        if (entry.side !== 'mobile') return fail('INVALID_REQUEST');
        entries.push(entry);
    }
    const bundle: LogBundleApp = {
        entries,
        ...(app.build === undefined ? {} : { build: app.build }),
        ...(app.state === undefined ? {} : { state: app.state }),
    };
    let size: number;
    try {
        size = byteLength(JSON.stringify(bundle));
    } catch {
        return fail('INVALID_REQUEST');
    }
    if (size > LOG_BUNDLE_MAX_APP_BYTES) return fail('PAYLOAD_TOO_LARGE');
    return { app: bundle };
}

// ---------------------------------------------------------------------------
// 报告上报（wire minor 15）
//
// `logBundle` 是"一次请求换一次回包"：受控制帧 256 KiB 上限约束，只能带内存环里的
// 一小段，且宿主侧那份也只回 500 条。定位真机时序问题（例如"手机比桌面晚 5–10 秒"）
// 需要的是**连续时间线**——两端落盘 JSONL 的那一段，尺寸远超单帧上限。
//
// 因此报告拆成四个阶段，分片仍走同一条设备 RPC：复用鉴权、`mobileActions` 白名单、
// 超时预算与两端日志关联，不新增 HTTP 路由（少一个安全面）。一个动作 + phase 判别，
// 白名单只加一项；新 phase 是向后兼容的加法。
//
// 分片按**整行**切（`utf8` 段），拼起来就是合法 JSONL，人工也能读；二进制段走 `base64`。
// `sha256` 逐片校验，`idempotency_key` 保证断线重试不产生第二份报告。
// ---------------------------------------------------------------------------

/** 手机端声明该能力后才提供 `logReport`（wire minor ≥ 15）。 */
export const LOG_REPORT_CAPABILITY = 'log-report';

/** 报告 manifest 的 schema 版本；字段含义变化时递增。 */
export const LOG_REPORT_SCHEMA = 1;

/** 单片原始字节上限：控制帧 256 KiB，给 JSON 转义与信封留 2.6× 余量。 */
export const LOG_REPORT_MAX_CHUNK_BYTES = 96 * 1024;
/** 一份报告的原始字节上限（未压缩）。 */
export const LOG_REPORT_MAX_BYTES = 8 * 1024 * 1024;
/** 一份报告的分片总数上限。 */
export const LOG_REPORT_MAX_CHUNKS = 128;
/** 分区数量上限：够放 app/host/state 与将来的几类，且能一次在界面上列清。 */
export const LOG_REPORT_MAX_SECTIONS = 8;
/** 分区名的形状：同时是防路径穿越的第一道（宿主侧还会再做一次前缀校验）。 */
export const LOG_REPORT_SECTION_NAME = /^[a-z][a-z0-9._-]{0,63}$/;
/** 幂等键形状（客户端生成，例如 uuid）。 */
export const LOG_REPORT_IDEMPOTENCY = /^[A-Za-z0-9._:-]{8,128}$/;
/** 报告在宿主侧的保留策略：份数与总字节（宿主 store 与文档共用这份真值）。 */
export const LOG_REPORT_KEEP = 20;
export const LOG_REPORT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

/** 上报的起因；新起因是加法，老宿主原样存字符串。 */
export const LOG_REPORT_REASONS = ['manual', 'sync-lag', 'crash', 'update', 'other'] as const;
export type LogReportReason = (typeof LOG_REPORT_REASONS)[number];

/** 分区编码：`utf8` 是 JSONL 原文（按整行切），`base64` 给将来的二进制段。 */
export const LOG_REPORT_ENCODINGS = ['utf8', 'base64'] as const;
export type LogReportEncoding = (typeof LOG_REPORT_ENCODINGS)[number];

/** 一个分区在收到全部内容之前的自述；宿主据此校验分片数量与总字节。 */
export interface LogReportSection {
    name: string;
    encoding: LogReportEncoding;
    /** 原始字节数（`utf8` 为 UTF-8 字节，`base64` 为解码后字节）。 */
    bytes: number;
    /** 全文 sha256（小写 hex）：提交时宿主据此校验拼装结果。 */
    sha256: string;
    /** 该分区的分片数。 */
    chunks: number;
    /** `utf8` 段的行数（诊断信息，宿主播进 summary）。 */
    lines?: number;
}

/** 手机端构建身份；只要求这四个，其余键原样保留（版本/平台细节随包走）。 */
export interface LogReportApp {
    version: string;
    protocol: string;
    platform: string;
    debug: boolean;
    [key: string]: unknown;
}

/** 一份报告的自述。 */
export interface LogReportManifest {
    schema: number;
    idempotency_key: string;
    created_at: string;
    reason: LogReportReason;
    sections: LogReportSection[];
    app: LogReportApp;
    /** 同步层实时指标等结构化快照；不含会话正文。 */
    state?: Record<string, unknown>;
    /** 已施加的脱敏手段，例如 `deny-keys`、`content-keys`。 */
    redactions?: string[];
    /** 预算裁剪过（诚实优先于完整）。 */
    truncated?: boolean;
    /**
     * 让宿主在提交时自带一份同窗口的宿主日志（单位分钟，0 = 不要）。
     *
     * 宿主日志由宿主自己在 commit 阶段读落盘文件补进报告，而不是让手机去拉：
     * 手机只能拿到 `logBundle` 回传的 500 条，而那正是"看不见连续时间线"的老问题。
     * 这一段是**宿主贡献**，不计入手机声明的分区与字节预算。
     */
    host_window_minutes?: number;
}

/** `begin`：提交自述，换回 `report_id` 与已收分片（支持断点续传）。 */
export interface LogReportBegin {
    phase: 'begin';
    manifest: LogReportManifest;
}

/** `chunk`：一片内容。同一 index + 同一 sha 重复提交是幂等的。 */
export interface LogReportChunk {
    phase: 'chunk';
    report_id: string;
    section: string;
    index: number;
    sha256: string;
    /** `utf8` 段的整行内容（最多一整行由客户端保证）。 */
    text?: string;
    /** `base64` 段的编码内容。 */
    base64?: string;
}

/** `commit`：要求宿主拼装、校验、落盘并裁剪旧报告。 */
export interface LogReportCommit {
    phase: 'commit';
    report_id: string;
}

/** `abort`：放弃这次上报，宿主删除半成品。 */
export interface LogReportAbort {
    phase: 'abort';
    report_id: string;
}

/** `logReport` 入参。 */
export type LogReportArgs = LogReportBegin | LogReportChunk | LogReportCommit | LogReportAbort;

/** 已收到的分片坐标（断点续传按它补缺）。 */
export interface LogReportChunkRef {
    section: string;
    index: number;
}

/** `begin` 的回执：已收到的分片让重连只补缺的那几片。 */
export interface LogReportBeginResult {
    report_id: string;
    max_chunk_bytes: number;
    received: LogReportChunkRef[];
}

/** `chunk` 的回执。 */
export interface LogReportChunkResult {
    received: number;
}

/** `commit` 的回执：落到桌面的绝对路径、总字节与各分区字节。 */
export interface LogReportCommitResult {
    report_id: string;
    written_to: string;
    bytes: number;
    sections: { name: string; bytes: number }[];
}

/** `abort` 的回执。 */
export interface LogReportAbortResult {
    aborted: boolean;
}

const HEX_SHA256 = /^[a-f0-9]{64}$/;

/**
 * 报告解析的失败：码永远是 `INVALID_REQUEST`，但**带上字段名**。
 *
 * `wire()` 只把 code 发给手机（消息体在传输层被丢掉），所以这些文字唯一的去处是
 * 宿主日志——真出问题时，那一行就是"到底哪个字段不对"的全部线索。第一版没有它，
 * 一次 `manifest.app.version` 缺失只能看到光秃秃的 INVALID_REQUEST。
 */
const invalid = (field: string): never => {
    throw new ProtocolError('INVALID_REQUEST', `manifest 字段不合法：${field}`);
};

function isCount(value: unknown, max: number): value is number {
    return isFiniteNumber(value) && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function parseReportSection(value: unknown): LogReportSection {
    const r = object(value);
    if (typeof r.name !== 'string' || !LOG_REPORT_SECTION_NAME.test(r.name)) return invalid('sections[].name');
    if (!isString(r.encoding) || !(LOG_REPORT_ENCODINGS as readonly string[]).includes(r.encoding)) return invalid('sections[].encoding');
    // 形状错是 INVALID_REQUEST，超预算是 PAYLOAD_TOO_LARGE —— 两条错误码给客户端
    // 的是两种下一步：前者是编程错误（别重试），后者是"按预算重打包再发"。
    if (!isFiniteNumber(r.bytes) || !Number.isSafeInteger(r.bytes) || r.bytes < 0) return invalid('sections[].bytes');
    if (r.bytes > LOG_REPORT_MAX_BYTES) return fail('PAYLOAD_TOO_LARGE');
    if (typeof r.sha256 !== 'string' || !HEX_SHA256.test(r.sha256)) return invalid('sections[].sha256');
    if (!isFiniteNumber(r.chunks) || !Number.isSafeInteger(r.chunks) || r.chunks < 1) return invalid('sections[].chunks');
    if (r.chunks > LOG_REPORT_MAX_CHUNKS) return fail('PAYLOAD_TOO_LARGE');
    if (r.lines !== undefined && !isCount(r.lines, Number.MAX_SAFE_INTEGER)) return invalid('sections[].lines');
    return {
        name: r.name,
        encoding: r.encoding as LogReportEncoding,
        bytes: r.bytes,
        sha256: r.sha256,
        chunks: r.chunks,
        ...(r.lines === undefined ? {} : { lines: r.lines as number }),
    };
}

function parseReportApp(value: unknown): LogReportApp {
    const r = object(value);
    if (!isString(r.version) || r.version.length === 0 || r.version.length > 64) return invalid('app.version');
    if (!isString(r.protocol) || r.protocol.length === 0 || r.protocol.length > 64) return invalid('app.protocol');
    if (!isString(r.platform) || r.platform.length === 0 || r.platform.length > 64) return invalid('app.platform');
    if (typeof r.debug !== 'boolean') return invalid('app.debug');
    return r as LogReportApp;
}

function parseReportManifest(value: unknown): LogReportManifest {
    const r = object(value);
    if (r.schema !== LOG_REPORT_SCHEMA) return invalid('schema');
    if (typeof r.idempotency_key !== 'string' || !LOG_REPORT_IDEMPOTENCY.test(r.idempotency_key)) return invalid('idempotency_key');
    if (typeof r.created_at !== 'string' || Number.isNaN(Date.parse(r.created_at))) return invalid('created_at');
    if (!isString(r.reason) || !(LOG_REPORT_REASONS as readonly string[]).includes(r.reason)) return invalid('reason');
    if (!Array.isArray(r.sections) || r.sections.length === 0) return invalid('sections');
    if (r.sections.length > LOG_REPORT_MAX_SECTIONS) return fail('PAYLOAD_TOO_LARGE');
    const sections = r.sections.map(parseReportSection);
    const names = new Set(sections.map(section => section.name));
    if (names.size !== sections.length) return invalid('sections[].name 重复');
    let bytes = 0;
    let chunks = 0;
    for (const section of sections) {
        bytes += section.bytes;
        chunks += section.chunks;
    }
    if (bytes > LOG_REPORT_MAX_BYTES) return fail('PAYLOAD_TOO_LARGE');
    if (chunks > LOG_REPORT_MAX_CHUNKS) return fail('PAYLOAD_TOO_LARGE');
    if (r.state !== undefined && !isRecord(r.state)) return invalid('state');
    if (r.redactions !== undefined) {
        if (!Array.isArray(r.redactions) || r.redactions.length > 16) return invalid('redactions');
        for (const item of r.redactions) {
            if (typeof item !== 'string' || item.length === 0 || item.length > 64) return invalid('redactions[]');
        }
    }
    if (r.truncated !== undefined && typeof r.truncated !== 'boolean') return invalid('truncated');
    if (r.host_window_minutes !== undefined && !isCount(r.host_window_minutes, 120)) return invalid('host_window_minutes');
    return {
        schema: LOG_REPORT_SCHEMA,
        idempotency_key: r.idempotency_key,
        created_at: r.created_at,
        reason: r.reason as LogReportReason,
        sections,
        app: parseReportApp(r.app),
        ...(r.state === undefined ? {} : { state: r.state }),
        ...(r.redactions === undefined ? {} : { redactions: r.redactions as string[] }),
        ...(r.truncated === undefined ? {} : { truncated: r.truncated }),
        ...(r.host_window_minutes === undefined ? {} : { host_window_minutes: r.host_window_minutes as number }),
    };
}

/**
 * 解析 `logReport` 入参（四个 phase 共用一道总预算）。
 *
 * 形状错误一律 `INVALID_REQUEST`，超预算一律 `PAYLOAD_TOO_LARGE`——与
 * `parseRequest` 的既有约定一致，客户端按错误码分流文案即可。
 *
 * @param value - 未受信任的请求体。
 */
export function parseLogReportArgs(value: unknown): LogReportArgs {
    let json: string;
    try {
        json = JSON.stringify(value);
    } catch {
        return fail('INVALID_REQUEST');
    }
    if (json === undefined) return fail('INVALID_REQUEST');
    if (byteLength(json) > MAX_CONTROL_BYTES) return fail('PAYLOAD_TOO_LARGE');
    const r = object(value);
    if (r.phase === 'begin') return { phase: 'begin', manifest: parseReportManifest(r.manifest) };
    if (r.phase === 'chunk') {
        const report_id = id(r.report_id);
        if (typeof r.section !== 'string' || !LOG_REPORT_SECTION_NAME.test(r.section)) return fail('INVALID_REQUEST');
        if (typeof r.sha256 !== 'string' || !HEX_SHA256.test(r.sha256)) return fail('INVALID_REQUEST');
        if (!isCount(r.index, LOG_REPORT_MAX_CHUNKS - 1)) return fail('INVALID_REQUEST');
        const hasText = r.text !== undefined;
        const hasBase64 = r.base64 !== undefined;
        if (hasText === hasBase64) return fail('INVALID_REQUEST');
        if (hasText) {
            if (!isString(r.text)) return fail('INVALID_REQUEST');
            const bytes = byteLength(r.text);
            if (bytes > LOG_REPORT_MAX_CHUNK_BYTES) return fail('PAYLOAD_TOO_LARGE');
            return { phase: 'chunk', report_id, section: r.section, index: r.index, sha256: r.sha256, text: r.text };
        }
        if (!isString(r.base64)) return fail('INVALID_REQUEST');
        // 解码后大小 = 去 padding 后 3/4；按上界判，避免先解码再校验。
        const encoded = r.base64;
        const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
        const decoded = Math.floor((encoded.length / 4) * 3) - padding;
        if (decoded < 0 || decoded > LOG_REPORT_MAX_CHUNK_BYTES) return fail('PAYLOAD_TOO_LARGE');
        return { phase: 'chunk', report_id, section: r.section, index: r.index, sha256: r.sha256, base64: encoded };
    }
    if (r.phase === 'commit') return { phase: 'commit', report_id: id(r.report_id) };
    if (r.phase === 'abort') return { phase: 'abort', report_id: id(r.report_id) };
    return fail('INVALID_REQUEST');
}
