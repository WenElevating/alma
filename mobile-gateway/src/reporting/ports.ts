// 诊断报告的存储端口：只描述"收一份报告要哪几步"，不认识 wire，也不认识 HTTP。
//
// 分层的理由（与 `compaction/`、`questions/` 同构）：`reporting/report-service.ts`
// 只管协议语义（阶段、幂等、错误码归类），`integrations/fs/report-store.ts` 是唯一
// 碰文件系统的文件。以后换存储（例如进数据库、或写进宿主的 artifact 目录），只换适配器。
import type { LogReportChunkRef, LogReportManifest } from '../../protocol/src/index.ts';

/** 一片待落盘的内容：`text` 与 `base64` 互斥（由协议层保证）。 */
export interface ReportChunkInput {
    section: string;
    index: number;
    /** 分片内容的 sha256（小写 hex）。 */
    sha256: string;
    text?: string;
    base64?: string;
}

/** 宿主在提交时补进报告的一段（例如宿主自己的日志窗口）。 */
export interface ReportAppendix {
    /** 分区名（与手机声明的分区同一套白名单，且不能重名）。 */
    name: string;
    /** 已按 UTF-8 编码的内容；落成 `<name>.jsonl`。 */
    content: Buffer;
}

/** 一份已提交的报告。 */
export interface StoredReport {
    report_id: string;
    /** 报告目录的绝对路径（用户可以直接去看）。 */
    written_to: string;
    /** 全部原始字节数（含宿主补进的段）。 */
    bytes: number;
    sections: { name: string; bytes: number }[];
}

/** 宿主日志的一小段（按时间窗裁剪过的 JSONL 文本）。 */
export interface HostLogExcerpt {
    text: string;
    bytes: number;
    lines: number;
    truncated: boolean;
}

/**
 * 宿主日志来源。
 *
 * 报告里的宿主那一半由宿主自己在提交时补：手机只能拿到 `logBundle` 回传的 500 条，
 * 而那正好丢掉了"连续时间线"——定位时序问题要的恰恰是它。
 */
export interface HostLogSource {
    /** 取 `sinceMs` 之后、至多 `maxBytes` 的宿主日志；读不到返回 null（不影响报告本身）。 */
    read(sinceMs: number, maxBytes: number): Promise<HostLogExcerpt | null>;
}

/**
 * 报告存储。
 *
 * 实现约定：
 * - 设备身份必须来自认证上下文，不能从客户端清单获取；所有对象操作先校验归属。
 * - `begin` 按设备与 `manifest.idempotency_key` 去重：同设备同键返回同一 `report_id`，
 *   并把已落盘的分片坐标一并回传（断线/宿主重启都能续传）；
 * - `putChunk` 对「同 index 同 sha」幂等，对「同 index 不同 sha」抛
 *   `REPORT_CONFLICT`；
 * - `commit` 校验分片齐全与全文 sha 后原子收尾；重复 `commit` 返回同一结果；
 *   提交时可带 `appendices`（宿主自己贡献的段），它们与手机声明的段一起落盘；
 * - `abort` 幂等：报告不存在也算成功（重试的取消不该报错）。
 */
export interface LogReportStore {
    /** 创建或续传当前设备的报告，不接管历史无归属报告。 */
    begin(deviceId: string, manifest: LogReportManifest): Promise<{ report_id: string; received: LogReportChunkRef[] }>;
    /** 归属检查通过后幂等写片。 */
    putChunk(deviceId: string, reportId: string, chunk: ReportChunkInput): Promise<void>;
    /** 归属检查通过后读取提交所需清单；无归属或归属不符返回 FORBIDDEN。 */
    manifest(deviceId: string, reportId: string): Promise<LogReportManifest>;
    /** 归属检查通过后组装或返回先前完成的收据。 */
    commit(deviceId: string, reportId: string, options?: { appendices?: ReportAppendix[] }): Promise<StoredReport>;
    /** 归属检查通过后取消；报告确实不存在时保持幂等成功。 */
    abort(deviceId: string, reportId: string): Promise<void>;
    /** 按保留策略（份数 + 总字节）裁剪；失败不抛，只记在返回的统计里。 */
    prune(): Promise<{ removed: number; remaining: number }>;
}
