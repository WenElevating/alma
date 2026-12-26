/**
 * Alma 工具审批网关：`/api/handoff/tool-approvals` + WS → `ApprovalGateway`。
 *
 * Alma 的审批请求没有版本号与动作绑定哈希，适配器在收到请求时生成稳定 version
 * 与 action_hash（见 `mapping/session.ts`），决策时重新校验，防止请求被替换或
 * 过期卡片继续生效。待决表通过 WS `show`/`resolved` 增量更新，并用低频 GET
 * 兜底（WS 不可用或 Go/Node 重启后重新对齐）。
 *
 * @module dsh-remote/integrations/alma/approvals
 */
import type { RemoteDatabase } from '../../../storage/database.ts';
import type { DeviceService } from '../../../devices/device-service.ts';
import { allowsWorkspace } from '../../../access/workspace-grant.ts';
import { workspaceIdOf } from '../mapping/session.ts';
import {
    fail,
    type AuthenticatedDeviceContext,
    type ApprovalPolicyState,
    type ApprovalPolicy,
    type ApprovalCard,
    type ApprovalDecision,
} from '../../../../protocol/src/index.ts';
import type { ApprovalGateway } from '../../../approvals/approval-service.ts';
import { AlmaSocket, almaWsUrl, type AlmaSocketLike } from '../client/ws.ts';
import { parseApprovalRequest, type AlmaApprovalRequest } from '../client/types.ts';
import { throwAlmaError } from '../mapping/errors.ts';
import { approvalActionHash, CARD_VERSION, toApprovalCard } from '../mapping/session.ts';
import type { AlmaRuntime } from './runtime.ts';

/** Alma 审批默认窗口（与 Alma 默认 24 小时一致）。 */
const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/** 构造审批网关的选项。 */
export interface AlmaApprovalGatewayOptions {
    /** 共享运行时（HTTP 客户端、配置、日志、时钟）。 */
    runtime: AlmaRuntime;
    /** 兜底轮询间隔（毫秒）；默认 1000；设为 0 关闭轮询（测试用）。 */
    pollIntervalMs?: number;
    /** 卡片过期窗口（毫秒）。 */
    ttlMs?: number;
    /** 测试注入的 handoff socket。 */
    socket?: AlmaSocketLike;
}

/** 待决审批的内部记录。 */
interface PendingApproval {
    /** Alma 原始请求。 */
    request: AlmaApprovalRequest;
    /** 首次观察到的时间。 */
    receivedAt: number;
    /** 卡片过期时间。 */
    expiresAt: number;
}

/**
 * Alma 工具审批网关。
 */
export class AlmaApprovalGateway implements ApprovalGateway {
    /** 共享运行时。 */
    readonly #runtime: AlmaRuntime;
    /** 待决审批表。 */
    readonly #pending = new Map<string, PendingApproval>();
    /** 已决/已消失请求的结局记录（重复 decide 返回 already_decided）。 */
    readonly #resolved = new Map<string, string>();
    /** 允许自动批准的会话集合（`approval_policy=never`）。 */
    #policy?: { database: RemoteDatabase; devices: DeviceService };
    readonly #responding = new Set<string>();

    /** Only claimed devices with a live refresh grant participate, even when the phone is offline. */
    bindPolicy(database: RemoteDatabase, devices: DeviceService) {
        this.#policy = { database, devices };
        return {
            status: (enabled?: boolean) => {
                if (enabled !== undefined) {
                    database.metaSet('alma.auto', String(enabled));
                    database.audit('alma.auto.changed', null, null, { enabled });
                }
                const count = this.#grants().length;
                const on = database.metaGet('alma.auto') !== 'false';
                return { enabled: on, active: on && count > 0, eligible_devices: count };
            },
        };
    }

    /** Check the current revision immediately before each decision. */
    #grants(workspace?: string) {
        if (!this.#policy || this.#closed) return [];
        const { devices, database } = this.#policy;
        const live = database.connection.prepare(
            "SELECT 1 FROM credentials WHERE device_id=? AND revision=? AND kind='refresh' AND consumed_at IS NULL AND expires_at>? LIMIT 1"
        );
        return devices
            .active()
            .filter(
                device =>
                    device.scopes.includes('control.session') &&
                    device.scopes.includes('respond.approval') &&
                    device.scopes.includes('read.session') &&
                    (workspace === undefined || allowsWorkspace(device, workspace)) &&
                    live.get(device.device_id, device.revision, Date.now()) !== undefined
            );
    }

    /** Report one effective policy for desktop and mobile, with per-caller edit authority. */
    policy(sid: string, workspace: string, ctx?: AuthenticatedDeviceContext, change?: ApprovalPolicy): ApprovalPolicyState {
        const db = this.#policy?.database;
        const grants = this.#grants(workspace);
        const editable = ctx !== undefined && !ctx.signal.aborted && grants.some(d => d.device_id === ctx.device_id && d.revision === ctx.revision);
        const enabled = db !== undefined && db.metaGet('alma.auto') !== 'false';
        const key = 'alma.approval.' + JSON.stringify([workspace, sid]);
        if (change !== undefined) {
            if (!editable || !enabled || !db) return fail('FORBIDDEN');
            db.metaSet(key, change);
            db.audit('alma.policy.changed', ctx.device_id, null, { workspace, sid, change });
        }
        if (!enabled) return { effective: 'ask', source: 'owner_disabled', can_change: false };
        if (!grants.length) return { effective: 'ask', source: 'no_grant', can_change: false };
        const override = db.metaGet(key);
        return { effective: override === 'ask' ? 'ask' : 'never', source: override ? 'explicit' : 'default', can_change: editable };
    }
    /** 卡片过期窗口。 */
    readonly #ttlMs: number;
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
     * @param options - 运行时、轮询间隔、TTL 与 socket 注入。
     */
    constructor(options: AlmaApprovalGatewayOptions) {
        this.#runtime = options.runtime;
        this.#ttlMs = options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
        if (options.socket !== undefined) {
            this.#socket = options.socket;
        } else if (this.#runtime.config.liveEvents) {
            this.#socket = new AlmaSocket({
                url: almaWsUrl(this.#runtime.config.baseUrl, '/ws/handoff/tool-approvals'),
                onFrame: frame => this.#onFrame(frame.data),
                onOpen: () => {
                    void this.refresh().catch(() => {});
                },
                log: message => this.#runtime.log(`approval socket: ${message}`),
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
                void this.refresh().catch(error => this.#runtime.log(`approval refresh failed: ${error instanceof Error ? error.message : 'unknown'}`));
            }, poll);
            this.#timer.unref?.();
        }
        void this.refresh().catch(error => this.#runtime.log(`approval initial refresh failed: ${error instanceof Error ? error.message : 'unknown'}`));
    }

    /**
     * 从 Alma 拉取待决审批并对齐本地表。
     *
     * 已从 Alma 列表消失的请求按已解决处理（桌面可能已批准/拒绝/超时）。
     */
    async refresh(): Promise<void> {
        if (this.#closed) return;
        if (this.#refreshing !== null) return this.#refreshing;
        this.#refreshing = (async () => {
            const startedAt = this.#runtime.now();
            let requests: AlmaApprovalRequest[];
            try {
                requests = await this.#runtime.http.listApprovals();
            } catch (error) {
                this.#runtime.log(`approval list failed: ${error instanceof Error ? error.message : 'unknown'}`);
                return;
            }
            if (this.#closed) return;
            const seen = new Set<string>();
            const now = this.#runtime.now();
            for (const request of requests) {
                seen.add(request.requestId);
                if (!this.#pending.has(request.requestId)) {
                    this.#pending.set(request.requestId, {
                        request,
                        receivedAt: now,
                        expiresAt: now + this.#ttlMs,
                    });
                }
            }
            for (const [requestId, pending] of Array.from(this.#pending.entries())) {
                if (seen.has(requestId)) continue;
                // GET 发出后才由 WS show 到达的请求不在这次快照里：不能把新请求误判为已解决。
                if (pending.receivedAt > startedAt) continue;
                this.#pending.delete(requestId);
                if (!this.#resolved.has(requestId)) this.#resolved.set(requestId, 'already_decided');
            }
            const autoApprovals: Promise<void>[] = [];
            for (const pending of Array.from(this.#pending.values())) {
                const task = this.#maybeAutoApprove(pending.request);
                if (task !== undefined) autoApprovals.push(task);
            }
            await Promise.all(autoApprovals);
        })();
        try {
            await this.#refreshing;
        } finally {
            this.#refreshing = null;
        }
    }

    /**
     * 列出某会话的待决审批卡。
     *
     * @param sessionId - 会话 id。
     * @returns 审批卡列表。
     */
    list(sessionId: string): ApprovalCard[] {
        this.#prune();
        const cards: ApprovalCard[] = [];
        for (const pending of this.#pending.values()) {
            if (pending.request.threadId !== sessionId) continue;
            cards.push(toApprovalCard(pending.request, pending.expiresAt));
        }
        return cards;
    }

    /**
     * 每个会话的待决审批数。
     *
     * @returns 会话 id → 数量。
     */
    counts(): Map<string, number> {
        this.#prune();
        const counts = new Map<string, number>();
        for (const pending of this.#pending.values()) {
            const sessionId = pending.request.threadId;
            if (sessionId === '') continue;
            counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1);
        }
        return counts;
    }

    /**
     * 回答一条审批。
     *
     * @param decision - 设备提交的决策（含版本与动作哈希）。
     * @returns `applied` / `already_decided` / `not_found` / `version_mismatch` / `scope_mismatch`。
     */
    async decide(decision: ApprovalDecision): Promise<{ status: string; outcome: string }> {
        this.#prune();
        const pending = this.#pending.get(decision.approval_id);
        if (pending === undefined) {
            return this.#resolved.has(decision.approval_id)
                ? { status: 'already_decided', outcome: 'already_decided' }
                : { status: 'not_found', outcome: 'not_found' };
        }
        if (decision.session_id !== pending.request.threadId) return { status: 'scope_mismatch', outcome: 'scope_mismatch' };
        if (decision.version !== CARD_VERSION) return { status: 'version_mismatch', outcome: 'version_mismatch' };
        const expectedHash = approvalActionHash(pending.request);
        if (decision.decision === 'allow_once' && decision.action_hash !== expectedHash) {
            return { status: 'scope_mismatch', outcome: 'scope_mismatch' };
        }
        if (decision.action_hash !== null && decision.action_hash !== expectedHash) {
            return { status: 'scope_mismatch', outcome: 'scope_mismatch' };
        }
        if (this.#responding.has(decision.approval_id)) return fail('UNAVAILABLE');
        this.#responding.add(decision.approval_id);
        const action = decision.decision === 'allow_once' ? 'allow_once' : 'deny';
        try {
            await this.#runtime.http.respondApproval(decision.approval_id, action);
        } catch (error) {
            const status = (error as { status?: number } | undefined)?.status;
            if (status === 409) {
                this.#pending.delete(decision.approval_id);
                this.#resolved.set(decision.approval_id, 'already_decided');
                return { status: 'already_decided', outcome: 'already_decided' };
            }
            if (status === 404) {
                this.#pending.delete(decision.approval_id);
                this.#resolved.set(decision.approval_id, 'not_found');
                return { status: 'not_found', outcome: 'not_found' };
            }
            throwAlmaError(error, 'APPROVAL_NOT_FOUND');
        } finally {
            this.#responding.delete(decision.approval_id);
        }
        this.#pending.delete(decision.approval_id);
        this.#resolved.set(decision.approval_id, action);
        return { status: 'applied', outcome: action === 'allow_once' ? 'allowed' : 'denied' };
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
     * 处理 handoff WS 帧。
     *
     * @param data - 帧数据。
     */
    #onFrame(data: unknown): void {
        const record = data as Record<string, unknown> | undefined;
        const type = typeof record?.type === 'string' ? record.type : '';
        if (type === 'show') {
            const request = parseApprovalRequest(record?.request);
            if (request === null) return;
            if (!this.#pending.has(request.requestId)) {
                const now = this.#runtime.now();
                this.#pending.set(request.requestId, { request, receivedAt: now, expiresAt: now + this.#ttlMs });
            }
            void this.#maybeAutoApprove(request)?.catch(error => {
                this.#runtime.log(`auto approve failed: ${error instanceof Error ? error.message : 'unknown'}`);
            });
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

    /**
     * 如果会话允许自动批准，立即提交 allow_once 并移除待决项。
     *
     * @param request - 审批请求。
     */
    async #maybeAutoApprove(request: AlmaApprovalRequest): Promise<void> {
        const id = request.requestId;
        if (!this.#policy || this.#closed || this.#responding.has(id) || this.#resolved.has(id) || !request.threadId) return;
        if (!['bash', 'ptc', 'acp'].includes(request.source)) return;
        if (request.source === 'acp' && request.metadata.supportsAllowOnce !== true) return;
        if (/askuserquestion|exitplanmode|plan_approval|requestuserinput/i.test(String(request.metadata.toolName ?? ''))) return;
        this.#responding.add(id);
        try {
            const thread = await this.#runtime.threadRow(request.threadId);
            const pending = this.#pending.get(id);
            if (
                !thread ||
                this.#closed ||
                !pending ||
                pending.expiresAt <= this.#runtime.now() ||
                approvalActionHash(pending.request) !== approvalActionHash(request)
            )
                return;
            const workspace = workspaceIdOf(thread);
            const policy = this.policy(thread.id, workspace);
            const grant = this.#grants(workspace)[0];
            if (policy.effective !== 'never' || !grant) return;
            const audit = (outcome: string) => {
                if (!this.#closed)
                    this.#policy?.database.audit('alma.tool.auto', grant.device_id, null, {
                        requestId: id,
                        workspace,
                        source: policy.source,
                        outcome,
                    });
            };
            audit('requested');
            try {
                await this.#runtime.http.respondApproval(id, 'allow_once');
                this.#pending.delete(id);
                this.#resolved.set(id, 'allow_once');
                audit('allowed');
            } catch {
                audit('unconfirmed');
            }
        } finally {
            this.#responding.delete(id);
        }
    }

    /** 清理已过期的本地待决项。 */
    #prune(): void {
        while (this.#resolved.size > 2048) {
            const oldest = this.#resolved.keys().next();
            if (oldest.done) break;
            this.#resolved.delete(oldest.value);
        }
        const now = this.#runtime.now();
        for (const [requestId, pending] of this.#pending) {
            if (pending.expiresAt <= now) {
                this.#pending.delete(requestId);
                this.#resolved.set(requestId, 'expired');
            }
        }
    }
}
