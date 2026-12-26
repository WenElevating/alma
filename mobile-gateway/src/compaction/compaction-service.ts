// 压缩的业务装配（wire minor 14）：鉴权 + 命令幂等 + 网关执行 + 回执整形。
//
// 与 `QuestionService` / `PlanService` 并列而不是合并：每个"会改会话状态"的动作
// 自己决定作用域、自己的失败码、自己的回执字段；共用的是同一层 `CommandDispatcher`
// （幂等、回执落库、崩溃后对账）与同一套 `authorizeSession`。
//
// 为什么作用域是 `control.session` 而不是 `respond.approval`：压缩会**重写历史**
// 并消耗一次模型调用，属于控制类操作，与 `/plan`、`prompt` 同级。
import { fail, type AuthenticatedDeviceContext, type CommandReceipt, type CompactCommand } from '../../protocol/src/index.ts';
import type { CommandDispatcher } from '../commands/command-dispatcher.ts';
import type { SessionService } from '../sessions/session-service.ts';
import type { CompactionContext, CompactionGateway } from './ports.ts';

/** 回执里的成功载荷：手机据此措辞（条数 / token / 压缩前后上下文）。 */
interface CompactResult {
    compacted: boolean;
    history_items?: number;
    tokens?: number;
    context_before?: CompactionContext;
    context_after?: CompactionContext;
    /** 回执是自由形状的 map（`CommandReceipt.result`），索引签名让它可被直接装进去。 */
    [key: string]: unknown;
}

export class CompactionService {
    readonly #gateway: CompactionGateway;
    readonly #sessions: SessionService;
    readonly #commands: CommandDispatcher;

    constructor(gateway: CompactionGateway, sessions: SessionService, commands: CommandDispatcher) {
        this.#gateway = gateway;
        this.#sessions = sessions;
        this.#commands = commands;
    }

    /**
     * 压缩一个会话较早的历史。
     *
     * 幂等由 `command_id` 保证：手机重发同一条命令只会拿回上一次的回执，
     * 不会再压一次——压缩既贵又改历史，重放必须是"看结果"而不是"再做一遍"。
     *
     * 回执里的 `context_before` / `context_after` 是**压缩前压后各读一次投影**的结果，
     * 手机因此能说"上下文 78% → 21%"，而不必再单独发一次 detail 请求。
     */
    async compact(context: AuthenticatedDeviceContext, request: CompactCommand): Promise<CommandReceipt> {
        const summary = await this.#sessions.authorizeSession(context, request.session_id, 'control.session');
        // 子代理会话没有"自己的上下文压力"概念，压缩它没有意义（控制类操作的既有约定）。
        if (summary.is_subagent) fail('UNSUPPORTED_OPERATION');
        return this.#commands.execute(context, 'compact', request, async () => {
            // 命令内再鉴权一次：外层与执行之间可能刚好发生设备撤销。
            await this.#sessions.authorizeSession(context, request.session_id, 'control.session');
            const before = await this.#gateway.context(request.session_id);
            const outcome = await this.#gateway.compact(request.session_id, context.signal);
            switch (outcome.kind) {
                case 'unavailable':
                    return fail('COMPACT_UNAVAILABLE');
                case 'busy':
                    // 宿主本来就会拒绝，这里保持"可重试"语义，不记账成失败。
                    return fail('COMPACT_BUSY');
                case 'cancelled':
                case 'failed':
                    return fail('COMPACT_FAILED');
                case 'nothing':
                    return { state: 'applied', result: { compacted: false } satisfies CompactResult };
                case 'compacted': {
                    const after = await this.#gateway.context(request.session_id);
                    const result: CompactResult = {
                        compacted: true,
                        ...(outcome.items === undefined ? {} : { history_items: outcome.items }),
                        ...(outcome.tokens === undefined ? {} : { tokens: outcome.tokens }),
                        ...(before === undefined ? {} : { context_before: before }),
                        ...(after === undefined ? {} : { context_after: after }),
                    };
                    return { state: 'applied', result };
                }
            }
        });
    }
}
