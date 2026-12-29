// mobile.v1 的宿主无关方法表。
//
// DSH 的 TypertRemoteService 前端（remote-service.ts）与 zcode-host 的普通 HTTP
// 前端共用这一张表：前端只负责"谁在调用"——设备上下文解析、owner 判定、错误
// 映射到各自传输形状；参数校验与业务逻辑全部落在这里。新增前端不允许抄第二份
// handler；方法集漂移由 remote-actions.test.ts 的双向守卫拦截。
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
    parseTimelineOpenRequest,
    parseTimelinePageRequest,
    parseTimelineAroundRequest,
    parseTimelineBodyRequest,
    parseTimelineWatchRequest,
    fail,
    id,
    object,
    text,
    parseRequest,
    parseSyncRequest,
    parseAckRequest,
    parseDirectoryRequest,
    parseChangesRequest,
    parseChangeDiffRequest,
    negotiate,
    capabilitiesFor,
    scopes,
    ENDPOINT_CAPABILITY,
    ATTACHMENT_UPLOAD_CAPABILITY,
    HOST_IDENTITY_CAPABILITY,
    DIRECTORY_PAGE_SIZE_CAPABILITY,
    DIRECTORY_PAGE_MAX_SIZE,
    WORKSPACE_BROWSE_CAPABILITY,
    WORKSPACE_CREATE_CAPABILITY,
    WORKSPACE_PICK_CAPABILITY,
    parseLogTailArgs,
    parseLogBundleArgs,
    parseLogReportArgs,
    LOG_BUNDLE_RESPONSE_BUDGET,
    parseSubagentsRequest,
    parseSubagentPromptRequest,
    parseSubagentInterruptRequest,
    parseSubagentDetailRequest,
    SUBAGENT_TREE_CAPABILITY,
    parseTeamTasksRequest,
    TEAM_CAPABILITY,
    SESSION_GOAL_CAPABILITY,
    parseProviderDetailRequest,
    type AuthenticatedDeviceContext,
    type LogBundleArgs,
    type LogBundleResult,
    type Scope,
    type WorkspaceScope,
} from '../../protocol/src/index.ts';
import { scopesForPreset } from '../ui/contract.ts';
import { readStagedRelease, stageUpdate } from '../updates/update-staging.ts';
import { boundedStream } from '../events/bounded-stream.ts';
import { transportAdmission } from './admission.ts';
import { fitEntryWindow } from '../diagnostics/log-hub.ts';
import { page, readPageCursor, DIRECTORY_PAGE_BYTE_BUDGET } from './pagination.ts';
import type { CoreApplication } from '../core/application.ts';

/**
 * 一次调用的调用方信息；由前端在进入 handler 前组装好。
 *
 * `device` 只出现在设备方法里：前端解析失败就该以 UNAUTHORIZED 拒绝，而不是把
 * undefined 递进来。`freshen` 是长连接里的新鲜度探针——流方法跑几分钟，期间设备
 * 可能已被撤销，前端用它重走一遍上下文解析。
 */
export interface MobileRequestContext {
    readonly device: AuthenticatedDeviceContext;
    requireOwner(): void;
    readonly maxQueueBytes: number;
    freshen?(): void;
}

export interface MobileApiEntry {
    /** `owner` 方法只允许桌面本人调用；其余方法要求已配对设备。 */
    readonly access: 'device' | 'owner';
    /** 流方法：HTTP 走 NDJSON，mux 走每流一帧；handler 是异步生成器。 */
    readonly stream?: boolean;
    handler(app: CoreApplication, rc: MobileRequestContext, request: unknown, signal?: AbortSignal): unknown;
}

/** 更新/设备/配对等桌面本人 RPC 的统一入口形状：owner 校验在前端完成。 */
const owner =
    (handler: (app: CoreApplication, request: unknown) => unknown): MobileApiEntry['handler'] =>
    (app, rc, request) => {
        rc.requireOwner();
        return handler(app, request);
    };

/** 配对批准/授权变更共用的授权解析：scopes 白名单 + 工作区必须真实存在。 */
async function grants(
    app: CoreApplication,
    request: Record<string, unknown>
): Promise<{ scopes: Scope[]; workspaceIds: string[]; workspaceScope: WorkspaceScope }> {
    const granted = request.scopes ?? ['read.session'];
    const workspaces = request.workspace_ids;
    if (!Array.isArray(granted) || granted.some(scope => !scopes.includes(scope)) || !Array.isArray(workspaces)) return fail('INVALID_REQUEST');
    const ids = workspaces.map(id);
    const available = await app.gateway.workspaces();
    if (ids.some(workspace => !available.some(item => item.workspace_id === workspace))) return fail('FORBIDDEN');
    // 显式给出工作区列表的调用方要的是「就这些」：不随注册表增长。
    return { scopes: granted as Scope[], workspaceIds: ids, workspaceScope: 'selected' };
}
/** UI 只送 preset id；scopes 来自共享契约表，工作区固定为当前全部可用工作区。 */
async function presetGrants(app: CoreApplication, preset: unknown): Promise<{ scopes: Scope[]; workspaceIds: string[]; workspaceScope: WorkspaceScope }> {
    const presetScopes = scopesForPreset(preset);
    if (presetScopes === null) return fail('INVALID_REQUEST');
    const workspaceIds = (await app.gateway.workspaces()).map(item => item.workspace_id);
    // 预设的语义是「全部工作区」，不只是授权那一刻的全部：新工作区要能自动可见。
    return { scopes: presetScopes, workspaceIds, workspaceScope: 'all' };
}
/**
 * 解析 owner 传来的工作区范围。
 * @param value - 请求里的 `workspace_scope`。
 * @returns `all`/`selected`；缺省返回 null（沿用预设或显式授权给出的默认值）。
 */
function workspaceScopeOf(value: unknown): WorkspaceScope | null {
    if (value === undefined) return null;
    if (value === 'all' || value === 'selected') return value;
    return fail('INVALID_REQUEST');
}

/** 宿主部署的图片上限 → 线上形状；解析不到（老宿主）时整块省略。 */
function attachmentLimits(app: CoreApplication): { attachments?: Record<string, unknown> } {
    const limits = app.attachmentLimits?.();
    if (limits === undefined) return {};
    return {
        attachments: {
            max_image_bytes: limits.maxImageBytes,
            max_images: limits.maxImagesPerMessage,
            max_message_image_bytes: limits.maxMessageImageBytes,
            max_pixels: limits.maxImagePixels,
            max_dimension: limits.maxImageDimension,
            media_types: [...limits.mediaTypes],
        },
    };
}

/**
 * 组一份诊断包：宿主条目按设备归属过滤、按响应字节预算裁窗口，并顺带落一份合并文件。
 *
 * 响应受设备侧 `maxWireFrameBytes + 8 KiB` 约束，所以宁可截断尾部历史，
 * 也不让手机把整包判成契约违例。
 * @param app - 应用服务。
 * @param context - 调用方设备；`null` 表示 owner（全量）。
 * @param args - 已解析的入参（可能带手机端记录）。
 */
async function bundle(app: CoreApplication, context: AuthenticatedDeviceContext | null, args: LogBundleArgs): Promise<LogBundleResult> {
    const logs = app.logs;
    const deviceId = context?.device_id;
    const scoped = logs.entries(context === null || deviceId === undefined ? { max: 500 } : { deviceId, max: 500 });
    const hostEntries = fitEntryWindow(scoped, LOG_BUNDLE_RESPONSE_BUDGET - 1024);
    const clockProbe = { host_now: Date.now(), host_mono: Math.round(performance.now()) };
    const result: LogBundleResult = { bundle_id: randomUUID(), host_entries: hostEntries, host_build: app.logBuild, clock_probe: clockProbe };
    const dir = logs.dir;
    if (dir !== undefined) {
        const target = join(dir, `bundle-${result.bundle_id}.json`);
        try {
            await writeFile(
                target,
                JSON.stringify({ host_build: result.host_build, clock_probe: clockProbe, app: args.app ?? null, host_entries: hostEntries }),
                'utf8'
            );
            result.written_to = target;
        } catch {
            // 落盘失败不影响回传：手机上仍然拿得到条目。
        }
    }
    return result;
}

export const MOBILE_API: Readonly<Record<string, MobileApiEntry>> = {
    hello: {
        access: 'device',
        handler(app, rc, request) {
            const versions = object(request).supported_protocols;
            if (!Array.isArray(versions)) return fail('INVALID_REQUEST');
            const supported = versions.map(v => {
                const r = object(v);
                if (typeof r.major !== 'number' || typeof r.minor !== 'number') return fail('INVALID_REQUEST');
                return { major: r.major, minor: r.minor };
            });
            const negotiated = negotiate(supported);
            // 工作区管理能力由宿主端口决定：端口缺席或选择器不是 native 时对应位不下发，
            // 手机据此隐藏入口，而不是发一条必然失败的请求。
            const workspaceCaps = new Set(app.workspaces.capabilities(rc.device));
            const negotiatedCaps = capabilitiesFor(negotiated.minor);
            const caps = negotiatedCaps.filter(cap => {
                if (app.unavailableCapabilities?.includes(cap) === true) return false;
                // 工作区管理三位都由宿主端口决定：没有 browse 端口（如 ZCode）时不能只靠
                // 协商 minor 下发，否则手机渲染一个点开必然失败的入口。
                if (cap === WORKSPACE_CREATE_CAPABILITY || cap === WORKSPACE_PICK_CAPABILITY || cap === WORKSPACE_BROWSE_CAPABILITY) {
                    return workspaceCaps.has(cap);
                }
                return true;
            });
            return {
                ...negotiated,
                plugin: app.logBuild.plugin,
                capabilities: caps,
                ...(caps.includes('host-runtime-status') && app.hostRuntimeStatus ? { host_runtime_status: app.hostRuntimeStatus() } : {}),
                // minor 7 起顺带下发候选入口：手机据此刷新"这台桌面现在有哪些地址可用"，
                // 因此用户后开公网中继不必重新扫码。老客户端协商不到该能力，也就看不到这个键。
                ...(caps.includes(ENDPOINT_CAPABILITY) ? { endpoints: app.entryEndpoints() } : {}),
                // minor 9 起下发附件上限：手机上传前先本地校验，不把 6MB 的图传完才被 413。
                ...(caps.includes(ATTACHMENT_UPLOAD_CAPABILITY) ? attachmentLimits(app) : {}),
                // minor 32 起下发宿主身份：手机据此显示「这是哪台电脑」并按 id 区分同名机器。
                // 只在设备鉴权后的 hello 出现——未配对的调用方拿不到任何机器信息。
                ...(caps.includes(HOST_IDENTITY_CAPABILITY) ? { host: app.hostIdentity() } : {}),
                // minor 34 起下发目录分页的条数上限：手机据此决定 sessions / workspaces 的
                // page_size。老宿主会拒绝超过 100 的页，所以上限必须从 hello 里读。
                ...(caps.includes(DIRECTORY_PAGE_SIZE_CAPABILITY) ? { directory_page_size: DIRECTORY_PAGE_MAX_SIZE } : {}),
            };
        },
    },
    // 目录两处分页接受协商后的条数上限，并按字节预算切页：长标题不会把手机的
    // 单次响应撑破，客户端照常跟着 next_page_token 翻页。
    workspaces: {
        access: 'device',
        handler: async (app, rc, request) =>
            page(await app.sessions.workspaces(rc.device), request, item => item.workspace_id, undefined, DIRECTORY_PAGE_MAX_SIZE, DIRECTORY_PAGE_BYTE_BUDGET),
    },
    changes: { access: 'device', handler: (app, rc, request) => app.changes.list(rc.device, parseChangesRequest(request).workspace_id) },
    changeDiff: { access: 'device', handler: (app, rc, request) => app.changes.diff(rc.device, parseChangeDiffRequest(request)) },
    workspaceCreate: { access: 'device', handler: (app, rc, request) => app.workspaces.createInPlace(rc.device, request) },
    workspacePickBegin: { access: 'device', handler: (app, rc) => app.workspaces.pickBegin(rc.device) },
    workspacePickResult: { access: 'device', handler: (app, rc, request) => app.workspaces.pickResult(rc.device, request) },
    workspacePickCancel: { access: 'device', handler: (app, rc, request) => app.workspaces.pickCancel(rc.device, request) },
    workspaceAdopt: { access: 'device', handler: (app, rc, request) => app.workspaces.adopt(rc.device, request) },
    workspaceRoots: { access: 'device', handler: (app, rc) => app.workspaces.browseRoots(rc.device) },
    workspaceBrowse: { access: 'device', handler: (app, rc, request) => app.workspaces.browse(rc.device, request) },
    workspaceMkdir: { access: 'device', handler: (app, rc, request) => app.workspaces.mkdir(rc.device, request) },
    workspaceRegister: { access: 'device', handler: (app, rc, request) => app.workspaces.register(rc.device, request) },
    // 供应商管理（wire minor 36）：整台桌面的模型目录与累计用量，与会话无关，
    // 因此和设备作用域的工作区读一样不需要 `session_id`。能力位由 hello 协商下发。
    /** 供应商目录：一次宿主目录读取；失败原样上抛。 */
    providers: { access: 'device', handler: (app, rc) => app.sessions.providers(rc.device) },
    /** 单家供应商详情：未知 id 由网关回 INVALID_REQUEST，请求体只认 `provider_id`。 */
    providerDetail: { access: 'device', handler: (app, rc, request) => app.sessions.providerDetail(rc.device, parseProviderDetailRequest(request)) },
    /** 累计用量占比：宿主折叠全部会话，读不全时 `complete:false`，不返回残缺比例。 */
    usageOverview: { access: 'device', handler: (app, rc) => app.sessions.usageOverview(rc.device) },
    /**
     * 列表兜底读：一律等一次权威读取。
     *
     * 不再按"这台设备是否持有目录推送"推断可以复用旧快照：推送存活只证明运输，
     * 不证明数据新鲜。宿主读不出来时按既有错误封装上抛，客户端保留原列表并显示
     * 陈旧，而不是收到一份被标为成功的旧列表。
     *
     * 分页链：首屏做一次权威读并在 token 里带上链标识，同一链的后续页复用这份
     * 快照——否则四页就要把整份列表重算四遍（真机实测每遍约 1.4 秒）。链失效
     * （过期/跨设备/成员变更）时各自退回权威读，语义与单页读取一致。
     */
    sessions: {
        access: 'device',
        handler: async (app, rc, request) => {
            const read = await app.sessions.listForPage(rc.device, readPageCursor(request).chain);
            return page(read.items, request, item => item.session_id, read.chain, DIRECTORY_PAGE_MAX_SIZE, DIRECTORY_PAGE_BYTE_BUDGET);
        },
    },
    detail: { access: 'device', handler: (app, rc, request) => app.sessions.detail(rc.device, id(object(request).session_id)) },
    create: { access: 'device', handler: (app, rc, request) => app.sessions.create(rc.device, parseRequest('create', request)) },
    prompt: { access: 'device', handler: (app, rc, request) => app.sessions.prompt(rc.device, parseRequest('prompt', request)) },
    interrupt: { access: 'device', handler: (app, rc, request) => app.sessions.interrupt(rc.device, parseRequest('interrupt', request)) },
    /** 子智能体清单：一次返回整棵树；读不出来时 counted=false，客户端不显示角标。 */
    subagents: {
        access: 'device',
        handler: (app, rc, request, signal) => app.subagents.tree(rc.device, parseSubagentsRequest(request).session_id, signal ?? rc.device.signal),
    },
    /** 给子会话补一句话；受理即返回，不等于这一轮结束。 */
    subagentPrompt: {
        access: 'device',
        handler: (app, rc, request, signal) => app.subagents.prompt(rc.device, parseSubagentPromptRequest(request), signal ?? rc.device.signal),
    },
    /** 子代理详情与过程记录（只读）：挂在 subagent-tree 能力位下。 */
    subagentDetail: {
        access: 'device',
        handler: (app, rc, request, signal) => {
            if (app.unavailableCapabilities?.includes(SUBAGENT_TREE_CAPABILITY) === true) return fail('UNSUPPORTED_PROTOCOL');
            const req = parseSubagentDetailRequest(request);
            return app.subagents.detail(rc.device, req.session_id, req.subagent_id, signal ?? rc.device.signal);
        },
    },
    /** 停掉子会话当前这一轮；队列里的消息保留。 */
    subagentInterrupt: {
        access: 'device',
        handler: (app, rc, request, signal) => app.subagents.interrupt(rc.device, parseSubagentInterruptRequest(request), signal ?? rc.device.signal),
    },
    command: {
        access: 'device',
        handler: async (app, rc, request) => {
            const commandId = id(object(request).command_id);
            const target = app.commands.target(rc.device, commandId);
            if (!target) return null;
            if (target.session_id) await app.sessions.authorizeSession(rc.device, target.session_id, 'read.session');
            else if (target.workspace_id) app.access.require(rc.device, 'read.session', target.workspace_id);
            else return fail('FORBIDDEN');
            return app.commands.lookup(rc.device, commandId);
        },
    },
    settings: { access: 'device', handler: (app, rc, request) => app.sessions.settings(rc.device, id(object(request).session_id)) },
    modelCatalog: { access: 'device', handler: (app, rc, request) => app.sessions.modelCatalog(rc.device, id(object(request).session_id)) },
    selectModel: { access: 'device', handler: (app, rc, request) => app.sessions.selectModel(rc.device, parseRequest('selectModel', request)) },
    setApprovalPolicy: {
        access: 'device',
        handler: (app, rc, request) => app.sessions.setApprovalPolicy(rc.device, parseRequest('setApprovalPolicy', request)),
    },
    permissionCatalog: { access: 'device', handler: (app, rc, request) => app.sessions.permissionCatalog(rc.device, id(object(request).session_id)) },
    setPermissionPreset: {
        access: 'device',
        handler: (app, rc, request) => app.sessions.setPermissionPreset(rc.device, parseRequest('setPermissionPreset', request)),
    },
    setPlanMode: { access: 'device', handler: (app, rc, request) => app.sessions.setPlanMode(rc.device, parseRequest('setPlanMode', request)) },
    /** 团队协作读任务板（wire minor 28）：按需调用，不进 detail 热路径。 */
    teamTasks: {
        access: 'device',
        handler: (app, rc, request) => {
            if (app.unavailableCapabilities?.includes(TEAM_CAPABILITY) === true) return fail('UNSUPPORTED_PROTOCOL');
            return app.sessions.teamTasks(rc.device, parseTeamTasksRequest(request).session_id);
        },
    },
    /** 团队协作开关（wire minor 28）：能力位缺席时按不支持处理，不猜宿主版本。 */
    setTeamMode: {
        access: 'device',
        handler: (app, rc, request) => {
            if (app.unavailableCapabilities?.includes(TEAM_CAPABILITY) === true) return fail('UNSUPPORTED_PROTOCOL');
            return app.sessions.setTeamMode(rc.device, parseRequest('setTeamMode', request));
        },
    },
    /** 目标动作（wire minor 35）：直接落到宿主 GoalService，能力缺席时不猜。 */
    setGoal: {
        access: 'device',
        handler: (app, rc, request) => {
            if (app.unavailableCapabilities?.includes(SESSION_GOAL_CAPABILITY) === true) return fail('UNSUPPORTED_PROTOCOL');
            return app.sessions.setGoal(rc.device, parseRequest('setGoal', request));
        },
    },
    queueUpdate: { access: 'device', handler: (app, rc, request) => app.sessions.queueUpdate(rc.device, parseRequest('queueUpdate', request)) },
    approvals: { access: 'device', handler: (app, rc, request) => app.approvals.list(rc.device, id(object(request).session_id)) },
    decide: { access: 'device', handler: (app, rc, request) => app.approvals.decide(rc.device, parseRequest('decide', request)) },
    questions: { access: 'device', handler: (app, rc, request) => app.plans.questions(rc.device, id(object(request).session_id)) },
    answerPlan: { access: 'device', handler: (app, rc, request) => app.plans.answer(rc.device, parseRequest('answerPlan', request)) },
    /** 提问（wire minor 13）：读待回答的批次 + 一次回答。 */
    userQuestions: { access: 'device', handler: (app, rc, request) => app.questions.list(rc.device, id(object(request).session_id)) },
    answerQuestion: { access: 'device', handler: (app, rc, request) => app.questions.answer(rc.device, parseRequest('answerQuestion', request)) },
    /** 压缩较早的历史（wire minor 14）：与桌面 `/compact` 同一份手动压缩语义。 */
    compact: { access: 'device', handler: (app, rc, request) => app.compaction.compact(rc.device, parseRequest('compact', request)) },
    timelineOpen: {
        access: 'device',
        /** Reject disabled read models before invoking any host history operation. */
        handler(app, rc, request, signal) {
            if (app.timeline === null) {
                return fail('CAPABILITY_UNAVAILABLE');
            }
            return app.timeline.open(rc.device, parseTimelineOpenRequest(request), signal);
        },
    },
    timelinePage: {
        access: 'device',
        /** Continue a view only through its authenticated identity-bound cursor. */
        handler(app, rc, request, signal) {
            if (app.timeline === null) {
                return fail('CAPABILITY_UNAVAILABLE');
            }
            return app.timeline.page(rc.device, parseTimelinePageRequest(request), signal);
        },
    },
    timelineAround: {
        access: 'device',
        /** Jump by durable message identity rather than fetching all intermediate pages. */
        handler(app, rc, request, signal) {
            if (app.timeline === null) {
                return fail('CAPABILITY_UNAVAILABLE');
            }
            return app.timeline.around(rc.device, parseTimelineAroundRequest(request), signal);
        },
    },
    timelineBody: {
        access: 'device',
        /** Keep body reads bounded independently of raw event frame limits. */
        handler(app, rc, request, signal) {
            if (app.timeline === null) {
                return fail('CAPABILITY_UNAVAILABLE');
            }
            return app.timeline.body(rc.device, parseTimelineBodyRequest(request), signal);
        },
    },
    timelineWatch: {
        access: 'device',
        stream: true,
        /** Share existing transport admission and cancellation with the separate hint stream. */
        async *handler(app, rc, request, signal) {
            if (app.timeline === null) {
                return fail('CAPABILITY_UNAVAILABLE');
            }
            const source = await app.timeline.watch(rc.device, parseTimelineWatchRequest(request), signal);
            yield* source;
        },
    },
    history: {
        access: 'device',
        handler: (app, rc, request, signal) => {
            const r = object(request);
            const options: { before_seq?: number; through_seq?: number; max_messages?: number } = {};
            for (const key of ['before_seq', 'through_seq', 'max_messages'] as const) {
                if (r[key] !== undefined) {
                    if (typeof r[key] !== 'number') return fail('INVALID_REQUEST');
                    options[key] = r[key];
                }
            }
            return app.events.history(rc.device, id(r.session_id), options, signal ?? new AbortController().signal);
        },
    },
    follow: {
        access: 'device',
        stream: true,
        async *handler(app, rc, request, signal) {
            yield* app.events.follow(rc.device, id(object(request).session_id), signal);
        },
    },
    sync: {
        access: 'device',
        stream: true,
        async *handler(app, rc, request, signal) {
            yield* await app.sync.sync(rc.device, parseSyncRequest(request), signal);
        },
    },
    directory: {
        access: 'device',
        stream: true,
        async *handler(app, rc, request, signal) {
            // 能力位在 hello 里已经按 `unavailableCapabilities` 摘过：正常客户端不会来。
            const directory = app.directory;
            if (directory === undefined) {
                fail('UNSUPPORTED_PROTOCOL');
                return;
            }
            if (app.unavailableCapabilities?.includes('session-directory-stream') === true) {
                fail('UNSUPPORTED_PROTOCOL');
            }
            yield* directory.stream(rc.device, parseDirectoryRequest(request), signal ?? new AbortController().signal);
        },
    },
    ack: { access: 'device', handler: (app, rc, request) => app.sync.ack(rc.device, parseAckRequest(request)) },
    logTail: {
        access: 'device',
        stream: true,
        async *handler(app, rc, request, signal) {
            // 设备只看得到自己发起的条目：过滤在 hub 里按 device_id 做，越权直接 FORBIDDEN。
            const args = parseLogTailArgs(request);
            /** Charge both source callbacks and the independently pumped delivery queue. */
            const reserve = (bytes: number): (() => void) => transportAdmission.reserveBytes(rc.device.device_id, bytes).release;
            yield* boundedStream(
                inner => app.logs.follow(args, rc.device.device_id, inner, reserve),
                AbortSignal.any([rc.device.signal, signal ?? rc.device.signal]),
                rc.maxQueueBytes,
                () => rc.freshen?.(),
                reserve
            );
        },
    },
    logBundle: { access: 'device', handler: (app, rc, request) => bundle(app, rc.device, parseLogBundleArgs(request)) },
    logReport: { access: 'device', handler: (app, rc, request) => app.reports.report(rc.device, parseLogReportArgs(request)) },

    ownerWorkspaces: { access: 'owner', handler: owner(async app => ({ items: await app.gateway.workspaces() })) },
    /** 更新分发：当前暂存了哪个版本、目录在哪（owner-only，只读）。 */
    updateSource: {
        access: 'owner',
        handler: owner(async app => {
            const channel = 'stable';
            return {
                enabled: app.updateFeed !== null,
                dir: app.updateFeedRoot,
                channel,
                latest: await readStagedRelease(app.updateFeedRoot, channel),
            };
        }),
    },
    /**
     * 更新分发：把一个已构建的 APK 放进分发目录并写清单（owner-only）。
     *
     * 版本事实由 owner 提供（Node 不解析 APK 元信息），不降级、不覆盖同版本
     * 除非显式 `force`；清单原子替换，手机侧不会读到半份清单。
     */
    stageUpdate: {
        access: 'owner',
        handler: owner(async (app, request) => {
            const r = object(request);
            const versionCode = r.version_code;
            if (typeof versionCode !== 'number' || !Number.isInteger(versionCode) || versionCode <= 0 || versionCode > 2_000_000_000) {
                return fail('INVALID_REQUEST');
            }
            return stageUpdate({
                root: app.updateFeedRoot,
                channel: r.channel === undefined ? 'stable' : String(r.channel),
                apkPath: text(r.apk_path, 4096),
                versionCode,
                versionName: text(r.version_name, 64),
                notes: r.notes === undefined ? '' : text(r.notes, 8192),
                force: r.force === true,
                ...(typeof r.min_supported_version_code === 'number' && Number.isInteger(r.min_supported_version_code)
                    ? { minSupportedVersionCode: r.min_supported_version_code }
                    : {}),
            });
        }),
    },
    ownerLogs: { access: 'owner', handler: owner((app, request) => ({ items: app.logs.tail(parseLogTailArgs(request)) })) },
    ownerLogBundle: { access: 'owner', handler: owner((app, request) => bundle(app, null, parseLogBundleArgs(request))) },
    openPairing: {
        access: 'owner',
        handler: owner((app, request) => {
            // endpoint 由桌面宿主提供（其对外暴露的入口地址）；缺省时描述符不含 endpoint，手机转手动输入。
            const input = request === undefined || request === null ? {} : { endpoint: object(request).endpoint };
            return app.devices.openPairing(input as { endpoint?: string });
        }),
    },
    pendingPairings: { access: 'owner', handler: owner(app => ({ items: app.devices.pending() })) },
    approvePairing: {
        access: 'owner',
        handler: owner(async (app, request) => {
            const r = object(request);
            const granted =
                r.preset === undefined
                    ? await grants(app, r)
                    : r.workspace_scope === 'selected'
                      ? await grants(app, { ...r, scopes: scopesForPreset(r.preset) ?? fail('INVALID_REQUEST') })
                      : await presetGrants(app, r.preset);
            app.devices.approvePairing(id(r.request_id), granted.scopes, granted.workspaceIds, workspaceScopeOf(r.workspace_scope) ?? granted.workspaceScope);
            return { approved: true };
        }),
    },
    rejectPairing: {
        access: 'owner',
        handler: owner((app, request) => {
            app.devices.rejectPairing(id(object(request).request_id));
            return { rejected: true };
        }),
    },
    updateDeviceGrants: {
        access: 'owner',
        handler: owner(async (app, request) => {
            const r = object(request);
            const granted =
                r.preset === undefined
                    ? await grants(app, r)
                    : r.workspace_scope === 'selected'
                      ? await grants(app, { ...r, scopes: scopesForPreset(r.preset) ?? fail('INVALID_REQUEST') })
                      : await presetGrants(app, r.preset);
            app.devices.updateGrants(id(r.device_id), granted.scopes, granted.workspaceIds, workspaceScopeOf(r.workspace_scope) ?? granted.workspaceScope);
            return { updated: true };
        }),
    },
    devices: { access: 'owner', handler: owner(app => ({ items: app.devices.active() })) },
    /** 公网中继（高级设置）：配置、派生地址与 frpc 配置文本；token 永不回传。 */
    ownerTunnel: { access: 'owner', handler: owner(async app => ({ tunnel: await app.tunnel.report() })) },
    /** 公网中继：保存配置（可选 token），并让可信入口按新配置重建。 */
    ownerSetTunnel: { access: 'owner', handler: owner((app, request) => app.tunnel.save(request)) },
    /** 公网中继：真的走一遍公网入口，报告「这条路通不通」。 */
    /** 面板读的是 `{probe}`（见 OwnerRemote）；直接回裸探针会让「测试」永远报形状不符。 */
    ownerProbeTunnel: { access: 'owner', handler: owner(async (app, request) => ({ probe: await app.tunnel.probe(object(request).force === true) })) },
    revokeDevice: {
        access: 'owner',
        handler: owner((app, request) => {
            app.devices.revoke(id(object(request).device_id));
            return { revoked: true };
        }),
    },
    diagnostics: { access: 'owner', handler: owner(app => app.diagnostics()) },
};

/** 设备方法/owner 方法的名字集合（守卫测试与 zcode 前端路由共用）。 */
export const MOBILE_DEVICE_METHODS: ReadonlySet<string> = new Set(
    Object.entries(MOBILE_API)
        .filter(([, e]) => e.access === 'device')
        .map(([k]) => k)
);
export const MOBILE_OWNER_METHODS: ReadonlySet<string> = new Set(
    Object.entries(MOBILE_API)
        .filter(([, e]) => e.access === 'owner')
        .map(([k]) => k)
);
/**
 * 以流形式下发的方法：HTTP 走 NDJSON，mux 走每流一帧。
 *
 * **必须由方法表派生**，不能另抄一份字面量：传输前端若漏登记一个 stream 方法，
 * 手机发来的流请求会被当作普通 RPC 交给网关，得到
 * `stream Remote methods must be opened through the stream carrier`
 * （wire 17 的 `directory` 就这样静默失效过：能力位说支持，实际每次连接都失败）。
 */
export const MOBILE_STREAM_METHODS: ReadonlySet<string> = new Set(
    Object.entries(MOBILE_API)
        .filter(([, e]) => e.stream === true)
        .map(([k]) => k)
);

/** Alma-specific owner controls stay outside the DSH plugin's registered method set. */
export const ALMA_MOBILE_API: typeof MOBILE_API = {
    ...MOBILE_API,
    ownerApprovalPolicy: { access: 'owner', handler: owner(app => app.approvalPolicy?.status() ?? fail('FORBIDDEN')) },
    ownerSetApprovalPolicy: {
        access: 'owner',
        handler: owner((app, request) => {
            const enabled = object(request).enabled;
            if (typeof enabled !== 'boolean') return fail('INVALID_REQUEST');
            return app.approvalPolicy?.status(enabled) ?? fail('FORBIDDEN');
        }),
    },
};
