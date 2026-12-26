/**
 * 中继配置的持久化：非敏感字段进数据库，秘密只进 `frpc.toml`。
 *
 * 为什么拆成独立一层：`tunnel-config.ts` 是纯函数（好测），这一层只负责
 * 「读哪里、写哪里」。秘密不进数据库是本模块的硬规则——数据库会被备份、
 * 被诊断包带走，而 frpc 的 token 能开一条隧道。
 *
 * @module connectivity/tunnel-store
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { RemoteDatabase } from '../storage/database.ts';
import type { TunnelProbe, TunnelState } from '../ui/contract.ts';
import {
    DEFAULT_TUNNEL,
    FRP_CONFIG_FILE,
    FRP_DIR,
    TUNNEL_META_KEY,
    deriveTunnel,
    frpcToml,
    parseTunnelConfig,
    proxyHasCredentials,
    stripProxyCredentials,
    tomlHasToken,
    tomlProxyUrl,
    type TunnelConfig,
} from './tunnel-config.ts';

/**
 * 中继配置的读写。
 */
export class TunnelStore {
    readonly #database: RemoteDatabase;
    readonly #directory: string;

    /**
     * @param database - 插件数据库（存非敏感字段）。
     * @param dataDirectory - 插件数据目录（放 frp/ 子目录）。
     */
    constructor(database: RemoteDatabase, dataDirectory: string) {
        this.#database = database;
        this.#directory = dataDirectory;
    }

    /** frpc 配置文件路径。 */
    get configPath(): string {
        return join(this.#directory, FRP_DIR, FRP_CONFIG_FILE);
    }

    /**
     * 读配置。损坏的 JSON 不抛错：按关闭处理并把原因带出去，避免整个插件起不来。
     * @returns 配置与可选的错误说明。
     */
    read(): { config: TunnelConfig; error?: string } {
        const raw = this.#database.metaGet(TUNNEL_META_KEY);
        if (raw === undefined) return { config: { ...DEFAULT_TUNNEL } };
        try {
            return { config: parseTunnelConfig(JSON.parse(raw)) };
        } catch (error) {
            return { config: { ...DEFAULT_TUNNEL }, error: error instanceof Error ? error.message : String(error) };
        }
    }

    /**
     * 写配置并同步生成 frpc 配置。
     *
     * token 语义：`undefined` = 保持不变；`''` = 清除；其它 = 替换。
     * 代理语义相同：`frpc.toml` 里可以带账号密码，数据库里只存去凭据的形式，
     * 因此「只改端口不改代理」时必须把凭据从旧文件里接回来，否则 frpc 会突然 407。
     * @param input - 原始 RPC 载荷（含可选 token）。
     * @returns 保存后的配置（`proxyURL` 已去凭据，与数据库一致）。
     */
    async save(input: unknown): Promise<TunnelConfig> {
        const source = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
        const config = parseTunnelConfig(source);
        const token = typeof source.token === 'string' ? source.token.trim() : undefined;
        const existing = await this.#readToml();
        const nextToken = token === undefined ? this.#existingToken(existing) : token === '' ? '' : token;
        const nextProxy = this.#resolveProxy(config.proxyURL, existing);
        const stored: TunnelConfig = { ...config, proxyURL: stripProxyCredentials(config.proxyURL) };
        this.#database.metaSet(TUNNEL_META_KEY, JSON.stringify(stored));
        await this.#writeToml(frpcToml({ ...config, proxyURL: nextProxy }, { token: nextToken }));
        return stored;
    }

    /**
     * 读出给 UI 的报告。
     *
     * 返回类型直接是客户端的 `TunnelState`：两边共用一份形状定义，避免再出现
     * 「宿主返回嵌套、面板按扁平校验」这种永远读不出来的组合。
     * @param error - 读配置时遇到的错误（若有）。
     * @param probe - 最近一次探测结果（宿主内存态，不落盘）。
     * @returns 报告（永不含 token 与代理密码）。
     */
    async report(error?: string, probe: TunnelProbe | null = null): Promise<TunnelState> {
        const { config } = this.read();
        const toml = await this.#readToml();
        // 展示版的代理同样取「文件里的真值再脱敏」：数据库里那份本来就不带凭据。
        const masked = frpcToml(
            { ...config, proxyURL: tomlProxyUrl(toml) },
            {
                token: tomlHasToken(toml) ? '<REDACTED>' : '',
                maskToken: true,
            }
        );
        const body: TunnelState = {
            enabled: config.enabled,
            host: config.host,
            frpsPort: config.frpsPort,
            remotePort: config.remotePort,
            relay: deriveTunnel(config).endpoint,
            localPort: config.localPort,
            proxyURL: config.proxyURL,
            hasProxyAuth: proxyHasCredentials(tomlProxyUrl(toml)),
            configPath: this.configPath,
            hasToken: tomlHasToken(toml),
            toml: masked,
            probe,
        };
        return error === undefined ? body : { ...body, error };
    }

    /**
     * 运行时用的代理地址：**带凭据**，只从 `frpc.toml` 里取。
     *
     * 探测要走和 frpc 同一条代理，而带账号密码的那份只在文件里，不在数据库、
     * 也不在 RPC 响应里。
     * @returns 完整代理 URL；未配置时为空串。
     */
    async runtimeProxy(): Promise<string> {
        return tomlProxyUrl(await this.#readToml());
    }

    /**
     * 读现有 frpc 配置文本。
     * @returns TOML 文本；不存在时为空串。
     */
    async #readToml(): Promise<string> {
        try {
            return await readFile(this.configPath, 'utf8');
        } catch {
            return '';
        }
    }

    /**
     * 从已有 TOML 里提取 token（用于「不改 token 只改端口」）。
     * @param toml - 现有文本。
     * @returns token；没有则为空串。
     */
    #existingToken(toml: string): string {
        const match = /^auth\.token\s*=\s*"([^"]*)"/m.exec(toml);
        return match?.[1] === undefined || match[1] === '<REDACTED>' ? '' : match[1];
    }

    /**
     * 写 frpc 配置。
     * @param text - TOML 文本。
     */
    async #writeToml(text: string): Promise<void> {
        await mkdir(join(this.#directory, FRP_DIR), { recursive: true });
        await writeFile(this.configPath, text, { mode: 0o600 });
    }

    /**
     * 决定这次要写进 `frpc.toml` 的代理 URL。
     *
     * 三条规则：填了带凭据的 → 用填的；填的只是去凭据后的同一个地址 → 沿用文件里
     * 的旧凭据（否则用户改个端口就把代理账号抹了）；其它 → 用填的。
     * @param incoming - 本次 RPC 里规范化后的代理 URL。
     * @param toml - 现有 frpc 配置。
     * @returns 要写进文件的代理 URL。
     */
    #resolveProxy(incoming: string, toml: string): string {
        const existing = tomlProxyUrl(toml);
        if (incoming === '') return '';
        if (proxyHasCredentials(incoming)) return incoming;
        return stripProxyCredentials(existing) === incoming ? existing : incoming;
    }
}
