/**
 * Alma `message_delta` → `mobile.v1` 临时流帧。
 *
 * 只翻译手机 reducer 认识的文本/思考增量；工具输出、part 更新等持久变化由
 * `message_updated` 驱动日志替换，不在这里重复投影。临时帧不占 seq、不写日志，
 * 由核心的 `projectAssistantFrame` 进一步裁剪。
 *
 * @module dsh-remote/integrations/alma/deltas
 */
import { num, obj, str } from '../client/types.ts';

/** 一条 Alma delta 列表对应的临时帧。 */
export interface AlmaDeltaFrame extends Record<string, unknown> {
    /** 帧类型：目前只产生 `chunk`。 */
    type: 'chunk';
    /** 对应的助手消息 id（Alma messageId）。 */
    attemptId: string;
    /** 增量块。 */
    chunk: {
        /** `text-delta` 或 `reasoning-delta`。 */
        type: 'text-delta' | 'reasoning-delta';
        /** part 下标（缺失按 0）。 */
        index: number;
        /** 增量文本。 */
        text: string;
    };
}

/**
 * 把一条 `message_delta` 广播的 deltas 翻译为临时帧。
 *
 * @param data - `/ws/threads` 帧的 `data`（含 `messageId` 与 `deltas`）。
 * @returns 可发送的临时帧；无法识别的 delta 被忽略。
 */
export function deltaFrames(data: unknown): AlmaDeltaFrame[] {
    const record = obj(data);
    const messageId = str(record.messageId);
    const deltas = Array.isArray(record.deltas) ? record.deltas : [];
    const frames: AlmaDeltaFrame[] = [];
    for (const raw of deltas) {
        const delta = obj(raw);
        const first = delta.type === 'part_add';
        if (!first && delta.type !== 'text_append') continue;
        const part = obj(delta.part);
        const partType = str(first ? part.type : delta.partType);
        if (partType !== 'text' && partType !== 'reasoning') continue;
        const text = str(first ? part.text : delta.text);
        if (text === '') continue;
        const chunkType = partType === 'reasoning' ? 'reasoning-delta' : 'text-delta';
        frames.push({
            type: 'chunk',
            attemptId: messageId,
            chunk: {
                type: chunkType,
                index: Math.max(0, Math.floor(num(delta.partIndex))),
                text,
            },
        });
    }
    return frames;
}
