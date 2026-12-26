// 宿主日志尾部读取：报告里"桌面那一半"的来源。
//
// 为什么读文件而不是读 `LogHub` 内存环：环里只有最近若干条，且是所有设备共用的
// 一个小窗口；定位时序问题要的是"手机那边那 10 分钟里宿主同时发生了什么事"，
// 只有落盘 JSONL 有这段连续记录（`LogHub` 的 `maxFiles` 轮转本身就是为它设计的）。
//
// 只读不写、只按时间窗裁、绝不跨出目录：报告是用户自己机器上的产物，不该顺手
// 把别的东西带进来。
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HostLogExcerpt, HostLogSource } from '../../reporting/ports.ts';

/** 默认只回看最近 10 个文件：再多就是"把整份历史打包"，对定位没有帮助。 */
const DEFAULT_MAX_FILES = 10;

export interface HostLogSourceOptions {
    /** 宿主日志目录（`LogHub.dir`）。 */
    dir: string;
    /** 文件名前缀：宿主为 `host`（与 `LogHub` 的落盘命名一致）。 */
    prefix?: string;
    /** 最多回看几个文件（从最新往回）。 */
    maxFiles?: number;
}

/**
 * 创建宿主日志来源。
 *
 * 语义：取 `sinceMs` 之后的条目，从最新文件往回读，累加到 `maxBytes` 为止；
 * 读不到（没有目录 / 没有文件 / 全部解析失败）返回 null，让调用方把这份报告
 * 当成"只有手机那一半"继续，而不是整体失败。
 */
export function createHostLogSource(options: HostLogSourceOptions): HostLogSource {
    const prefix = options.prefix ?? 'host';
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    const pattern = new RegExp(`^${prefix}-(\\d+)\\.jsonl$`);

    return {
        async read(sinceMs: number, maxBytes: number): Promise<HostLogExcerpt | null> {
            if (!Number.isFinite(sinceMs) || !Number.isFinite(maxBytes) || maxBytes <= 0) return null;
            let names: string[];
            try {
                names = await readdir(options.dir);
            } catch {
                return null;
            }
            const files = names
                .map(name => ({ name, seq: Number(pattern.exec(name)?.[1] ?? NaN) }))
                .filter(item => Number.isSafeInteger(item.seq))
                .sort((left, right) => right.seq - left.seq);
            // 回看窗口之外的文件没读：这本身也是"报告不完整"的一种，要在摘要里说清楚。
            const skippedFiles = files.length > maxFiles;
            const selected = files.slice(0, maxFiles);
            if (selected.length === 0) return null;
            const collected: string[] = [];
            let bytes = 0;
            let truncated = false;
            for (const file of selected) {
                let text: string;
                try {
                    text = await readFile(join(options.dir, file.name), 'utf8');
                } catch {
                    continue;
                }
                const lines = text.split('\n');
                const kept: string[] = [];
                for (const line of lines) {
                    if (line.trim() === '') continue;
                    // 只按 `at` 判窗口：解析失败的行（写了一半）直接跳过，不让它毁掉整段。
                    let at: unknown;
                    try {
                        at = (JSON.parse(line) as { at?: unknown }).at;
                    } catch {
                        continue;
                    }
                    const ms = typeof at === 'string' ? Date.parse(at) : NaN;
                    if (!Number.isFinite(ms) || ms < sinceMs) continue;
                    const size = Buffer.byteLength(line, 'utf8') + 1;
                    if (bytes + size > maxBytes) {
                        truncated = true;
                        break;
                    }
                    kept.push(line);
                    bytes += size;
                }
                // 文件是新的在前，条目是旧→新；把每个文件的结果插到最前面拼回时间序。
                collected.unshift(...kept);
                if (truncated) break;
            }
            if (collected.length === 0) return null;
            return {
                text: `${collected.join('\n')}\n`,
                bytes,
                lines: collected.length,
                truncated: truncated || skippedFiles,
            };
        },
    };
}
