/**
 * `zcode-acp` CLI 入口：以 ACP agent 身份运行在 Alma 的 ACP Provider 之下。
 *
 * 环境变量：`ZCODE_BIN`（必填，ZCode CLI 入口）；`ZCODE_WORKSPACE_ROOT`（可选，
 * 默认 cwd）；`ZCODE_ACP_RUN=1` 或入口文件名为 `zcode-acp.js` 时启动。stdout 只
 * 承载 ACP JSON-RPC 帧，诊断日志走 stderr。
 *
 * @module dsh-remote/zcode-acp
 */
import { prepareOfficialProviderConfig } from './integrations/zcode/provider-config.ts';
import { prepareZcodeIsolation } from './integrations/zcode/isolation.ts';
import { ZcodeAcpServer } from './zcode-acp/server.ts';

/**
 * 把 ZCode 桌面已启用的官方供应商并入 ACP 使用的个人配置，让 CLI 也能看到官方模型。
 */
function preferMergedProviderConfig(): void {
    const personal = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
    if (personal === undefined || personal.trim() === '') return;
    try {
        const merged = prepareOfficialProviderConfig(personal, process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
        if (merged !== personal) process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = merged;
    } catch {
        /* 合并失败时沿用原个人配置，不影响 ACP 启动。 */
    }
}

/**
 * 启动 CLI 服务器。
 */
function main(): void {
    const zcodeEntry = process.env.ZCODE_BIN ?? '';
    if (zcodeEntry === '') {
        console.error('ZCODE_BIN is required: path to ZCode CLI entry (zcode.cjs)');
        process.exit(2);
    }
    preferMergedProviderConfig();
    const cwd = process.env.ZCODE_WORKSPACE_ROOT ?? process.cwd();
    let isolationEnv: Record<string, string> | undefined;
    try {
        isolationEnv = prepareZcodeIsolation({
            log: message => {
                process.stderr.write(`[zcode-acp] isolation: ${message}\n`);
            },
        })?.env;
    } catch (error) {
        // 隔离失败不阻断 ACP：退回共享 ZCode 家目录，只留一条诊断日志。
        process.stderr.write(`[zcode-acp] isolation setup failed: ${error instanceof Error ? error.message : 'unknown'}\n`);
    }
    const server = new ZcodeAcpServer({
        zcodeEntry,
        cwd,
        ...(isolationEnv === undefined ? {} : { env: isolationEnv }),
        input: process.stdin,
        output: process.stdout,
        log: message => {
            process.stderr.write(`[zcode-acp] ${message}\n`);
        },
    });
    server.start();
    let closing = false;
    const shutdown = (): void => {
        if (closing) return;
        closing = true;
        void server.close().finally(() => {
            process.exit(0);
        });
    };
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}

if (process.env.ZCODE_ACP_RUN === '1' || process.argv[1]?.replace(/\\/g, '/').endsWith('zcode-acp.js')) {
    main();
}
