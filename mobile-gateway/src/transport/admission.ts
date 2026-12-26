import { AsyncLocalStorage } from 'node:async_hooks';
import { fail } from '../../protocol/src/index.ts';

/**
 * Transport work classes keep ACK and cancellation independent of ordinary RPC pressure.
 *
 * `directory` 是目录推送的专用通道：每设备只允许一条，且不与 `stream`（follow/sync/
 * logTail）共享预算。列表状态是所有页面的地基，一旦被会话流挤掉就会静默退回慢轮询，
 * 而它本身只占一个常驻槽位，所以单独预留比抬高全局上限更安全。
 */
export type AdmissionLane = 'stream' | 'unary' | 'control' | 'directory';

/** An idempotent reservation; work lasts until settlement, queued bytes may release on abort. */
export interface AdmissionLease {
    /** Return the held budget once; repeated cleanup is harmless. */
    release(): void;
}

/** Counters belong to one identity and disappear after its last live reservation. */
interface Usage {
    stream: number;
    unary: number;
    control: number;
    bytes: number;
    /** 断线补齐窗口持有的原始字节；与排队字节分开计。 */
    replay: number;
    /** 目录推送流：每设备一条常驻订阅，独立于会话流预算。 */
    directory: number;
}

/** 每台设备的准入上限。 */
const DEVICE = { stream: 4, unary: 16, control: 4, bytes: 4 * 1024 * 1024, replay: 8 * 1024 * 1024, directory: 1 };
/** 整个进程的准入上限。 */
const PROCESS = { stream: 32, unary: 64, control: 16, bytes: 32 * 1024 * 1024, replay: 64 * 1024 * 1024, directory: 4 };
const CONTROL_BYTES = { device: 64 * 1024, process: 256 * 1024 };

/** 一份全零的计数；每个作用域都从它开始，新增维度时不会漏掉初值。 */
const emptyUsage = (): Usage => ({ stream: 0, unary: 0, control: 0, bytes: 0, replay: 0, directory: 0 });

/** Immediate admission with independent work lanes and aggregate application queue budgets. */
export class TransportAdmission {
    private readonly devices = new Map<string, Usage>();
    private readonly total: Usage = emptyUsage();
    private readonly peak: Usage = emptyUsage();
    private readonly rejected: Usage = emptyUsage();
    /** 被顶替的同设备旧流计数；按通道分列，用于诊断顶替是否真的发生。 */
    private readonly evicted: Usage = emptyUsage();
    private readonly controlBytes = new Map<string, number>();
    private totalControlBytes = 0;

    /** Number of identities holding a live slot or queued application bytes. */
    get deviceCount(): number {
        return this.devices.size;
    }

    /** Fixed aggregate dimensions describe application work; they do not claim to bound RSS. */
    snapshot() {
        return {
            active_devices: this.devices.size,
            current: { ...this.total },
            peak: { ...this.peak },
            rejected: { ...this.rejected },
            evicted: { ...this.evicted },
            limits: {
                device: { ...DEVICE, reserved_control_bytes: CONTROL_BYTES.device },
                process: { ...PROCESS, reserved_control_bytes: CONTROL_BYTES.process },
            },
        };
    }

    /** 记一次同设备旧流被顶替；通道目前只有流。 */
    recordEviction(lane: AdmissionLane): void {
        this.evicted[lane]++;
    }

    /** Refuse cancelled work, then hold its slot until the actual task or iterator settles. */
    acquire(deviceId: string, lane: AdmissionLane, signal?: AbortSignal): AdmissionLease {
        signal?.throwIfAborted();
        // A disconnected client does not prove that an asynchronous host action stopped.
        // Only its dispatch/iterator finally block may return this work reservation.
        return this.reserve(deviceId, lane, 1);
    }

    /**
     * 为断线补齐窗口保留原始字节。补齐预算不小于补齐窗口自身的字节上限，
     * 所以落在补齐上限内的窗口一定能预留成功；它不占排队字节，也不会被排队字节挤占。
     */
    reserveReplayBytes(deviceId: string, bytes: number, signal?: AbortSignal): AdmissionLease {
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(bytes) || bytes < 0) {
            return fail('INVALID_REQUEST');
        }
        return this.reserve(deviceId, 'replay', bytes, signal);
    }

    /** Count encoded input or output bytes until consumed by the next layer. */
    reserveBytes(deviceId: string, bytes: number, signal?: AbortSignal, lane: AdmissionLane = 'unary'): AdmissionLease {
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(bytes) || bytes < 0) {
            return fail('INVALID_REQUEST');
        }
        if (lane !== 'control') {
            const ordinaryDevice = (this.devices.get(deviceId)?.bytes ?? 0) - (this.controlBytes.get(deviceId) ?? 0);
            const ordinaryProcess = this.total.bytes - this.totalControlBytes;
            if (ordinaryDevice + bytes > DEVICE.bytes - CONTROL_BYTES.device || ordinaryProcess + bytes > PROCESS.bytes - CONTROL_BYTES.process) {
                this.rejected.bytes++;
                return fail('RATE_LIMITED');
            }
            return this.reserve(deviceId, 'bytes', bytes, signal);
        }
        const lease = this.reserve(deviceId, 'bytes', bytes);
        this.controlBytes.set(deviceId, (this.controlBytes.get(deviceId) ?? 0) + bytes);
        this.totalControlBytes += bytes;
        let held = true;
        /** Keep the control subset and shared hard budget consistent on abort and cleanup. */
        const release = (): void => {
            if (!held) {
                return;
            }
            held = false;
            signal?.removeEventListener('abort', release);
            const remaining = (this.controlBytes.get(deviceId) ?? 0) - bytes;
            if (remaining === 0) {
                this.controlBytes.delete(deviceId);
            } else {
                this.controlBytes.set(deviceId, remaining);
            }
            this.totalControlBytes -= bytes;
            lease.release();
        };
        signal?.addEventListener('abort', release, { once: true });
        return { release };
    }

    /** Update both scopes atomically, installing only one terminal cleanup listener. */
    private reserve(deviceId: string, field: keyof Usage, amount: number, signal?: AbortSignal): AdmissionLease {
        signal?.throwIfAborted();
        const usage = this.devices.get(deviceId) ?? emptyUsage();
        if (usage[field] + amount > DEVICE[field] || this.total[field] + amount > PROCESS[field]) {
            this.rejected[field]++;
            return fail('RATE_LIMITED');
        }
        this.devices.set(deviceId, usage);
        usage[field] += amount;
        this.total[field] += amount;
        this.peak[field] = Math.max(this.peak[field], this.total[field]);
        let released = false;
        /** Unwind this exact reservation once, regardless of abort/finally ordering. */
        const release = (): void => {
            if (released) {
                return;
            }
            released = true;
            signal?.removeEventListener('abort', release);
            usage[field] -= amount;
            this.total[field] -= amount;
            if (
                Object.values(usage).every(
                    /** Retain the device only while some work remains owned by it. */
                    count => count === 0
                )
            ) {
                this.devices.delete(deviceId);
            }
        };
        signal?.addEventListener('abort', release, { once: true });
        return { release };
    }
}

/** One process-wide budget also covers native host RPCs that bypass the HTTP frontend. */
export const transportAdmission = new TransportAdmission();
const admitted = new AsyncLocalStorage<boolean>();

/** Mark dispatch already admitted by a transport so the native gateway does not double count. */
export function runAdmitted<T>(run: () => T): T {
    return admitted.run(true, run);
}

/** Native host invocation uses its own reservation only when there is no outer carrier. */
export function isAdmitted(): boolean {
    return admitted.getStore() === true;
}

/** Cancellation and durability acknowledgements have independently reserved work capacity. */
export function admissionLane(method: string, stream: boolean): AdmissionLane {
    if (stream) {
        // 目录推送走自己的预算：它每设备只有一条，且不能和会话流互相顶替。
        return method === 'directory' ? 'directory' : 'stream';
    }
    return ['ack', 'interrupt', 'workspacePickCancel'].includes(method) ? 'control' : 'unary';
}
