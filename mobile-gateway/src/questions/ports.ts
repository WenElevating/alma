// 提问/计划审阅的网关端口。
//
// 计划审阅（plan-review）与普通提问（wire minor 13）在宿主侧是同一条问答
// waterfall 的两种形态，所以共用一个端口；宿主差异（DSH 的 user-questions、
// 其他宿主的对应机制）由 integrations/<host>/ 下的网关实现吸收。
import type { AnswerPlanCommand, AnswerQuestionCommand, PlanReviewCard, UserQuestionCard } from '../../protocol/src/index.ts';

export interface QuestionGateway {
    /** 某会话当前待决的计划审阅卡（手机轮询用）。 */
    list(sessionId: string): PlanReviewCard[];
    /** 一次审阅决策；返回 `applied | already_decided | version_mismatch | scope_mismatch | not_found`。 */
    decide(request: AnswerPlanCommand): Promise<{ status: string; outcome: string }>;
    /** 某会话当前待回答的提问批次（wire minor 13）；没有返回空数组。 */
    listQuestions(sessionId: string): UserQuestionCard[];
    /** 回答一次提问（或 `cancel` 关闭它）；返回与 {@link decide} 相同的状态词。 */
    answerQuestions(request: AnswerQuestionCommand): Promise<{ status: string; outcome: string }>;
}
