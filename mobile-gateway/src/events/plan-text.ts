// 计划正文的取值与截断：投影（tool/call）和审阅卡共用同一组上限，
// 避免两处各定一份导致"卡片说可读、正文却已被截断"。

/** 计划正文字节上限：事件帧默认 64 KiB，给其它字段留一半余量。 */
export const MAX_PLAN_BYTES = 32 * 1024;

/** 计划标题（首个一级到六级标题）的字符上限。 */
export const MAX_PLAN_TITLE_CHARS = 120;

/** Keep a UTF-16 prefix or suffix budget without retaining a surrogate split by its boundary. */
export function truncateText(value: string, maxUnits: number, fromEnd = false): string {
    let start = fromEnd ? Math.max(0, value.length - maxUnits) : 0;
    let end = fromEnd ? value.length : Math.min(value.length, maxUnits);
    const boundary = fromEnd ? start : end;
    if (boundary > 0 && boundary < value.length) {
        const previous = value.charCodeAt(boundary - 1);
        const next = value.charCodeAt(boundary);
        if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
            if (fromEnd) {
                start++;
            } else {
                end--;
            }
        }
    }
    return value.slice(start, end);
}

/** 从工具参数里取计划 Markdown；不是合法 JSON、没有 `plan`、或不是标题开头时返回 null。 */
export function planArgument(argumentsValue: unknown): string | null {
    if (typeof argumentsValue !== 'string' || argumentsValue.length === 0) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(argumentsValue);
    } catch {
        return null;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const plan = (parsed as Record<string, unknown>).plan;
    if (typeof plan !== 'string' || plan.trim().length === 0) return null;
    // 与宿主 exit_plan_mode 的前置校验一致：计划必须以 Markdown 标题开头。
    if (!/^#\s+\S/.test(plan.trim())) return null;
    return plan;
}

/** 计划的首个标题文本；没有标题时返回 undefined。 */
export function planTitle(markdown: string): string | undefined {
    for (const line of markdown.split('\n')) {
        const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
        if (!match) continue;
        const text = match[1].replace(/\s+/g, ' ').trim();
        if (!text) continue;
        return text.length <= MAX_PLAN_TITLE_CHARS ? text : `${truncateText(text, MAX_PLAN_TITLE_CHARS)}…`;
    }
    return undefined;
}

/**
 * 把计划正文压进字节预算。
 *
 * 按码点累加 UTF-8 长度，保证不切碎代理对与多字节字符；返回值同时给出
 * 原始字符数与是否被截断，供客户端判断"能不能凭这份正文批准"。
 */
export function clampPlan(markdown: string): { text: string; truncated: boolean; chars: number; bytes: number } {
    const chars = [...markdown].length;
    const bytes = Buffer.byteLength(markdown, 'utf8');
    if (bytes <= MAX_PLAN_BYTES) return { text: markdown, truncated: false, chars, bytes };
    let used = 0;
    let kept = '';
    for (const char of markdown) {
        const size = Buffer.byteLength(char, 'utf8');
        if (used + size > MAX_PLAN_BYTES) break;
        used += size;
        kept += char;
    }
    return { text: kept, truncated: true, chars, bytes };
}
