/**
 * 配对窗口倒计时：把「还剩多久」算成文案与进度，纯函数，无 React、无时钟副作用。
 *
 * 为什么要单独一层：面板原来在渲染期直接写 `expires_at - Date.now()`，而页面只在
 * store 发布新状态时重渲染。窗口空闲时轮询发布的内容与当前快照相等、被
 * `shallowEqual` 丢掉，于是倒计时永远停在第一次渲染的那个数字上（真机：`01:59`
 * 一直不动），只有到期那一刻由独立定时器切成「已过期」。
 *
 * 独立成纯函数还换来两件事：
 * - 1 秒一次的 tick 只需 `force` 一次渲染，数字由这里的确定性计算得出；
 * - 分母不再硬编码 2 分钟：宿主 `pairingTtlMs` 可配，TTL 随窗口一起下发。
 *
 * @module dsh-remote/client/countdown
 */

/** 宿主默认窗口时长；老宿主不下发 `ttl_ms` 时用它兜底。 */
export const DEFAULT_PAIRING_TTL_MS = 120000;

export interface PairingCountdown {
    /** 剩余毫秒，不会为负。 */
    remainingMs: number;
    /** `mm:ss`（向下取整，与肉眼看到的"还剩多久"一致）。 */
    label: string;
    /** 剩余比例 0–100，供进度条使用；分母为 TTL。 */
    ratio: number;
}

/**
 * 算出某个时刻的倒计时外观。
 * @param now - 当前时间（毫秒）；由调用方给出，便于测试注入。
 * @param expiresAt - 窗口到期时间（毫秒）。
 * @param ttlMs - 窗口总时长；非法值回退 {@link DEFAULT_PAIRING_TTL_MS}。
 */
export function pairingCountdown(now: number, expiresAt: number, ttlMs: number | undefined = undefined): PairingCountdown {
    const remainingMs = Math.max(0, expiresAt - now);
    const total = typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_PAIRING_TTL_MS;
    // 比例四舍五入：与"还剩 mm:ss"同一尺度，末段能真的走到 0。
    const ratio = Math.min(100, Math.max(0, Math.round((remainingMs / total) * 100)));
    return { remainingMs, label: formatCountdown(remainingMs), ratio };
}

/** `119999ms → 01:59`；秒向下取整，小时不进位（超过 60 分钟也只显示分钟）。 */
export function formatCountdown(ms: number): string {
    const total = Math.floor(Math.max(0, ms) / 1000);
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}
