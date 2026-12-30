/**
 * Alma 侧 ZCode 家目录隔离。
 *
 * Alma 与 ZCode 桌面端共用 `~/.zcode` 时，ZCode app-server 会把插件声明
 * （`.zcode-plugin/plugin.json` 里的绝对路径与 `process.execPath`）写进共享缓存，
 * 并在每次 `session/create` / `session/resume` 时拉起 7 个官方插件宿主进程。
 * 这里为 Alma 的 ZCode app-server 准备一份独立家目录：
 *   - 独立的 `config.json`（保留用户设置，覆盖 storage.dir 并抑制官方内建插件）；
 *   - 会话 DB（sessionDbPath）与子代理产物（agents）仍指向真实 `~/.zcode/cli`，
 *     所以会话历史、子代理清单和桌面端保持一致；
 *   - 用户 skills / `.agents` / `.zcode/v2` 链接回真实家目录；
 *   - 插件缓存留在独立家目录，不再污染或读取 ZCode 桌面端的插件缓存。
 *
 * 只对 ZCode app-server 子进程生效（通过 `ZcodeAcpServerOptions.env` 传递），
 * 桥进程自身的环境不变。
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/** Alma 会话中抑制的官方内建插件：每个都会在 ZCode app-server 里拉起独立 Node 插件宿主（75–125 MB）。 */
export const ZCODE_ISOLATED_PLUGINS = [
    'documents@zcode-plugins-official',
    'pdf@zcode-plugins-official',
    'presentations@zcode-plugins-official',
    'spreadsheets@zcode-plugins-official',
    'zcode-site@zcode-plugins-official',
    'node-repl-host@zcode-plugins-official',
    'android-emulator@zcode-plugins-official',
] as const;

/** `~/.zcode/cli` 下与真实目录共享的子目录（插件缓存绝对不共享）。 */
const SHARED_CLI_DIRS = ['artifacts', 'image-cache', 'memories', 'workflows'] as const;

export interface ZcodeIsolationOptions {
    /** 父进程环境（默认 `process.env`）；支持 `ALMA_ZCODE_ISOLATE=0` 关闭与 `ALMA_ZCODE_HOME` 指定目录。 */
    env?: NodeJS.ProcessEnv;
    /** 真实用户家目录（默认 `USERPROFILE`/`HOME`/`os.homedir()`）。 */
    realHome?: string;
    /** 隔离家目录（测试注入；默认在 Alma 数据目录下的 `zcode-home`）。 */
    homeDir?: string;
    platform?: NodeJS.Platform;
    log?: (message: string) => void;
}

export interface ZcodeIsolation {
    /** 隔离家目录（作为子进程的 USERPROFILE/HOME）。 */
    home: string;
    /** 写入隔离 `config.json` 的路径。 */
    configPath: string;
    /** 只传给 ZCode app-server 的环境变量覆盖。 */
    env: Record<string, string>;
}

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `~/foo` 展开到真实家目录；其余相对路径按 cwd 解析。 */
function expandUserPath(raw: string, realHome: string, cwd = process.cwd()): string {
    if (raw === '~') return realHome;
    if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(realHome, raw.slice(2));
    return resolve(cwd, raw);
}

/** The bridge and offline reader must resolve relative storage paths against the same agent cwd. */
function storagePaths(storage: JsonObject, realHome: string, cwd?: string) {
    const root = typeof storage.dir === 'string' && storage.dir.trim() ? expandUserPath(storage.dir.trim(), realHome, cwd) : join(realHome, '.zcode');
    const realCliRoot = basename(root) === 'cli' ? root : join(root, 'cli');
    const realDbPath =
        typeof storage.sessionDbPath === 'string' && storage.sessionDbPath.trim()
            ? expandUserPath(storage.sessionDbPath.trim(), realHome, cwd)
            : join(realCliRoot, 'db', 'db.sqlite');
    return { realCliRoot, realDbPath };
}

/** Read only. Preparing isolation would rewrite configuration and create links even on a failed probe. */
export function resolveZcodeSessionDatabase(options: ZcodeIsolationOptions & { cwd?: string } = {}): string | undefined {
    const env = options.env ?? process.env;
    const home = resolve(options.realHome ?? env.USERPROFILE?.trim() ?? env.HOME?.trim() ?? homedir());
    const shared = env.ALMA_ZCODE_ISOLATE === '0';
    if (shared && env.ZCODE_SESSION_DB_PATH?.trim()) return expandUserPath(env.ZCODE_SESSION_DB_PATH.trim(), home, options.cwd);
    let storage: JsonObject = {};
    try {
        const config: unknown = JSON.parse(readFileSync(join(home, '.zcode', 'cli', 'config.json'), 'utf8'));
        if (!isObject(config) || (config.storage !== undefined && !isObject(config.storage))) return;
        if (isObject(config.storage)) storage = config.storage;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
    if (shared && env.ZCODE_STORAGE_DIR?.trim()) storage = { ...storage, dir: env.ZCODE_STORAGE_DIR };
    if ([storage.dir, storage.sessionDbPath].some(value => value !== undefined && typeof value !== 'string')) return;
    return storagePaths(storage, home, options.cwd).realDbPath;
}

/** 写进 ZCode config.json 的路径统一用 `/`（ZCode 的 resolvePath 接受）。 */
function configPathOf(path: string): string {
    return path.replace(/\\/g, '/');
}

function readJsonObject(path: string, log?: (message: string) => void): JsonObject {
    try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        return isObject(parsed) ? parsed : {};
    } catch (error) {
        if (existsSync(path)) log?.(`cannot parse ${path}: ${error instanceof Error ? error.message : 'unknown'}`);
        return {};
    }
}

function defaultIsolationRoot(realHome: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
    if (platform === 'win32') {
        const appData = env.APPDATA?.trim() || join(realHome, 'AppData', 'Roaming');
        return join(appData, 'Alma', 'zcode-home');
    }
    if (platform === 'darwin') return join(realHome, 'Library', 'Application Support', 'Alma', 'zcode-home');
    const dataHome = env.XDG_DATA_HOME?.trim() || join(realHome, '.local', 'share');
    return join(dataHome, 'alma', 'zcode-home');
}

/**
 * 把隔离家目录里的 `linkPath` 指向 `targetPath`。
 *
 * 已存在且指向同一目标的链接直接复用；已存在的真实目录/文件保持原样（不删数据）；
 * 目标目录不存在时按 `createTarget` 决定是否创建。
 */
function linkSharedDir(linkPath: string, targetPath: string, options: { createTarget?: boolean; log?: (message: string) => void } = {}): boolean {
    mkdirSync(dirname(linkPath), { recursive: true });
    try {
        const stat = lstatSync(linkPath);
        if (stat.isSymbolicLink()) {
            let current = '';
            try {
                current = readlinkSync(linkPath);
            } catch {
                /* treat as stale link */
            }
            if (current !== '' && resolve(dirname(linkPath), current) === resolve(targetPath)) return true;
            unlinkSync(linkPath);
        } else {
            // 隔离目录里已存在真实数据（例如旧版本遗留）：不覆盖，避免丢数据。
            return false;
        }
    } catch {
        /* link does not exist yet */
    }
    if (!existsSync(targetPath)) {
        if (!options.createTarget) return false;
        try {
            mkdirSync(targetPath, { recursive: true });
        } catch (error) {
            options.log?.(`cannot create ${targetPath}: ${error instanceof Error ? error.message : 'unknown'}`);
            return false;
        }
    }
    try {
        symlinkSync(targetPath, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        return true;
    } catch (error) {
        options.log?.(`cannot link ${linkPath} -> ${targetPath}: ${error instanceof Error ? error.message : 'unknown'}`);
        return false;
    }
}

/**
 * 准备 Alma 专用的 ZCode 家目录与 app-server 环境变量。
 *
 * @param options - 环境、真实家目录与测试覆盖。
 * @returns 隔离环境；`ALMA_ZCODE_ISOLATE=0` 或初始化失败时返回 null（继续用共享家目录）。
 */
export function prepareZcodeIsolation(options: ZcodeIsolationOptions = {}): ZcodeIsolation | null {
    const env = options.env ?? process.env;
    if (env.ALMA_ZCODE_ISOLATE === '0') return null;
    const platform = options.platform ?? process.platform;
    const realHome = resolve(options.realHome ?? env.USERPROFILE?.trim() ?? env.HOME?.trim() ?? homedir());
    const isoHome = resolve(options.homeDir ?? env.ALMA_ZCODE_HOME?.trim() ?? defaultIsolationRoot(realHome, env, platform));
    const log = options.log;

    // 真实 ZCode 家目录：默认 ~/.zcode；尊重用户 config 里的 storage.dir / sessionDbPath。
    const realConfigPath = join(realHome, '.zcode', 'cli', 'config.json');
    const realConfig = readJsonObject(realConfigPath, log);
    const realStorage = isObject(realConfig.storage) ? realConfig.storage : {};
    const { realCliRoot, realDbPath } = storagePaths(realStorage, realHome);

    const isoZcode = join(isoHome, '.zcode');
    const isoCli = join(isoZcode, 'cli');
    mkdirSync(isoCli, { recursive: true });

    // 隔离 config：复制用户设置，只改 storage / plugins 两处。
    const isoConfig: JsonObject = JSON.parse(JSON.stringify(realConfig)) as JsonObject;
    isoConfig.storage = {
        ...realStorage,
        dir: configPathOf(isoZcode),
        sessionDbPath: configPathOf(realDbPath),
    };
    const realPlugins = isObject(realConfig.plugins) ? realConfig.plugins : {};
    const suppressed = new Set<string>(
        Array.isArray(realPlugins.suppressedBuiltins)
            ? realPlugins.suppressedBuiltins.filter((value): value is string => typeof value === 'string' && value !== '')
            : []
    );
    for (const id of ZCODE_ISOLATED_PLUGINS) suppressed.add(id);
    const enabledPlugins: Record<string, boolean> = {};
    if (isObject(realPlugins.enabledPlugins)) {
        for (const [id, value] of Object.entries(realPlugins.enabledPlugins)) {
            if (typeof value === 'boolean') enabledPlugins[id] = value;
        }
    }
    for (const id of ZCODE_ISOLATED_PLUGINS) enabledPlugins[id] = false;
    isoConfig.plugins = {
        ...realPlugins,
        suppressedBuiltins: [...suppressed],
        enabledPlugins,
    };

    const configPath = join(isoCli, 'config.json');
    const configText = `${JSON.stringify(isoConfig, null, 2)}\n`;
    let currentConfig = '';
    try {
        currentConfig = readFileSync(configPath, 'utf8');
    } catch {
        /* first run */
    }
    if (currentConfig !== configText) {
        const tempPath = `${configPath}.${process.pid}.tmp`;
        try {
            writeFileSync(tempPath, configText, 'utf8');
            renameSync(tempPath, configPath);
        } catch {
            try {
                unlinkSync(tempPath);
            } catch {
                /* ignore */
            }
            writeFileSync(configPath, configText, 'utf8');
        }
    }

    // 共享会话数据：子代理产物与真实 ~/.zcode/cli/agents 保持同一份（Bridge/桌面冷读都依赖该目录）。
    linkSharedDir(join(isoCli, 'agents'), join(realCliRoot, 'agents'), { createTarget: true, log });
    for (const name of SHARED_CLI_DIRS) {
        const target = join(realCliRoot, name);
        if (existsSync(target)) linkSharedDir(join(isoCli, name), target, { log });
    }
    // 用户级 skills / 全局 agents / 凭据目录链接回真实家目录；插件缓存刻意不链接。
    const homeLinks: Array<[string, string]> = [
        [join(isoHome, '.zcode', 'skills'), join(realHome, '.zcode', 'skills')],
        [join(isoHome, '.agents'), join(realHome, '.agents')],
        [join(isoHome, '.zcode', 'v2'), join(realHome, '.zcode', 'v2')],
    ];
    for (const [link, target] of homeLinks) {
        if (existsSync(target)) linkSharedDir(link, target, { log });
    }

    return {
        home: isoHome,
        configPath,
        env: {
            USERPROFILE: isoHome,
            HOME: isoHome,
            // provider 凭据 / telemetry 仍用真实数据目录（配置已链接一份，环境变量再兜底）。
            ZCODE_DATA_BASE_DIR: env.ZCODE_DATA_BASE_DIR?.trim() || realHome,
            // 覆盖任何继承来的 ZCODE_STORAGE_DIR / ZCODE_SESSION_DB_PATH，保证隔离与共享 DB 生效。
            ZCODE_STORAGE_DIR: isoZcode,
            ZCODE_SESSION_DB_PATH: realDbPath,
        },
    };
}
