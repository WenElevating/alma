// 提问的业务装配（wire minor 13）：鉴权 + 命令幂等 + 网关回答。
//
// 与 `PlanService` 并列而不是合并：计划审阅的读卡走 `read.session`、决策走
// `respond.approval`，而普通提问的**读**和**写**是同一件事的两半（面板上看到的问题
// 就是你要回答的那条），所以这里两条路径都用同一个"替用户拍板"的作用域。
import { fail, type AnswerQuestionCommand, type AuthenticatedDeviceContext } from '../../protocol/src/index.ts';
import type { CommandDispatcher } from '../commands/command-dispatcher.ts';
import type { SessionService } from '../sessions/session-service.ts';
import type { QuestionGateway } from './ports.ts';

export class QuestionService {
    readonly #gateway: QuestionGateway;
    readonly #sessions: SessionService;
    readonly #commands: CommandDispatcher;

    constructor(gateway: QuestionGateway, sessions: SessionService, commands: CommandDispatcher) {
        this.#gateway = gateway;
        this.#sessions = sessions;
        this.#commands = commands;
    }

    /** 某会话当前待回答的提问批次（手机按审批节奏轮询）。 */
    async list(context: AuthenticatedDeviceContext, sessionId: string) {
        await this.#sessions.authorizeSession(context, sessionId, 'read.session');
        return { items: this.#gateway.listQuestions(sessionId) };
    }

    /**
     * 回答一次提问。
     *
     * `already_decided` 也按 applied 返回：卡片已经没了（桌面先答 / 已超时），手机据此
     * 撤卡并提示"桌面已处理"，而不是报错重试。
     */
    async answer(context: AuthenticatedDeviceContext, request: AnswerQuestionCommand) {
        await this.#sessions.authorizeSession(context, request.session_id, 'respond.approval');
        return this.#commands.execute(context, 'answerQuestion', request, async () => {
            await this.#sessions.authorizeSession(context, request.session_id, 'respond.approval');
            const result = await this.#gateway.answerQuestions(request);
            if (result.status === 'not_found') return fail('QUESTION_NOT_FOUND');
            if (result.status === 'scope_mismatch' || result.status === 'version_mismatch') return fail('QUESTION_MISMATCH');
            return { state: 'applied', result };
        });
    }
}
