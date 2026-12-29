import { fail } from '../../protocol/src/index.ts';
import type {
    AuthenticatedDeviceContext,
    CommandReceipt,
    SubagentInterruptCommand,
    SubagentPromptCommand,
    SubagentRunDetail,
    SubagentTree,
} from '../../protocol/src/index.ts';
import type { SubagentAuthorizer, SubagentCommands, SubagentGateway } from './ports.ts';

/** 清单缓存窗口：连点入口、返回再进来都不必重新读宿主投影。 */
const TREE_CACHE_MS = 2_000;

/** 缓存条目上限：只保留最近用过的根，避免长期在线时无限增长。 */
const TREE_CACHE_LIMIT = 64;

interface TreeCacheEntry {
    readonly at: number;
    readonly tree: SubagentTree;
}

/**
 * 子智能体服务：授权、缓存与命令身份都在这一层，适配器只面对宿主。
 *
 * 读与控制分开授权：读清单只需要父会话的 `read.session`；发消息与停止还要
 * `control.session`。父会话与子会话的从属关系不由客户端声明，适配器读到 catalog
 * 后自己核对。
 */
export class SubagentService {
    readonly #gateway: SubagentGateway;
    readonly #authorize: SubagentAuthorizer;
    readonly #commands: SubagentCommands;
    readonly #trees = new Map<string, TreeCacheEntry>();

    constructor(options: { gateway: SubagentGateway; authorize: SubagentAuthorizer; commands: SubagentCommands }) {
        this.#gateway = options.gateway;
        this.#authorize = options.authorize;
        this.#commands = options.commands;
    }

    /**
     * 读取一棵子智能体树。
     *
     * @param context 已认证设备上下文。
     * @param rootSessionId 根会话（通常是当前打开的会话）。
     * @param signal 请求取消信号。
     * @returns 规范化后的树；根目录读不出来时 `counted` 为 false。
     */
    async tree(context: AuthenticatedDeviceContext, rootSessionId: string, signal: AbortSignal): Promise<SubagentTree> {
        await this.#authorize.authorizeSession(context, rootSessionId, 'read.session');
        const cached = this.#trees.get(rootSessionId);
        if (cached !== undefined && Date.now() - cached.at < TREE_CACHE_MS) {
            return cached.tree;
        }
        const tree = await this.#gateway.tree(rootSessionId, signal);
        this.#remember(rootSessionId, tree);
        return tree;
    }

    /** 读取子代理详情与过程记录；只读，沿用父会话 read.session 授权。 */
    async detail(context: AuthenticatedDeviceContext, rootSessionId: string, subagentId: string, signal: AbortSignal): Promise<SubagentRunDetail> {
        await this.#authorize.authorizeSession(context, rootSessionId, 'read.session');
        if (this.#gateway.detail === undefined) return fail('UNSUPPORTED_OPERATION');
        return this.#gateway.detail(rootSessionId, subagentId, signal);
    }

    /**
     * 给子会话补一句话。
     *
     * 授权以父会话为准：子会话不在树上时适配器返回 `SESSION_NOT_FOUND`，客户端据此
     * 刷新清单，而不是把失败吞成"已发送"。
     */
    async prompt(context: AuthenticatedDeviceContext, command: SubagentPromptCommand, signal: AbortSignal): Promise<CommandReceipt> {
        await this.#authorize.authorizeSession(context, command.parent_session_id, 'control.session');
        if (command.parent_session_id === command.session_id) fail('INVALID_REQUEST');
        return this.#commands.execute(context, 'subagentPrompt', command, async () => {
            const requestId = this.#commands.requestId(context, command.command_id);
            const result = await this.#gateway.prompt(
                {
                    parent_session_id: command.parent_session_id,
                    session_id: command.session_id,
                    text: command.text,
                    mode: command.mode,
                    request_id: requestId,
                },
                signal
            );
            return { state: 'accepted', result };
        });
    }

    /**
     * 停掉子会话当前这一轮。
     *
     * @returns 命令回执；受理不代表目标已经停下。
     */
    async interrupt(context: AuthenticatedDeviceContext, command: SubagentInterruptCommand, signal: AbortSignal): Promise<CommandReceipt> {
        await this.#authorize.authorizeSession(context, command.parent_session_id, 'control.session');
        if (command.parent_session_id === command.session_id) fail('INVALID_REQUEST');
        return this.#commands.execute(context, 'subagentInterrupt', command, async () => {
            const result = await this.#gateway.interrupt(
                {
                    parent_session_id: command.parent_session_id,
                    session_id: command.session_id,
                },
                signal
            );
            return { state: 'applied', result };
        });
    }

    /** 写入缓存，并在超出上限时淘汰最旧的一条。 */
    #remember(rootSessionId: string, tree: SubagentTree): void {
        this.#trees.set(rootSessionId, { at: Date.now(), tree });
        if (this.#trees.size <= TREE_CACHE_LIMIT) return;
        let oldestKey: string | undefined;
        let oldestAt = Number.POSITIVE_INFINITY;
        for (const [key, entry] of this.#trees) {
            if (entry.at < oldestAt) {
                oldestAt = entry.at;
                oldestKey = key;
            }
        }
        if (oldestKey !== undefined) this.#trees.delete(oldestKey);
    }
}
