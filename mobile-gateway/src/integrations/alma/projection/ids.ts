/**
 * Alma 消息/part 的稳定身份工具。
 *
 * 事件日志的 seq 由 `SessionLog` 统一编号；这里只负责把 Alma 的行/part 映射成
 * 跨更新稳定的业务 id（工具调用 id、消息 id、指纹），供投影与替换区间使用。
 *
 * @module dsh-remote/integrations/alma/ids
 */
import { createHash } from 'node:crypto';
import type { AlmaMessageRow, AlmaPart } from '../client/types.ts';

/**
 * 用户消息的宿主消息 id（与手机队列项 item_id 对齐）。
 *
 * 优先使用 UIMessage id；缺失时退回数据库行 id。
 *
 * @param message - 消息行。
 * @returns 非空消息 id。
 */
export function hostMessageId(message: AlmaMessageRow): string {
    return message.messageId !== '' ? message.messageId : message.id;
}

/**
 * 工具调用 id；Alma 未提供时按消息与 part 下标合成稳定 id。
 *
 * @param message - 所属消息。
 * @param part - 工具 part。
 * @param index - part 在消息中的下标。
 * @returns 工具调用 id。
 */
export function toolCallIdOf(message: AlmaMessageRow, part: AlmaPart, index: number): string {
    if (part.toolCallId !== '') return part.toolCallId;
    return `${hostMessageId(message)}:tool:${index}`;
}

/**
 * 生成一条消息投影结果的指纹，用于判断 `message_updated` 是否真的改变了内容。
 *
 * @param records - 已投影的记录（尚未编号）。
 * @returns 稳定字符串指纹。
 */
export function fingerprintOf(records: readonly { event: { type: string; data: unknown } }[]): string {
    const content = JSON.stringify(records.map(record => [record.event.type, record.event.data]));
    return createHash('sha256').update(content).digest('hex');
}
