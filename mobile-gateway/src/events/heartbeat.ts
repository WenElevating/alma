import type { SyncFrame } from '../../protocol/src/index.ts';

/**
 * 在流式信源外套一层心跳：源安静时按固定周期下发 `session.heartbeat`。
 *
 * 关键约束是**同一时刻只保留一个在途的源读取**：心跳到期后不能另发第二个
 * `next()`（那会让帧排队、顺序错乱），而是带着同一个在途读取继续与下一轮
 * 定时器竞速。心跳不占 seq、不推进游标，语义只是「链路还活着」；生成器是
 * 拉取式的，消费方停止拉取时心跳不会积压。
 *
 * @param source - 内层流（通常是 `SyncService.#stream`）。
 * @param sessionId - 心跳帧携带的会话标识。
 * @param signal - 消费侧的中止信号；中止后立即结束，不吞源的错误。
 * @param heartbeatMs - 源安静的判定周期；生产取协议常量，测试注入小值。
 */
export async function* withHeartbeat(source: AsyncIterable<SyncFrame>, sessionId: string, signal: AbortSignal, heartbeatMs: number): AsyncIterable<SyncFrame> {
    const iterator = source[Symbol.asyncIterator]();
    // 在途读取跨心跳周期复用：同一时刻对源最多只有一个未决的 next()。
    let pending: Promise<IteratorResult<SyncFrame>> | undefined;
    // 同一个 pending 的 race 包装也只建一次；否则每次心跳都给未完成的
    // next() 叠加一个 .then 反应，长静默会话会保留越来越长的反应链。
    let pendingOutcome: Promise<{ kind: 'frame'; value: IteratorResult<SyncFrame> }> | undefined;
    // 最近一轮的定时器；每轮竞速分出胜负后都要清掉，退出时也不例外。
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        for (;;) {
            if (signal.aborted) {
                return;
            }
            pending ??= iterator.next();
            pendingOutcome ??= pending.then(value => ({ kind: 'frame' as const, value }));
            const expired = new Promise<'heartbeat'>(resolve => {
                timer = setTimeout(() => resolve('heartbeat'), heartbeatMs);
                // 不引用：进程退出不应被一个等待中的心跳定时器拖住。
                timer.unref?.();
            });
            const outcome = await Promise.race([pendingOutcome, expired.then(kind => ({ kind }))]);
            clearTimeout(timer);
            timer = undefined;
            if (outcome.kind === 'heartbeat') {
                yield { type: 'session.heartbeat', session_id: sessionId, at: Date.now() };
                continue;
            }
            pending = undefined;
            pendingOutcome = undefined;
            if (outcome.value.done) {
                return;
            }
            yield outcome.value.value;
        }
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
        if (pending !== undefined) {
            // 消费方提前停止拉取：放弃的读取仍可能 reject，必须挂一个 no-op
            // catch，否则 Node 会报 unhandled rejection。
            void pending.catch(() => {});
        }
        // 让内层流走它自己的清理路径；清理失败不能盖过消费方的错误。
        await Promise.resolve(iterator.return?.()).catch(() => {});
    }
}
