/**
 * 交付物元数据富化：给 `deliverables/presented` 的文件项补 `size` 与 `mime`。
 *
 * 为什么在这里而不是投影器里：`projectEvent` 是同步纯函数（历史分页、跟随、同步
 * 三条路径共用），不能 `stat`。富化放在事件交给客户端之前，五点接入、一个实现，
 * 避免 EventService 与 SyncService 各自长出一套。
 *
 * 授权边界：这里只读**元数据**，不读字节。能不能取内容仍由 `files/v1` 路由按
 * 设备授权 + 工作区根目录裁决；因此富化不需要 realpath，也不应因为路径在授权外
 * 就假装文件不存在——卡片仍要能显示它。
 *
 * 预算：富化后的帧必须仍落在 `maxBytes` 内；超了就整体退回到不带元数据的原事件，
 * 绝不为了体积把整帧判成 oversized。
 *
 * @module dsh-remote/deliverables/delivery-catalog
 */

import { stat as fsStat } from 'node:fs/promises';
import type { Stats } from 'node:fs';

import type { SessionEvent } from '../../protocol/src/index.ts';
import { jsonBytes } from '../events/event-projector.ts';
import { mimeOfPath } from './file-kinds.ts';

/** 交付项最多 20 个，与投影器上限一致。 */
const MAX_FILES = 20;

/** 单次 `stat` 的等待上限：网络盘卡住时不能让整帧事件跟着挂起。 */
const STAT_TIMEOUT_MS = 500;

/** 富化需要的文件信息；只取体积与"是不是常规文件"。 */
export interface DeliveryStat {
    size: number;
    isFile: () => boolean;
}

export interface DeliveryCatalogOptions {
    /** 注入 `stat`，测试用；默认 `node:fs/promises`。 */
    stat?: (path: string) => Promise<DeliveryStat | undefined>;
    /** 单次 stat 超时（毫秒）。 */
    statTimeoutMs?: number;
}

/**
 * 给一帧 `deliverables/presented` 补文件元数据。
 *
 * 幂等：已经带 `size` 的项原样保留；非交付事件、未知 schema、空文件列表直接返回
 * 原对象（同一引用），调用方可以据此跳过无意义的拷贝。
 */
export class DeliveryCatalog {
    readonly #stat: (path: string) => Promise<DeliveryStat | undefined>;
    readonly #statTimeoutMs: number;

    constructor(options: DeliveryCatalogOptions = {}) {
        this.#stat =
            options.stat ??
            (async path => {
                try {
                    return (await fsStat(path)) as Stats;
                } catch {
                    return undefined;
                }
            });
        this.#statTimeoutMs = options.statTimeoutMs ?? STAT_TIMEOUT_MS;
    }

    /**
     * 富化一帧事件。
     *
     * @param event - 已投影、schema 已知的会话事件。
     * @param maxBytes - 该帧的字节预算；`Infinity` 表示不限制（时间线投影）。
     * @returns 带元数据的新事件；没有可补内容或超预算时返回原事件。
     */
    async enrich(event: SessionEvent, maxBytes: number): Promise<SessionEvent> {
        if (event.event_type !== 'deliverables/presented' || event.schema_state !== 'known') {
            return event;
        }
        const raw = event.payload.files;
        if (!Array.isArray(raw) || raw.length === 0) return event;
        const files = raw.slice(0, MAX_FILES);
        const enriched = await Promise.all(files.map(file => this.#enrichFile(file)));
        // 一项都没变：不复制事件，历史回放里常见。
        if (enriched.every((file, index) => file === files[index]) && raw.length === files.length) {
            return event;
        }
        const candidate: SessionEvent = {
            ...event,
            payload: { ...event.payload, files: enriched },
        };
        if (!Number.isFinite(maxBytes) || jsonBytes(candidate) <= maxBytes) return candidate;
        // 超预算：保留路径、放弃元数据。宁可少显示体积，也不能让整帧被标红。
        return { ...event, payload: { ...event.payload, files } };
    }

    /** 单个文件项：已有 size 或无路径/stat 失败时原样返回。 */
    async #enrichFile(value: unknown): Promise<unknown> {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
        const file = value as Record<string, unknown>;
        const path = file.path;
        if (typeof path !== 'string' || path.length === 0 || typeof file.size === 'number') return value;
        const info = await this.#statWithTimeout(path);
        if (info === undefined || !info.isFile()) return value;
        const mime = mimeOfPath(path);
        return { ...file, size: info.size, ...(mime === undefined ? {} : { mime }) };
    }

    /** 给 `stat` 加一个硬上限，超时按"取不到"处理。 */
    async #statWithTimeout(path: string): Promise<DeliveryStat | undefined> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                this.#stat(path),
                new Promise<undefined>(resolve => {
                    timer = setTimeout(() => resolve(undefined), this.#statTimeoutMs);
                }),
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }
}
