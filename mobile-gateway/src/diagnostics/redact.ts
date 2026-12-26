/**
 * 脱敏：宿主日志里不得出现凭据与聊天正文。
 *
 * 与手机端 `apps/mobile/lib/log/log_redact.dart` 对齐：键名黑名单（命中即整值替换）
 * 与值模式（`Bearer …`、`sk-…`、≥64 位 base64）两条防线，占位符也保持同一形状。
 *
 * 纯函数，无副作用，不依赖宿主服务。
 *
 * @module dsh-remote/diagnostics/redact
 */

/** 命中即整值替换的键名（大小写不敏感）。 */
export const DENIED_KEYS: ReadonlySet<string> = new Set([
    'authorization',
    'cookie',
    'set-cookie',
    'token',
    'access_token',
    'accesstoken',
    'refresh_token',
    'refreshtoken',
    'refresh_secret',
    'refreshsecret',
    'secret',
    'password',
    'passphrase',
    'challenge',
    'manual_code',
    'confirm_code',
    'api_key',
    'apikey',
    'credential',
    'prompt',
    'text',
    'content',
    'body',
    'message',
    'transcript',
]);

/** 数据结构的最大下钻深度；更深的层直接标记，避免自引用爆栈。 */
export const MAX_DEPTH = 8;

const PATTERNS: readonly RegExp[] = [/Bearer\s+[A-Za-z0-9._~+/=-]+/g, /\bsk-[A-Za-z0-9._-]{8,}/g, /\b[A-Za-z0-9+/]{64,}={0,2}/g];

/** 键名是否在黑名单内。 */
export function isDeniedKey(key: string): boolean {
    return DENIED_KEYS.has(key.toLowerCase());
}

/** 占位符；字符串额外带上长度，便于判断「是不是把它整段吞了」。 */
export function placeholder(value: unknown): string {
    return typeof value === 'string' ? `«redacted:${value.length}»` : '«redacted»';
}

/** 递归脱敏任意值。 */
export function redactValue(value: unknown, depth = 0): unknown {
    if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
    if (depth >= MAX_DEPTH) return '«depth»';
    if (typeof value === 'string') return redactText(value);
    if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1));
    if (value instanceof Map) {
        const result: Record<string, unknown> = {};
        for (const [key, item] of value) {
            const name = String(key);
            result[name] = isDeniedKey(name) ? placeholder(item) : redactValue(item, depth + 1);
        }
        return result;
    }
    if (typeof value === 'object') {
        const result: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            result[key] = isDeniedKey(key) ? placeholder(item) : redactValue(item, depth + 1);
        }
        return result;
    }
    // 函数、symbol、bigint：只留类型名，序列化器不会再看到它们。
    return `«type:${typeof value}»`;
}

/** 递归脱敏一个结构化字段表。 */
export function redactMap(input: Record<string, unknown>): Record<string, unknown> {
    const value = redactValue(input);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** 脱敏一段文本（异常信息、堆栈、宿主日志行等）。 */
export function redactText(input: string): string {
    if (input.length === 0) return input;
    let output = input;
    for (const pattern of PATTERNS) output = output.replace(pattern, '«redacted»');
    return output;
}

/** 异常的规范化快照：类型 + 已脱敏描述 + 可选错误码，绝不带原始对象。 */
export function redactError(error: unknown, maxStackBytes: number): { name: string; message: string; code?: string; stack?: string } {
    const name =
        error instanceof Error
            ? error.constructor.name
            : typeof error === 'object' && error !== null
              ? ((error as { constructor?: { name?: string } }).constructor?.name ?? 'Error')
              : 'Error';
    const message = redactText(error instanceof Error ? error.message : String(error));
    const code =
        typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined;
    const rawStack = error instanceof Error && typeof error.stack === 'string' ? redactText(error.stack) : undefined;
    const stack = rawStack === undefined ? undefined : rawStack.length * 2 <= maxStackBytes ? rawStack : rawStack.slice(0, maxStackBytes / 2);
    return { name, message, ...(code === undefined ? {} : { code }), ...(stack === undefined ? {} : { stack }) };
}
