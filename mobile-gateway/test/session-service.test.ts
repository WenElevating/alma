import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionService } from '../src/sessions/session-service.ts';

import type { SessionAccess, SessionCommands, SessionGateway } from '../src/sessions/ports.ts';
import type { SessionSummary } from '../protocol/src/index.ts';
const deviceFields = { name: 'test', created_at: 1, revision: 1, revoked_at: null };
const context = { device_id: 'device', revision: 1, signal: new AbortController().signal };
function fixture() {
    const calls: unknown[] = [];
    let listCalls = 0;
    const rows: SessionSummary[] = [
        { session_id: 's', workspace_id: 'allowed', title: 'Session', updated_at: 1, run_state: 'idle', address: { kind: 'session', session_id: 's' } },
        { session_id: 'secret', workspace_id: 'denied', title: 'Secret', updated_at: 1, run_state: 'idle', address: { kind: 'session', session_id: 'secret' } },
        {
            session_id: 'child',
            workspace_id: 'allowed',
            title: 'Child',
            updated_at: 1,
            run_state: 'idle',
            address: { kind: 'subagent', parent_session_id: 's', session_id: 'child', mode: 'unknown' },
        },
    ];
    const access: SessionAccess = {
        current: () => ({ ...deviceFields, device_id: 'device', workspace_ids: ['allowed'], scopes: ['read.session', 'control.session'] }),
        require: (_ctx: unknown, _scope: unknown, workspace: string) => {
            if (workspace !== 'allowed') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
        },
    };
    const unused = async (): Promise<never> => {
        throw new Error('Unexpected session operation');
    };
    const gateway = {
        settings: unused,
        modelCatalog: unused,
        providers: unused,
        providerDetail: unused,
        usageOverview: unused,
        selectModel: unused,
        setApprovalPolicy: unused,
        permissionCatalog: unused,
        setPermissionPreset: unused,
        setPlanMode: unused,
        queueUpdate: unused,
        list: async () => {
            listCalls++;
            return rows;
        },
        // 授权走轻量端口：只需工作区归属 + 是否子代理（审查 R20）。
        authorizationSummary: async (sessionId: string) => {
            const row = rows.find((item: { session_id: string }) => item.session_id === sessionId);
            if (!row) return null;
            return {
                session_id: row.session_id,
                workspace_id: row.workspace_id,
                is_subagent: row.address.kind === 'subagent',
                address: row.address,
            };
        },
        workspaces: async () => [
            { workspace_id: 'allowed', title: 'A' },
            { workspace_id: 'denied', title: 'B' },
        ],
        create: async (request: { workspace_id: string; session_id?: string }) => {
            calls.push(request);
            return { session_id: 'created' };
        },
        // 详情走单会话投影：不得再为一行摘要扫全量列表（真机 p50 550ms 的元凶）。
        detail: async (sessionId: string) => ({
            title: rows.find((row: { session_id: string }) => row.session_id === sessionId)?.title ?? null,
            updated_at: 7,
            run_state: 'running' as const,
            run_token: 'run-one',
        }),
        prompt: async (request: unknown) => {
            calls.push(request);
            return { accepted: true as const };
        },
        interrupt: async (request: unknown) => {
            calls.push(request);
            return { accepted: true as const };
        },
        history: async () => ({ records: [], hasMore: false }),
        follow: async function* () {},
    };
    const commands: SessionCommands = {
        requestId: (ctx: typeof context, command: string) => `${ctx.device_id}:${command}`,
        execute: async (_ctx: unknown, kind: string, request, handler) => {
            calls.push(kind);
            return { command_id: request.command_id, ...(await handler()), error: null };
        },
    };
    return { service: new SessionService({ gateway, access, commands }), calls, listCalls: () => listCalls };
}

test('session and workspace listings filter unauthorized resources before returning', async () => {
    const { service } = fixture();
    assert.deepEqual(
        (await service.list(context)).map(row => row.session_id),
        ['s', 'child']
    );
    assert.deepEqual(
        (await service.workspaces(context)).map(row => row.workspace_id),
        ['allowed']
    );
    await assert.rejects(service.detail(context, 'secret'), { code: 'FORBIDDEN' });
    assert.equal((await service.detail(context, 's')).run_token, 'run-one');
});

test('详情只用单会话投影：不再触发全量会话列表', async () => {
    const { service, listCalls } = fixture();
    await service.list(context);
    assert.equal(listCalls(), 1, '列表本身当然要读一次');
    const detail = await service.detail(context, 's');
    assert.deepEqual(detail, {
        session_id: 's',
        workspace_id: 'allowed',
        title: 'Session',
        updated_at: 7,
        address: { kind: 'session', session_id: 's' },
        run_state: 'running',
        run_token: 'run-one',
        turn_started_at: null,
    });
    assert.equal(listCalls(), 1, 'detail 不得再扫全量列表（每 5 秒一次，是宿主的主要开销）');
});

test('详情在宿主给不出展示字段时回落到空标题/0，不抛错', async () => {
    // 用一个只给运行态的网关替身覆盖：标题/更新时间缺失时服务层必须补默认值。
    const unused = async (): Promise<never> => {
        throw new Error('Unexpected session operation');
    };
    const gateway = {
        settings: unused,
        modelCatalog: unused,
        providers: unused,
        providerDetail: unused,
        usageOverview: unused,
        selectModel: unused,
        setApprovalPolicy: unused,
        permissionCatalog: unused,
        setPermissionPreset: unused,
        setPlanMode: unused,
        queueUpdate: unused,
        list: async () => [],
        authorizationSummary: async () => ({ session_id: 's', workspace_id: 'allowed', is_subagent: false, address: { kind: 'session', session_id: 's' } }),
        workspaces: async () => [],
        detail: async () => ({ title: null, updated_at: null, run_state: 'idle', run_token: null, turn_started_at: null }),
    };
    const access: SessionAccess = {
        current: () => ({ ...deviceFields, device_id: 'device', workspace_ids: ['allowed'], scopes: ['read.session'] }),
        require: () => {},
    };
    const bare = new SessionService({ gateway: gateway as unknown as SessionGateway, access, commands: {} as SessionCommands });
    assert.deepEqual(await bare.detail(context, 's'), {
        session_id: 's',
        workspace_id: 'allowed',
        title: '',
        updated_at: 0,
        address: { kind: 'session', session_id: 's' },
        run_state: 'idle',
        run_token: null,
        turn_started_at: null,
    });
});

test('writes authorize before dispatch and reject subagent control', async () => {
    const { service, calls } = fixture();
    await assert.rejects(service.create(context, { command_id: 'c', workspace_id: 'denied' }), { code: 'FORBIDDEN' });
    await assert.rejects(service.prompt(context, { command_id: 'c', session_id: 'child', text: 'hi', mode: 'queue' }), { code: 'UNSUPPORTED_OPERATION' });
    assert.deepEqual(calls, []);
    assert.equal((await service.create(context, { command_id: 'create', workspace_id: 'allowed' })).state, 'applied');
});

test('create 把空白会话 id 转发给宿主（reuse-or-create，wire minor 10）', async () => {
    const { service, calls } = fixture();
    const receipt = await service.create(context, { command_id: 'c1', workspace_id: 'allowed', session_id: 'blank-1' });
    assert.equal(receipt.state, 'applied');
    assert.deepEqual(
        calls.filter(call => typeof call === 'object'),
        [{ workspace_id: 'allowed', session_id: 'blank-1' }]
    );
});

test('prompt forwards exact content and mode with stable scoped request identity', async () => {
    const { service, calls } = fixture();
    const command = { command_id: 'prompt', session_id: 's', text: 'Original text', mode: 'steer' as const };
    assert.equal((await service.prompt(context, command)).state, 'accepted');
    await service.prompt(context, command);
    const requests = calls.filter(call => typeof call === 'object') as { request_id: string }[];
    assert.equal(requests[0].request_id, requests[1].request_id);
    assert.deepEqual({ ...requests[0], request_id: '' }, { session_id: 's', request_id: '', text: command.text, mode: 'steer' });
});

// 这一层是白名单投影：网关算出的新字段必须在这里再转发一次，否则手机端永远收不到。
// 真机事故：网关 `detail()` 已经带 `stats`，服务层没转发，芯片一直是空的（wire minor 11）。
test('详情转发网关算出的统计（wire minor 11）', async () => {
    const stats = {
        speed: { tok_per_second: 200, decode_ms: 2000, decode_tokens: 400 },
        context: { used: 50000, window: 200000, percent: 25 },
        counts: { turns: 3, steps: 12 },
    };
    const unused = async (): Promise<never> => {
        throw new Error('Unexpected session operation');
    };
    const gateway = {
        settings: unused,
        modelCatalog: unused,
        providers: unused,
        providerDetail: unused,
        usageOverview: unused,
        selectModel: unused,
        setApprovalPolicy: unused,
        permissionCatalog: unused,
        setPermissionPreset: unused,
        setPlanMode: unused,
        queueUpdate: unused,
        list: async () => [],
        authorizationSummary: async () => ({ session_id: 's', workspace_id: 'allowed', is_subagent: false, address: { kind: 'session', session_id: 's' } }),
        workspaces: async () => [],
        detail: async () => ({ title: 'S', updated_at: 1, run_state: 'idle', run_token: null, stats }),
    };
    const access: SessionAccess = {
        current: () => ({ ...deviceFields, device_id: 'device', workspace_ids: ['allowed'], scopes: ['read.session'] }),
        require: () => {},
    };
    const service = new SessionService({ gateway: gateway as unknown as SessionGateway, access, commands: {} as SessionCommands });
    assert.deepEqual((await service.detail(context, 's')).stats, stats);
});

test('网关没有统计时详情整块省略 stats（老宿主/冷会话）', async () => {
    const { service } = fixture();
    assert.equal('stats' in (await service.detail(context, 's')), false);
});

// 结构性护栏：服务层是白名单投影，网关新增的任何字段都必须在这里出现。
// 不再逐个字段写断言——漏一个就红，比"再加一条 stats 用例"可靠。
test('网关投影里的每个字段都被服务层转发', async () => {
    const projection = {
        title: 'S',
        updated_at: 1,
        run_state: 'idle',
        run_token: null,
        turn_started_at: 9,
        pending_approvals: 2,
        plan: { active: true },
        queue: [],
        stats: { counts: { turns: 1, steps: 2 } },
    };
    const unused = async (): Promise<never> => {
        throw new Error('Unexpected session operation');
    };
    const gateway = {
        settings: unused,
        modelCatalog: unused,
        providers: unused,
        providerDetail: unused,
        usageOverview: unused,
        selectModel: unused,
        setApprovalPolicy: unused,
        permissionCatalog: unused,
        setPermissionPreset: unused,
        setPlanMode: unused,
        queueUpdate: unused,
        list: async () => [],
        authorizationSummary: async () => ({ session_id: 's', workspace_id: 'allowed', is_subagent: false, address: { kind: 'session', session_id: 's' } }),
        workspaces: async () => [],
        detail: async () => projection,
    };
    const access: SessionAccess = {
        current: () => ({ ...deviceFields, device_id: 'device', workspace_ids: ['allowed'], scopes: ['read.session'] }),
        require: () => {},
    };
    const service = new SessionService({ gateway: gateway as unknown as SessionGateway, access, commands: {} as SessionCommands });
    const detail = (await service.detail(context, 's')) as Record<string, unknown>;
    const missing = Object.keys(projection).filter(key => !(key in detail));
    assert.deepEqual(missing, [], `服务层漏转发：${missing.join(', ')}`);
});

test('interrupt forwards target token to authoritative Host comparison', async () => {
    const { service, calls } = fixture();
    assert.equal((await service.interrupt(context, { command_id: 'stop', session_id: 's', run_token: 'old-token' })).state, 'applied');
    assert.deepEqual(calls.at(-1), { session_id: 's', run_token: 'old-token' });
});

test('workspace_scope=all：授权之后新建的工作区与会话无需重新授权即可见', async () => {
    // 宿主当前注册表与会话列表在"授权之后"增长：all 必须按现算，selected 只能看到快照。
    const rows: SessionSummary[] = [
        { session_id: 'old', workspace_id: 'ws-old', title: 'Old', updated_at: 1, run_state: 'idle', address: { kind: 'session', session_id: 'old' } },
    ];
    const workspaces = [{ workspace_id: 'ws-old', title: 'old' }];
    const device: ReturnType<SessionAccess['current']> = {
        ...deviceFields,
        device_id: 'device',
        scopes: ['read.session'],
        workspace_ids: ['ws-old'],
        workspace_scope: 'all',
    };
    const access: SessionAccess = {
        current: () => device,
        require: () => {},
    };
    const unused = async (): Promise<never> => {
        throw new Error('Unexpected session operation');
    };
    const gateway = {
        settings: unused,
        modelCatalog: unused,
        providers: unused,
        providerDetail: unused,
        usageOverview: unused,
        selectModel: unused,
        setApprovalPolicy: unused,
        permissionCatalog: unused,
        setPermissionPreset: unused,
        setPlanMode: unused,
        queueUpdate: unused,
        list: async () => rows,
        workspaces: async () => workspaces,
    };
    const service = new SessionService({ gateway: gateway as unknown as SessionGateway, access, commands: {} as SessionCommands });

    // 授权之后，桌面新建了工作区并在里面开了会话。
    workspaces.push({ workspace_id: 'ws-new', title: 'new' });
    rows.push({
        session_id: 'new',
        workspace_id: 'ws-new',
        title: 'New',
        updated_at: 2,
        run_state: 'running',
        address: { kind: 'session', session_id: 'new' },
    });

    assert.deepEqual(
        (await service.list(context)).map(row => row.session_id),
        ['old', 'new']
    );
    assert.deepEqual(
        (await service.workspaces(context)).map(item => item.workspace_id),
        ['ws-old', 'ws-new']
    );

    // 同一份数据对快照授权的设备仍然不可见（回归护栏）。
    device.workspace_scope = 'selected';
    assert.deepEqual(
        (await service.list(context)).map(row => row.session_id),
        ['old']
    );
    assert.deepEqual(
        (await service.workspaces(context)).map(item => item.workspace_id),
        ['ws-old']
    );
});
