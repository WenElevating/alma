// 计划审阅的业务装配：鉴权 + 命令幂等 + 网关决策。
// 读卡走 read.session；做决策走 respond.approval（与审批同一个"替用户拍板"的能力位）。
import { fail, type AnswerPlanCommand, type AuthenticatedDeviceContext } from '../../protocol/src/index.ts';
import type { CommandDispatcher } from '../commands/command-dispatcher.ts';
import type { SessionService } from '../sessions/session-service.ts';
import type { QuestionGateway } from '../questions/ports.ts';

export class PlanService {
    private readonly gateway: QuestionGateway;
    private readonly sessions: SessionService;
    private readonly commands: CommandDispatcher;
    constructor(gateway: QuestionGateway, sessions: SessionService, commands: CommandDispatcher) {
        this.gateway = gateway;
        this.sessions = sessions;
        this.commands = commands;
    }

    /** 当前会话待决的计划审阅卡（手机按审批节奏轮询）。 */
    async questions(context: AuthenticatedDeviceContext, sessionId: string) {
        await this.sessions.authorizeSession(context, sessionId, 'read.session');
        return { items: this.gateway.list(sessionId) };
    }

    /**
     * 一次审阅决策。
     *
     * `already_decided` 也返回 applied：卡片已经没了，手机据此撤卡并提示
     * "桌面已处理"，而不是报错重试。
     */
    async answer(context: AuthenticatedDeviceContext, request: AnswerPlanCommand) {
        await this.sessions.authorizeSession(context, request.session_id, 'respond.approval');
        return this.commands.execute(context, 'answerPlan', request, async () => {
            await this.sessions.authorizeSession(context, request.session_id, 'respond.approval');
            const result = await this.gateway.decide(request);
            if (result.status === 'not_found') return fail('QUESTION_NOT_FOUND');
            if (result.status === 'scope_mismatch' || result.status === 'version_mismatch') return fail('QUESTION_MISMATCH');
            return { state: 'applied', result };
        });
    }
}
