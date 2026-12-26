import { ProtocolError, type AuthenticatedDeviceContext, type ApprovalDecision, type ApprovalCard } from '../../protocol/src/index.ts';
import type { SessionService } from '../sessions/session-service.ts';
import type { CommandDispatcher } from '../commands/command-dispatcher.ts';
export interface ApprovalGateway {
    list(sessionId: string): ApprovalCard[];
    /** 每个会话当前待决审批数；列表页用它渲染「待审批」计数（wire minor 3）。 */
    counts(): Map<string, number>;
    decide(request: ApprovalDecision): Promise<{ status: string; outcome: string }>;
}
export class ApprovalService {
    private readonly gateway: ApprovalGateway;
    private readonly sessions: SessionService;
    private readonly commands: CommandDispatcher;
    constructor(gateway: ApprovalGateway, sessions: SessionService, commands: CommandDispatcher) {
        this.gateway = gateway;
        this.sessions = sessions;
        this.commands = commands;
    }
    async list(ctx: AuthenticatedDeviceContext, sessionId: string) {
        await this.sessions.authorizeSession(ctx, sessionId, 'read.session');
        return { items: this.gateway.list(sessionId) };
    }
    /**
     * 暴露给会话列表的待决计数（不鉴权：只返回数字，不含审批内容）。
     *
     * 列表本身已按设备可见工作区过滤，这里只补「有多少条在等我」，
     * 让手机在列表页就能看到徽标，不必逐会话拉审批卡片。
     */
    pendingCounts(): Map<string, number> {
        return this.gateway.counts();
    }
    async decide(ctx: AuthenticatedDeviceContext, request: ApprovalDecision) {
        await this.sessions.authorizeSession(ctx, request.session_id, 'respond.approval');
        return this.commands.execute(ctx, 'decide', request, async () => {
            try {
                return { state: 'applied', result: await this.gateway.decide(request) };
            } catch (error) {
                if (
                    error &&
                    typeof error === 'object' &&
                    'code' in error &&
                    typeof error.code === 'string' &&
                    /^(APPROVAL_|ACTION_|VERSION_|SCOPE_|EXPIRED|UNBOUND_)/.test(error.code)
                )
                    throw new ProtocolError(error.code);
                throw error;
            }
        });
    }
}
