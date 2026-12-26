/**
 * 公网中继（frp `tcp` 透传）的配置与派生。
 *
 * 设计取舍：
 *   1. **只存非敏感字段**。frps 的 `auth.token` 不写数据库、不进 RPC 响应、不进日志；
 *      它只出现在生成的 `frpc.toml` 里（用户目录，权限继承自用户配置目录）。
 *   2. **公网地址与证书 SAN 由配置派生**，不让用户分别填「SAN」「公网地址」
 *      两个互相矛盾的值——那是这类功能最常见的错配来源。
 *   3. **本机端口是可配置的单一事实**：它同时是 frpc 的 `localPort` 和 TLS 入口的
 *      监听端口。以前这里写死 51345，撞上别的服务就只能靠猜；现在用户填什么，
 *      这两个地方就一起用那个值。
 *   4. 协议类型固定 `tcp`（SNI 透传不参与、云端不持有证书）：frp 的 `http` 代理会让
 *      frps 终止 TLS，等于把业务交给云端解密，本模块不提供该选项。
 *
 * @module connectivity/tunnel-config
 */

/** 允许的端口范围（含端点）。 */
const MIN_PORT = 1;
const MAX_PORT = 65535;

/** 域名校验：只接受 DNS 名，不接受 IP 或带端口/协议的值。 */
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** 数据库 metadata 表里存该配置的键。 */
export const TUNNEL_META_KEY = 'tunnel';

/** frpc 配置文件相对「插件数据目录」的位置。 */
export const FRP_DIR = 'frp';

/** frpc 配置文件名。 */
export const FRP_CONFIG_FILE = 'frpc.toml';

/** 启用中继时的默认本机端口：frpc 的 localPort，也是 TLS 入口监听的那个端口。 */
export const DEFAULT_TUNNEL_LOCAL_PORT = 51345;

/** 中继配置（不含秘密）。 */
export interface TunnelConfig {
    /** 是否启用中继。 */
    enabled: boolean;
    /** 服务器域名：既是 frpc 的 serverAddr，也是手机访问的公网 host。 */
    host: string;
    /** frps 的 bindPort（frpc 连入端口，默认 7000）。 */
    frpsPort: number;
    /** frps 上分配给本桌面的公网端口（手机连这个端口）。 */
    remotePort: number;
    /**
     * frpc 把公网连接转发到的**本机**端口（= 插件 TLS 入口监听端口）。
     *
     * 可配置的原因：51345 与用户机器上任何常驻服务都可能撞车，撞了只有一个症状
     * 「隧道连上又立刻断」。让用户换一个空闲端口，比让他关掉别的服务现实。
     * 启用中继时 TLS 入口就固定监听这里，因此两者永远是同一个值。
     */
    localPort: number;
    /**
     * frpc 连 frps 时走的出站代理（`transport.proxyURL`），空串表示直连。
     *
     * 为什么需要它：桌面在需要代理才能出网的网络里（公司代理、Clash 之类），
     * frpc 直连 frps 只会「连接超时」，而面板没有任何地方能表达"我这边要过代理"。
     * 支持 `http://`（CONNECT）与 `socks5://`，可带 `user:password@`。
     */
    proxyURL: string;
}

/** 派生出来的、给运行时用的值。 */
export interface TunnelDerived {
    /** 手机应使用的入口，如 `https://relay.example.com:8443`。 */
    endpoint: string;
    /** 叶子证书必须覆盖的 DNS 名（不含 localhost）。 */
    sans: readonly string[];
}

/** 未配置时的默认值：关闭、无域名、端口用 frp 默认、直连。 */
export const DEFAULT_TUNNEL: TunnelConfig = {
    enabled: false,
    host: '',
    frpsPort: 7000,
    remotePort: 8443,
    localPort: DEFAULT_TUNNEL_LOCAL_PORT,
    proxyURL: '',
};

/** frpc 的 `transport.proxyURL` 只认这两种代理协议。 */
const PROXY_PROTOCOLS = new Set(['http:', 'socks5:']);

/** 出站代理的默认端口按协议给一个，用户不写端口时补上。 */
const PROXY_DEFAULT_PORTS: Record<string, string> = { 'http:': '8080', 'socks5:': '1080' };

/**
 * 去掉代理 URL 里的账号密码。
 *
 * 数据库里只存这个形式：`frpc.toml` 是 frpc 唯一读的地方，账号密码和 token 一样
 * 只该出现在那个文件里（面板/报告/diagnostics 都不该带着它到处走）。
 * @param proxyUrl - 已规范化的代理 URL。
 * @returns 去凭据后的 URL。
 */
export function stripProxyCredentials(proxyUrl: string): string {
    if (proxyUrl === '') return '';
    try {
        const url = new URL(proxyUrl);
        return url.username === '' ? proxyUrl : `${url.protocol}//${url.host}`;
    } catch {
        return '';
    }
}

/**
 * 代理 URL 里是否带账号密码。
 * @param proxyUrl - 任意代理 URL。
 * @returns 是否带 userinfo。
 */
export function proxyHasCredentials(proxyUrl: string): boolean {
    if (proxyUrl === '') return false;
    try {
        return new URL(proxyUrl).username !== '';
    } catch {
        return false;
    }
}

/**
 * 展示用：把代理密码换成占位符（用户名保留，便于确认填的是哪个账号）。
 * @param proxyUrl - 已规范化的代理 URL。
 * @returns 脱敏后的 URL。
 */
export function maskProxyCredentials(proxyUrl: string): string {
    if (proxyUrl === '') return '';
    try {
        const url = new URL(proxyUrl);
        if (url.username === '') return proxyUrl;
        return `${url.protocol}//${url.username}:<REDACTED>@${url.host}`;
    } catch {
        return '';
    }
}

/**
 * 从已有的 `frpc.toml` 里取出 `transport.proxyURL`（带完整凭据）。
 * @param toml - 文件内容。
 * @returns 代理 URL；没配置时为空串。
 */
export function tomlProxyUrl(toml: string): string {
    const match = /^transport\.proxyURL\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(toml);
    if (match?.[1] === undefined) return '';
    try {
        return String(JSON.parse(`"${match[1]}"`));
    } catch {
        return '';
    }
}

/**
 * 校验并规范化出站代理 URL。
 *
 * 只接受 `http://[user:pass@]host:port` 与 `socks5://[user:pass@]host:port`：
 * frpc 的 `transport.proxyURL` 就这两种；别的写法它会在启动时直接报错，而那时
 * 用户只会看到"隧道起不来"，查不到是这一行的问题。不带路径/查询：代理只接受
 * scheme://主机:端口。
 * @param raw - 原始值（可能是 RPC 里的任意类型）。
 * @returns 规范化后的 URL；空串表示直连。
 */
export function parseProxyUrl(raw: unknown): string {
    if (raw === undefined || raw === null) return '';
    if (typeof raw !== 'string') throw new Error('出站代理必须是一个 URL 字符串');
    const text = raw.trim();
    if (text === '') return '';
    let url: URL;
    try {
        url = new URL(text);
    } catch {
        throw new Error(`出站代理不是合法 URL：${text}（例：http://127.0.0.1:7890）`);
    }
    if (!PROXY_PROTOCOLS.has(url.protocol)) throw new Error(`出站代理只支持 http:// 与 socks5://：${url.protocol}//`);
    if (url.hostname === '') throw new Error('出站代理缺少主机名');
    if (url.pathname !== '' && url.pathname !== '/') throw new Error('出站代理不要带路径（只填 scheme://[user:pass@]host:port）');
    if (url.search !== '' || url.hash !== '') throw new Error('出站代理不要带查询参数');
    if (url.port === '') url.port = PROXY_DEFAULT_PORTS[url.protocol] ?? '';
    const userinfo = url.username === '' ? '' : `${url.username}${url.password === '' ? '' : `:${url.password}`}@`;
    return `${url.protocol}//${userinfo}${url.host}`;
}

/**
 * 校验并规范化端口。
 * @param value - 原始值。
 * @param field - 字段名（错误文案用）。
 * @returns 端口数字。
 */
function port(value: unknown, field: string): number {
    const parsed = typeof value === 'string' ? Number(value.trim()) : value;
    if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < MIN_PORT || parsed > MAX_PORT) {
        throw new Error(`${field} 必须是 ${MIN_PORT}～${MAX_PORT} 的整数`);
    }
    return parsed;
}

/**
 * 校验并规范化中继配置。
 *
 * 「关闭」状态允许 host 为空（用户可以先关掉再填）；一旦启用，host 必须合法。
 * @param raw - 来自数据库或 RPC 的原始值。
 * @returns 规范化后的配置。
 */
export function parseTunnelConfig(raw: unknown): TunnelConfig {
    const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const enabled = source.enabled === true;
    const host = typeof source.host === 'string' ? source.host.trim().toLowerCase() : '';
    const frpsPort = port(source.frpsPort ?? DEFAULT_TUNNEL.frpsPort, '服务器端口');
    const remotePort = port(source.remotePort ?? DEFAULT_TUNNEL.remotePort, '远程端口');
    const localPort = port(source.localPort ?? DEFAULT_TUNNEL.localPort, '本机端口');
    const proxyURL = parseProxyUrl(source.proxyURL);
    if (enabled) {
        if (host === '') throw new Error('启用中继时必须填写服务器域名');
        if (!HOSTNAME.test(host)) throw new Error(`服务器域名不合法：${host}（只接受域名，如 relay.example.com；不要带 https:// 或端口）`);
        if (frpsPort === remotePort) throw new Error('远程端口不能等于服务器端口');
    } else if (host !== '' && !HOSTNAME.test(host)) {
        throw new Error(`服务器域名不合法：${host}`);
    }
    return { enabled, host, frpsPort, remotePort, localPort, proxyURL };
}

/**
 * 派生手机入口与证书 SAN。
 * @param config - 已校验的配置。
 * @returns 派生值；未启用或未填域名时 endpoint 为空串。
 */
export function deriveTunnel(config: TunnelConfig): TunnelDerived {
    if (!config.enabled || config.host === '') return { endpoint: '', sans: [] };
    // 443 是默认端口，写出来反而让二维码更长，也让用户以为必须写。
    const endpoint = config.remotePort === 443 ? `https://${config.host}` : `https://${config.host}:${config.remotePort}`;
    return { endpoint, sans: [config.host] };
}

/**
 * 生成 `frpc.toml`。
 *
 * 两个用途：UI 里展示（`maskToken: true`）和真正写盘（`maskToken: false`）。
 * 展示版必须屏蔽 token —— 面板是网页，不能让秘密出现在 DOM 里。
 *
 * `localPort` 取自配置本身（不是另传一个参数）：面板显示的、落盘被 frpc 读的、
 * TLS 入口真正监听的三者必须是同一个数，否则用户改了端口仍然连不上。
 * @param config - 已校验的配置（含 localPort）。
 * @param options.token - 认证 token（可空）。
 * @param options.maskToken - 是否把 token 写成占位符。
 * @returns TOML 文本。
 */
export function frpcToml(config: TunnelConfig, options: { token?: string | undefined; maskToken?: boolean } = {}): string {
    const token = options.token ?? '';
    const lines = ['# 由 dsh-remote 生成；重新保存设置会覆盖本文件。', `serverAddr = ${JSON.stringify(config.host)}`, `serverPort = ${config.frpsPort}`];
    if (token !== '') {
        lines.push('auth.method = "token"', `auth.token = ${JSON.stringify(options.maskToken === true ? '<REDACTED>' : token)}`);
    }
    // 必须在任何表头之前：TOML 的顶层键一旦落到 `[[proxies]]` 之后就会被算进那张表。
    if (config.proxyURL !== '') {
        const shown = options.maskToken === true ? maskProxyCredentials(config.proxyURL) : config.proxyURL;
        lines.push(`transport.proxyURL = ${JSON.stringify(shown)}`);
    }
    lines.push(
        '',
        '[[proxies]]',
        'name = "dsh-remote"',
        // 只用 tcp：TLS 在桌面终止，云端只转发密文。http 代理会让 frps 解密，禁止使用。
        'type = "tcp"',
        'localIP = "127.0.0.1"',
        `localPort = ${config.localPort}`,
        `remotePort = ${config.remotePort}`,
        ''
    );
    return lines.join('\n');
}

/**
 * 从已有的 TOML 文本判断是否带 token。
 *
 * 用于回填「已设置 token」状态：token 本身从不回读进内存。
 * @param toml - 文件内容。
 * @returns 是否含非空 token。
 */
export function tomlHasToken(toml: string): boolean {
    return /^auth\.token\s*=\s*"(?!<REDACTED>)[^"]+"/m.test(toml);
}
