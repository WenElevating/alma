/**
 * Alma 提问网关：`/api/handoff/user-questions` + WS → `QuestionGateway`。
 *
 * 计划审阅（plan-review）在 M1 不实现：`list()` 恒为空，`decide()` 返回
 * `not_found`，对应能力位由宿主层隐藏。普通提问映射为 `UserQuestionCard`，
 * 问题 id 固定为 `<requestId>:<index>`，回答时按 index 还原为 Alma 要求的
 * 数组顺序；`cancel` 映射为关闭面板。
 *
 * @module dsh-remote/integrations/alma/questions
 */
import type { AnswerPlanCommand, AnswerQuestionCommand, PlanReviewCard, UserQuestionAnswerItem, UserQuestionCard } from '../../../../protocol/src/index.ts';
import type { QuestionGateway } from '../../../questions/ports.ts';
import { AlmaSocket, almaWsUrl, type AlmaSocketLike } from '../client/ws.ts';
import { parseQuestionRequest, type AlmaQuestionRequest } from '../client/types.ts';
import { throwAlmaError } from '../mapping/errors.ts';
import { CARD_VERSION, toQuestionCard } from '../mapping/session.ts';
import type { AlmaRuntime } from './runtime.ts';

/** 构造提问网关的选项。 */
export interface AlmaQuestionGatewayOptions {
    /** 共享运行时。 */
    runtime: AlmaRuntime;
    /** 兜底轮询间隔（毫秒）；默认 1000；设为 0 关闭轮询。 */
    pollIntervalMs?: number;
    /** 测试注入的 handoff socket。 */
    socket?: AlmaSocketLike;
}

/** 待回答提问的内部记录。 */
interface PendingQuestion {
    /** Alma 原始请求。 */
    request: AlmaQuestionRequest;
    /** 首次观察到的时间。 */
    askedAt: number;
}

/**
 * Alma 提问网关。
 */
export class AlmaQuestionGateway implements QuestionGateway {
    /** 共享运行时。 */
    readonly #runtime: AlmaRuntime;
    /** 待回答提问表。 */
    readonly #pending = new Map<string, PendingQuestion>();
    /** 已决/已消失请求记录。 */
    readonly #resolved = new Map<string, string>();
    /** 兜底轮询定时器。 */
    #timer: NodeJS.Timeout | undefined;
    /** handoff WS 连接。 */
    readonly #socket: AlmaSocketLike | null;
    /** 进行中的刷新请求。 */
    #refreshing: Promise<void> | null = null;
    /** 是否已关闭。 */
    #closed = false;

    /**
     * 创建网关并开始监听。
     *
     * @param options - 运行时、轮询间隔与 socket 注入。
     */
    constructor(options: AlmaQuestionGatewayOptions) {
        this.#runtime = options.runtime;
        if (options.socket !== undefined) {
            this.#socket = options.socket;
        } else if (this.#runtime.config.liveEvents) {
            this.#socket = new AlmaSocket({
                url: almaWsUrl(this.#runtime.config.baseUrl, '/ws/handoff/user-questions'),
                onFrame: frame => this.#onFrame(frame.data),
                onOpen: () => {
                    void this.refresh().catch(() => {});
                },
                log: message => this.#runtime.log(`question socket: ${message}`),
                minDelayMs: this.#runtime.config.reconnectMinMs,
                maxDelayMs: this.#runtime.config.reconnectMaxMs,
            });
        } else {
            this.#socket = null;
        }
        this.#socket?.start();
        const poll = options.pollIntervalMs ?? 1_000;
        if (poll > 0) {
            this.#timer = setInterval(() => {
                void this.refresh().catch(error => this.#runtime.log(`question refresh failed: ${error instanceof Error ? error.message : 'unknown'}`));
            }, poll);
            this.#timer.unref?.();
        }
        void this.refresh().catch(error => this.#runtime.log(`question initial refresh failed: ${error instanceof Error ? error.message : 'unknown'}`));
    }

    /**
     * 从 Alma 拉取待回答提问并对齐本地表。
     */
    async refresh(): Promise<void> {
        if (this.#closed) return;
        if (this.#refreshing !== null) return this.#refreshing;
        this.#refreshing = (async () => {
            const startedAt = this.#runtime.now();
            let requests: AlmaQuestionRequest[];
            try {
                requests = await this.#runtime.http.listQuestions();
            } catch (error) {
                this.#runtime.log(`question list failed: ${error instanceof Error ? error.message : 'unknown'}`);
                return;
            }
            if (this.#closed) return;
            const seen = new Set<string>();
            const now = this.#runtime.now();
            for (const request of requests) {
                seen.add(request.requestId);
                if (!this.#pending.has(request.requestId)) {
                    this.#pending.set(request.requestId, { request, askedAt: now });
                }
            }
            for (const [requestId, pending] of Array.from(this.#pending.entries())) {
                if (seen.has(requestId)) continue;
                // GET 发出后才由 WS show 到达的请求不在这次快照里：不能把新请求误判为已解决。
                if (pending.askedAt > startedAt) continue;
                this.#pending.delete(requestId);
                if (!this.#resolved.has(requestId)) this.#resolved.set(requestId, 'already_decided');
            }
        })();
        try {
            await this.#refreshing;
        } finally {
            this.#refreshing = null;
        }
    }

    /**
     * 计划审阅卡列表（M1 不支持）。
     *
     * @param _sessionId - 会话 id。
     * @returns 空数组。
     */
    list(_sessionId: string): PlanReviewCard[] {
        return [];
    }

    /**
     * 计划审阅决策（M1 不支持）。
     *
     * @param request - 审阅决策。
     * @returns `not_found` 或 `already_decided`。
     */
    async decide(request: AnswerPlanCommand): Promise<{ status: string; outcome: string }> {
        return this.#resolved.has(request.question_id)
            ? { status: 'already_decided', outcome: 'already_decided' }
            : { status: 'not_found', outcome: 'not_found' };
    }

    /**
     * 每个会话的待回答提问数。
     *
     * @returns 会话 id → 数量。
     */
    counts(): Map<string, number> {
        const counts = new Map<string, number>();
        for (const pending of this.#pending.values()) {
            const sessionId = pending.request.threadId;
            if (sessionId === '') continue;
            counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1);
        }
        return counts;
    }

    /**
     * 列出某会话的待回答提问卡。
     *
     * @param sessionId - 会话 id。
     * @returns 提问卡列表。
     */
    listQuestions(sessionId: string): UserQuestionCard[] {
        const cards: UserQuestionCard[] = [];
        for (const pending of this.#pending.values()) {
            if (pending.request.threadId !== sessionId) continue;
            cards.push(toQuestionCard(pending.request, pending.askedAt));
        }
        return cards;
    }

    /**
     * 回答或取消一次提问。
     *
     * @param request - 回答命令。
     * @returns `applied` / `already_decided` / `not_found` / `version_mismatch` / `scope_mismatch`。
     */
    async answerQuestions(request: AnswerQuestionCommand): Promise<{ status: string; outcome: string }> {
        const pending = this.#pending.get(request.question_id);
        if (pending === undefined) {
            return this.#resolved.has(request.question_id)
                ? { status: 'already_decided', outcome: 'already_decided' }
                : { status: 'not_found', outcome: 'not_found' };
        }
        if (request.session_id !== pending.request.threadId) return { status: 'scope_mismatch', outcome: 'scope_mismatch' };
        if (request.version !== CARD_VERSION) return { status: 'version_mismatch', outcome: 'version_mismatch' };
        const action = request.cancel === true ? 'cancel' : 'accept';
        const answers = action === 'accept' ? this.#alignAnswers(pending.request, request.answers) : undefined;
        try {
            await this.#runtime.http.respondQuestion(request.question_id, action, answers);
        } catch (error) {
            const status = (error as { status?: number } | undefined)?.status;
            if (status === 409) {
                this.#pending.delete(request.question_id);
                this.#resolved.set(request.question_id, 'already_decided');
                return { status: 'already_decided', outcome: 'already_decided' };
            }
            if (status === 404) {
                this.#pending.delete(request.question_id);
                this.#resolved.set(request.question_id, 'not_found');
                return { status: 'not_found', outcome: 'not_found' };
            }
            throwAlmaError(error, 'QUESTION_NOT_FOUND');
        }
        this.#pending.delete(request.question_id);
        this.#resolved.set(request.question_id, action);
        return { status: 'applied', outcome: action === 'cancel' ? 'cancelled' : 'answered' };
    }

    /** 关闭网关：停轮询与 WS。 */
    close(): void {
        this.#closed = true;
        if (this.#timer !== undefined) {
            clearInterval(this.#timer);
            this.#timer = undefined;
        }
        this.#socket?.close();
    }

    /**
     * 把手机按问题 id 提交的答案对齐为 Alma 的数组顺序。
     *
     * @param request - Alma 提问请求。
     * @param answers - 手机提交的答案项。
     * @returns 与问题数组等长、逐项对齐的答案。
     */
    #alignAnswers(request: AlmaQuestionRequest, answers: readonly UserQuestionAnswerItem[]): { selected: string[]; custom?: string }[] {
        return request.questions.map((_question, index) => {
            const id = `${request.requestId}:${index}`;
            const match = answers.find(answer => answer.id === id) ?? answers[index];
            if (match === undefined) return { selected: [] };
            const selected = Array.isArray(match.selected) ? [...match.selected] : [];
            const custom = typeof match.custom === 'string' && match.custom.trim() !== '' ? match.custom : undefined;
            return { selected, ...(custom === undefined ? {} : { custom }) };
        });
    }

    /**
     * 处理 handoff WS 帧。
     *
     * @param data - 帧数据。
     */
    #onFrame(data: unknown): void {
        const record = data as Record<string, unknown> | undefined;
        const type = typeof record?.type === 'string' ? record.type : '';
        if (type === 'show') {
            const request = parseQuestionRequest(record?.request);
            if (request === null) return;
            if (!this.#pending.has(request.requestId)) {
                this.#pending.set(request.requestId, { request, askedAt: this.#runtime.now() });
            }
            return;
        }
        if (type === 'resolved') {
            const decision = record?.decision as Record<string, unknown> | undefined;
            const requestId = typeof decision?.requestId === 'string' ? decision.requestId : '';
            if (requestId === '') return;
            this.#pending.delete(requestId);
            this.#resolved.set(requestId, typeof decision?.action === 'string' ? decision.action : 'resolved');
        }
    }
}
