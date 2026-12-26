/**
 * Alma 宿主适配器配置与入口解析。
 *
 * 只负责适配器自己的参数校验与默认值；`RemoteConfig`（配对 TTL、LAN/TLS 端口等）
 * 仍由 `alma-host.ts` 按 `dsh-remote` 既有口径构造。环境变量只在这里读取，
 * 测试通过显式参数注入，不依赖进程环境。
 *
 * @module dsh-remote/integrations/alma/config
 */

/** Alma 适配器运行参数。 */
export interface AlmaAdapterConfig {
    /** Alma 本机入口，例如 `http://127.0.0.1:23001`。 */
    baseUrl: string;
    /** 单次 HTTP 请求超时（毫秒）。 */
    requestTimeoutMs: number;
    /** WebSocket 重连最小延迟（毫秒）。 */
    reconnectMinMs: number;
    /** WebSocket 重连最大延迟（毫秒）。 */
    reconnectMaxMs: number;
    /** 物化日志缓存的活跃线程上限。 */
    maxCachedThreads: number;
    /** 单线程物化日志的最大记录数。 */
    maxRecordsPerThread: number;
    /** 是否启用 `/ws/threads` 实时通道；测试可关闭以验证轮询回退。 */
    liveEvents: boolean;
}

/** 适配器默认参数。 */
export const DEFAULT_ALMA_CONFIG: AlmaAdapterConfig = {
    baseUrl: 'http://127.0.0.1:23001',
    requestTimeoutMs: 15_000,
    reconnectMinMs: 500,
    reconnectMaxMs: 15_000,
    maxCachedThreads: 64,
    maxRecordsPerThread: 4096,
    liveEvents: true,
};

/**
 * 校验并归一 Alma 入口地址。
 *
 * @param raw - 用户输入或环境变量值。
 * @returns 去掉尾斜杠的 `http(s)://host[:port]` 基地址。
 * @throws Error 协议不是 http/https、带凭据或没有主机名时。
 */
export function normalizeAlmaBaseUrl(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed === '') throw new Error('Alma base URL is required');
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        throw new Error('Alma base URL is not a valid URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('Alma base URL must use http or https');
    }
    if (url.username !== '' || url.password !== '') {
        throw new Error('Alma base URL must not contain credentials');
    }
    if (url.hostname === '') throw new Error('Alma base URL must include a host');
    url.pathname = url.pathname.replace(/\/+$/u, '');
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/+$/u, '');
}

/**
 * 从环境变量解析 Alma 入口地址。
 *
 * 优先 `ALMA_BASE_URL`；否则使用 `ALMA_PORT`（缺省 23001）拼出回环地址。
 *
 * @param env - 环境变量表（默认 `process.env`）。
 * @returns 归一后的基地址。
 */
export function resolveAlmaBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
    const explicit = env.ALMA_BASE_URL?.trim() ?? '';
    if (explicit !== '') return normalizeAlmaBaseUrl(explicit);
    const rawPort = env.ALMA_PORT?.trim() ?? '';
    const port = rawPort === '' ? 23001 : Number.parseInt(rawPort, 10);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new Error('ALMA_PORT must be a valid TCP port');
    }
    return `http://127.0.0.1:${port}`;
}

/**
 * 校验并补齐适配器配置。
 *
 * @param config - 部分配置；缺省字段取 {@link DEFAULT_ALMA_CONFIG}。
 * @returns 完整配置。
 * @throws Error 数值越界或 baseUrl 非法时。
 */
export function normalizeAlmaConfig(config: Partial<AlmaAdapterConfig>): AlmaAdapterConfig {
    const merged = { ...DEFAULT_ALMA_CONFIG, ...config };
    const baseUrl = normalizeAlmaBaseUrl(merged.baseUrl);
    const positive = (value: number, name: string): number => {
        if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
        return value;
    };
    return {
        baseUrl,
        requestTimeoutMs: positive(merged.requestTimeoutMs, 'requestTimeoutMs'),
        reconnectMinMs: positive(merged.reconnectMinMs, 'reconnectMinMs'),
        reconnectMaxMs: positive(merged.reconnectMaxMs, 'reconnectMaxMs'),
        maxCachedThreads: Math.max(1, Math.floor(positive(merged.maxCachedThreads, 'maxCachedThreads'))),
        maxRecordsPerThread: Math.max(32, Math.floor(positive(merged.maxRecordsPerThread, 'maxRecordsPerThread'))),
        liveEvents: merged.liveEvents,
    };
}
