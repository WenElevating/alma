/**
 * Alma 图片附件网关：手机上传的图片落到 Alma 的 gallery cache，同时按内容寻址
 * 保留一份字节供 `/dsh-remote/attachments/v2/...` 回读。
 *
 * 回执只属于上传时的会话且一次性；成功进入 prompt 后即作废，防止别处复用。
 * 字节按 sha256 落在网关自己的目录（未配置目录时只存内存，进程重启即失效）。
 *
 * @module dsh-remote/integrations/alma/attachments
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AttachmentImageReader, AttachmentRef } from '../../../attachments/attachment-route.ts';
import type { ImageUploader, ImageUploadValue, UploadLimits } from '../../../attachments/upload-route.ts';
import type { AlmaHttpClient } from '../client/http.ts';
import type { AlmaUploadedImage } from '../client/types.ts';

/** Alma 图片上限；单张 8 MB 与附件回读路由的上限一致。 */
export const ALMA_IMAGE_LIMITS: UploadLimits = {
    maxImageBytes: 8 * 1024 * 1024,
    maxImagesPerMessage: 6,
    maxMessageImageBytes: 32 * 1024 * 1024,
    maxImagePixels: 40_000_000,
    maxImageDimension: 20_000,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
};

const EXTENSIONS: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
};

/** 上传回执：会话绑定 + Alma 图片信息 + 规范附件引用。 */
export interface AlmaAttachmentReceipt {
    sessionId: string;
    expiresAt: number;
    ref: AttachmentRef;
    url: string;
    filename: string;
}

/** 进入 prompt 的一张图片：Alma file part 字段 + 稳定附件引用。 */
export interface AlmaRedeemedImage {
    url: string;
    filename: string;
    mediaType: string;
    bytes: number;
    width: number;
    height: number;
    attachmentId: string;
    name?: string;
}

/** 构造选项。 */
export interface AlmaAttachmentGatewayOptions {
    http: AlmaHttpClient;
    /** 网关本机内容寻址目录；省略时只保留在内存。 */
    storeDir?: string;
    now?: () => number;
}

function uploadFailure(code: string, message: string): Error & { code: string } {
    const error = new Error(message) as Error & { code: string };
    error.code = code;
    return error;
}

/** 图片附件网关；同时充当上传器与回读器。 */
export class AlmaAttachmentGateway implements ImageUploader, AttachmentImageReader {
    readonly limits = ALMA_IMAGE_LIMITS;
    readonly #http: AlmaHttpClient;
    readonly #storeDir: string | undefined;
    readonly #now: () => number;
    readonly #memory = new Map<string, Uint8Array>();
    readonly #receipts = new Map<string, AlmaAttachmentReceipt>();

    constructor(options: AlmaAttachmentGatewayOptions) {
        this.#http = options.http;
        this.#storeDir = options.storeDir;
        this.#now = options.now ?? (() => Date.now());
    }

    /** 实现 ImageUploader：读入字节、上传到 Alma、发一次性回执。 */
    async uploadImageStream(request: {
        sessionId: unknown;
        data: AsyncIterable<Uint8Array>;
        mediaType: string;
        signal: AbortSignal;
        name?: string;
    }): Promise<ImageUploadValue> {
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : '';
        if (sessionId === '') throw uploadFailure('INVALID_REQUEST', 'missing session');
        if (!ALMA_IMAGE_LIMITS.mediaTypes.includes(request.mediaType)) {
            throw uploadFailure('IMAGE_TYPE_UNSUPPORTED', 'unsupported media type');
        }
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of request.data) {
            if (request.signal.aborted) throw uploadFailure('UPLOAD_ABORTED', 'upload aborted');
            total += chunk.byteLength;
            if (total > ALMA_IMAGE_LIMITS.maxImageBytes) throw uploadFailure('IMAGE_TOO_LARGE', 'image too large');
            chunks.push(Buffer.from(chunk));
        }
        if (total === 0) throw uploadFailure('IMAGE_INVALID', 'empty image');
        const bytes = Buffer.concat(chunks, total);
        const hash = createHash('sha256').update(bytes).digest('hex');
        let uploaded: AlmaUploadedImage;
        try {
            uploaded = await this.#http.uploadImage(bytes, request.mediaType, request.signal);
        } catch (error) {
            const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 0;
            if (status === 413) throw uploadFailure('IMAGE_TOO_LARGE', 'image too large');
            if (status === 415) throw uploadFailure('IMAGE_TYPE_UNSUPPORTED', 'unsupported image');
            if (status === 400) throw uploadFailure('IMAGE_INVALID', 'invalid image');
            if ((error as { code?: unknown })?.code === 'ABORTED') throw uploadFailure('UPLOAD_ABORTED', 'upload aborted');
            throw uploadFailure('UPLOAD_FAILED', error instanceof Error ? error.message : 'upload failed');
        }
        const mediaType = ALMA_IMAGE_LIMITS.mediaTypes.includes(uploaded.mediaType) ? uploaded.mediaType : request.mediaType;
        const width = Math.max(0, Math.round(uploaded.width));
        const height = Math.max(0, Math.round(uploaded.height));
        if (width <= 0 || height <= 0 || !uploaded.url) throw uploadFailure('IMAGE_INVALID', 'image dimensions unavailable');
        const ref: AttachmentRef = {
            attachmentId: `sha256:${hash}`,
            mediaType,
            bytes: total,
            width,
            height,
            ...(request.name === undefined ? {} : { name: request.name }),
        };
        await this.#store(hash, mediaType, bytes);
        const receiptId = randomUUID();
        this.#pruneReceipts();
        this.#receipts.set(receiptId, {
            sessionId,
            expiresAt: this.#now() + 10 * 60 * 1000,
            ref,
            url: uploaded.url,
            filename: uploaded.filename,
        });
        return {
            receiptId,
            image: {
                attachmentId: ref.attachmentId,
                mediaType,
                bytes: total,
                width,
                height,
                ...(request.name === undefined ? {} : { name: request.name }),
            },
        };
    }

    /** 回执是否仍属于该会话且未过期；不消耗回执。 */
    hasReceipt(sessionId: string, receiptId: string): boolean {
        this.#pruneReceipts();
        const receipt = this.#receipts.get(receiptId);
        return receipt !== undefined && receipt.sessionId === sessionId;
    }

    /** 兑换一个属于该会话的回执；无效/过期/已用返回 undefined。 */
    redeem(sessionId: string, receiptId: string): AlmaRedeemedImage | undefined {
        this.#pruneReceipts();
        const receipt = this.#receipts.get(receiptId);
        if (receipt === undefined || receipt.sessionId !== sessionId) return undefined;
        this.#receipts.delete(receiptId);
        return {
            url: receipt.url,
            filename: receipt.filename,
            mediaType: receipt.ref.mediaType,
            bytes: receipt.ref.bytes,
            width: receipt.ref.width,
            height: receipt.ref.height,
            attachmentId: receipt.ref.attachmentId,
            ...(receipt.ref.name === undefined ? {} : { name: receipt.ref.name }),
        };
    }

    /** 实现 AttachmentImageReader：按 attachment id 读回原始字节。 */
    async readImage(rawRef: Record<string, unknown>, signal?: AbortSignal): Promise<{ data: Uint8Array }> {
        const id = typeof rawRef.attachmentId === 'string' ? rawRef.attachmentId : '';
        const hex = /^sha256:([0-9a-f]{64})$/u.exec(id)?.[1];
        const mediaType = typeof rawRef.mediaType === 'string' ? rawRef.mediaType : '';
        const ext = EXTENSIONS[mediaType];
        if (!hex || !ext) throw uploadFailure('ATTACHMENT_NOT_FOUND', 'invalid attachment reference');
        signal?.throwIfAborted();
        const memory = this.#memory.get(`${hex}.${ext}`);
        if (memory !== undefined) return { data: memory };
        if (this.#storeDir === undefined) throw uploadFailure('ATTACHMENT_NOT_FOUND', 'attachment not found');
        try {
            const data = await readFile(join(this.#storeDir, `${hex}.${ext}`), { signal });
            if (rawRef.bytes !== undefined && typeof rawRef.bytes === 'number' && data.byteLength !== rawRef.bytes) {
                throw uploadFailure('ATTACHMENT_NOT_FOUND', 'attachment size mismatch');
            }
            return { data: new Uint8Array(data) };
        } catch (error) {
            if ((error as { code?: unknown })?.code === 'ATTACHMENT_NOT_FOUND') throw error;
            throw uploadFailure('ATTACHMENT_NOT_FOUND', 'attachment not found');
        }
    }

    async #store(hash: string, mediaType: string, bytes: Uint8Array): Promise<void> {
        const ext = EXTENSIONS[mediaType];
        if (!ext) return;
        if (this.#storeDir === undefined) {
            this.#memory.set(`${hash}.${ext}`, new Uint8Array(bytes));
            return;
        }
        await mkdir(this.#storeDir, { recursive: true, mode: 0o700 });
        try {
            await writeFile(join(this.#storeDir, `${hash}.${ext}`), bytes, { flag: 'wx' });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
    }

    #pruneReceipts(): void {
        const now = this.#now();
        for (const [id, receipt] of this.#receipts) {
            if (receipt.expiresAt <= now) this.#receipts.delete(id);
        }
    }
}
