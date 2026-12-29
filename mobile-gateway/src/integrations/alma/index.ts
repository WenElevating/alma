/**
 * Alma 宿主适配器装配入口。
 *
 * 按 `dsh-remote` 的宿主边界约定，把 Alma 的 HTTP/WS 客户端、物化日志与四个
 * 必需网关（会话/审批/提问/压缩）装配成 `ApplicationGateways`；核心服务与传输
 * 前端仍由 `createApplication` 与 `alma-host.ts` 统一装配，不复制第二套业务。
 *
 * @module dsh-remote/integrations/alma
 */
import type { ApplicationGateways, RemoteConfig } from '../../core/application.ts';
import { AlmaHttpClient } from './client/http.ts';
import type { AlmaSocketLike } from './client/ws.ts';
import { normalizeAlmaConfig, type AlmaAdapterConfig } from './config.ts';
import { AlmaApprovalGateway } from './gateway/approvals.ts';
import { AlmaAttachmentGateway } from './gateway/attachments.ts';
import { ALMA_UNAVAILABLE_CAPABILITIES } from './gateway/capabilities.ts';
import { AlmaCompactionGateway } from './gateway/compaction.ts';
import { AlmaQuestionGateway } from './gateway/questions.ts';
import { AlmaRuntime } from './gateway/runtime.ts';
import { AlmaWorkspaces } from './gateway/workspaces.ts';
import { AlmaSessionGateway } from './gateway/session.ts';
import { AlmaSubagentGateway } from './gateway/subagents.ts';

/** 构造 Alma 网关的选项。 */
export interface AlmaGatewaysOptions {
    workspaceOptions?: Pick<RemoteConfig, 'workspaceBrowseScope' | 'workspaceBrowseMaxEntries'>;
    /** 适配器配置（baseUrl 等）。 */
    config: Partial<AlmaAdapterConfig>;
    /** 测试注入的 HTTP 客户端。 */
    http?: AlmaHttpClient;
    /** 测试注入的线程事件 socket。 */
    threadSocket?: AlmaSocketLike;
    /** 测试注入的审批 handoff socket。 */
    approvalSocket?: AlmaSocketLike;
    /** 测试注入的提问 handoff socket。 */
    questionSocket?: AlmaSocketLike;
    /** 可选的 prompt journal 持久化。 */
    deliveryPath?: string;
    /** 上传图片的内容寻址目录；省略时只存内存。 */
    attachmentsDir?: string;
    ackTimeoutMs?: number;
    /** 审批/提问兜底轮询间隔（毫秒）；默认 1000；0 关闭轮询（测试用）。 */
    pollIntervalMs?: number;
    /** 诊断日志；不记录消息正文。 */
    log?: (message: string) => void;
    /** 时间源；测试可注入固定时钟。 */
    now?: () => number;
}

/** 装配完成的 Alma 网关集合与生命周期句柄。 */
export interface AlmaGateways {
    /** 交给 `createApplication` 的网关集合。 */
    gateways: ApplicationGateways;
    /** 共享运行时。 */
    runtime: AlmaRuntime;
    /** 会话网关（host 的 reconcilePrompt 等也用它）。 */
    session: AlmaSessionGateway;
    /** 审批网关。 */
    approvals: AlmaApprovalGateway;
    /** 提问网关。 */
    questions: AlmaQuestionGateway;
    /** 图片附件网关。 */
    attachments: AlmaAttachmentGateway;
    /** 压缩网关。 */
    compaction: AlmaCompactionGateway;
    /** 关闭所有网关与 socket；可重复调用。 */
    close(): Promise<void>;
}

/**
 * 创建 Alma 宿主适配器。
 *
 * @param options - 配置、注入依赖、journal 与日志。
 * @returns 网关集合与关闭句柄。
 */
export function createAlmaGateways(options: AlmaGatewaysOptions): AlmaGateways {
    const config = normalizeAlmaConfig(options.config);
    const runtime = new AlmaRuntime({
        config,
        ...(options.http === undefined ? {} : { http: options.http }),
        ...(options.threadSocket === undefined ? {} : { threadSocket: options.threadSocket }),
        ...(options.log === undefined ? {} : { log: options.log }),
        ...(options.now === undefined ? {} : { now: options.now }),
    });
    const pollIntervalMs = options.pollIntervalMs ?? 15_000;
    const approvals = new AlmaApprovalGateway({
        runtime,
        pollIntervalMs,
        ...(options.approvalSocket === undefined ? {} : { socket: options.approvalSocket }),
    });
    const questions = new AlmaQuestionGateway({
        runtime,
        pollIntervalMs,
        ...(options.questionSocket === undefined ? {} : { socket: options.questionSocket }),
    });
    const compaction = new AlmaCompactionGateway(runtime);
    const attachments = new AlmaAttachmentGateway({
        http: runtime.http,
        ...(options.attachmentsDir === undefined ? {} : { storeDir: options.attachmentsDir }),
        ...(options.now === undefined ? {} : { now: options.now }),
    });
    const session = new AlmaSessionGateway({
        runtime,
        approvals,
        questions,
        attachments,
        ...(options.deliveryPath === undefined ? {} : { deliveryPath: options.deliveryPath }),
        ...(options.ackTimeoutMs === undefined ? {} : { ackTimeoutMs: options.ackTimeoutMs }),
        ...(options.log === undefined ? {} : { log: options.log }),
    });
    const workspaces = new AlmaWorkspaces(runtime.http, options.workspaceOptions);
    runtime.start();
    let closed = false;
    return {
        gateways: {
            ...(process.platform === 'win32' ? { workspaceAdmin: workspaces, workspaceBrowse: workspaces } : {}),
            session,
            approval: approvals,
            question: questions,
            compaction,
            subagent: new AlmaSubagentGateway(runtime),
        },
        runtime,
        session,
        approvals,
        questions,
        attachments,
        compaction,
        async close() {
            if (closed) return;
            closed = true;
            session.close();
            approvals.close();
            questions.close();
            runtime.close();
        },
    };
}

/** Only interrupted requests with a durable identity are eligible for reconciliation. */
export function almaReconcilePrompt(session: AlmaSessionGateway) {
    return (command: { session_id?: string }, requestId: string) => session.reconcilePrompt(requestId, command.session_id);
}

/** 重新导出能力缺口声明，供 `alma-host.ts` 传入 `unavailableCapabilities`。 */
export { ALMA_UNAVAILABLE_CAPABILITIES };
