import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { loadAcpSdk } from './acp-sdk';
import { AgentStages, prepareAgent, validAgentEffort } from './agent-preparation';
import { invalidateAcpModelReadback, type AcpConfigOption } from './acp-session-model';

/** A local, idle ACP provider with a confirmed permission and a live child. */
function fixture() {
    const options = ['build', 'plan'];
    const raw = {
        sessionId: 's',
        currentModelId: 'model',
        setModel: vi.fn(async () => {}),
        connection: { setSessionMode: vi.fn() },
        agentProcess: { exitCode: null as number | null, signalCode: null, killed: false },
        sessionResponse: { sessionId: 's', modes: { currentModeId: 'build', availableModes: options.map(id => ({ id })) } },
    };
    const config = { cwd: 'work', command: 'zcode-acp', args: [], agentContextMode: 'native' as const, mcpServers: [] };
    const start = vi.fn(async () => {});
    const verify = vi.fn();
    const input = {
        model: 'model',
        effort: null,
        permission: 'build',
        command: 'zcode-acp',
        raw,
        current: { config, activePrompts: 0, handlerSetUp: true },
        config: { ...config, savedAgentSession: 's' },
        confirm: true,
        start,
        verify,
        requireBlank: vi.fn(),
        stages: new AgentStages(),
        meta: { agentPermission: 'build', agentOptions: options, agentEfforts: [] },
        changingAgent: false,
        resetting: false,
    };
    return { input, raw, verify, start };
}

describe('Agent preparation', () => {
    it('reports each completed stage without letting a failed progress subscriber break a settings write', async () => {
        const { input } = fixture();
        const onStage = vi.fn((stage: string) => {
            if (stage === 'model') throw new Error('subscriber disconnected');
        });
        const stages = new AgentStages(onStage);
        await prepareAgent({ ...input, confirm: false, stages });
        expect(onStage.mock.calls.flat()).toEqual(['initialize', 'model', 'effort', 'permission']);
        expect(Object.keys(stages.ms)).toEqual(onStage.mock.calls.flat());
    });

    async function warmAgent() {
        const { input, raw } = fixture();
        const options = (model: string, effort: string): AcpConfigOption[] => [
            { id: 'model', currentValue: model, options: [{ value: 'model' }, { value: 'other' }] },
            { id: 'reasoning_effort', currentValue: effort, options: [{ value: 'low' }, { value: 'high' }] },
        ];
        const set = vi.fn(async ({ configId, value }: { configId: string; value: string }) => ({
            // ZCode reselecting the same model resets its level.
            configOptions: configId === 'model' ? options(value, 'low') : options('model', value),
        }));
        const response = Object.assign(raw.sessionResponse, { configOptions: options('other', 'low') });
        Object.assign(raw.connection, { setSessionConfigOption: set });
        const client = { __almaSessionUpdatePatched: true };
        Object.assign(raw, { client });
        const initial = await prepareAgent({ ...input, confirm: false, permission: undefined });
        if (initial.reused) throw new Error('Expected settings write');
        const meta = { ...initial.permissions, agentEfforts: initial.efforts, agentEffort: initial.confirmed };
        set.mockClear();
        return { request: { ...input, confirm: false, effort: 'high', meta }, response, client, set, options };
    }

    it('changes only the exact effort on a proven warm session and leaves the same permission alone', async () => {
        const { request, set } = await warmAgent();
        const result = await prepareAgent(request);
        expect(result).toMatchObject({ confirmed: 'high', efforts: ['low', 'high'], permissions: { agentPermission: 'build' } });
        expect(set).toHaveBeenCalledExactlyOnceWith({ sessionId: 's', configId: 'reasoning_effort', value: 'high' });
        expect(request.raw.connection.setSessionMode).not.toHaveBeenCalled();
        await prepareAgent({ ...request, meta: { ...request.meta, agentEffort: 'high' } });
        expect(set).toHaveBeenCalledTimes(1);
    });

    it('never confirms stale settings after an unsolicited configuration change, then rechecks by explicit write', async () => {
        const { request, set } = await warmAgent();
        invalidateAcpModelReadback(request.raw);
        const confirm = { ...request, confirm: true, effort: 'low' };
        await expect(prepareAgent(confirm)).rejects.toThrow('Live Agent settings changed');
        expect(set).not.toHaveBeenCalled();
        await prepareAgent({ ...confirm, confirm: false });
        expect(set).toHaveBeenCalledExactlyOnceWith({ sessionId: 's', configId: 'model', value: 'model' });
        await expect(prepareAgent(confirm)).resolves.toEqual({ reused: true });
    });

    it('does not treat an earlier readback as first-send confirmation on a replaced client', async () => {
        const { request, set, client } = await warmAgent();
        Object.assign(request.raw, { client: { ...client } });
        await expect(prepareAgent({ ...request, confirm: true, effort: 'low' })).rejects.toThrow('Live Agent settings changed');
        expect(set).not.toHaveBeenCalled();
    });

    it('never exits a plan that arrived during an effort-only write', async () => {
        const { request, set, options } = await warmAgent();
        set.mockImplementationOnce(async () => {
            request.raw.sessionResponse.modes.currentModeId = 'plan';
            return { configOptions: options('model', 'high') };
        });
        await expect(prepareAgent(request)).rejects.toThrow('Permission changed');
        expect(request.raw.connection.setSessionMode).not.toHaveBeenCalled();
    });

    /** A cold ZCode thread that confirmed `yolo`: the write starts the session, which resumes at the Agent default. */
    async function coldAfterCompaction() {
        const { input, raw, start } = fixture();
        const options = (effort: string): AcpConfigOption[] => [
            { id: 'model', currentValue: 'model', options: [{ value: 'model' }, { value: 'other' }] },
            { id: 'reasoning_effort', currentValue: effort, options: [{ value: 'low' }, { value: 'high' }] },
        ];
        const set = vi.fn(async ({ configId, value }: { configId: string; value: string }) => ({
            configOptions: configId === 'model' ? options('low') : options(value),
        }));
        Object.assign(raw.sessionResponse, { configOptions: options('low') });
        Object.assign(raw.connection, { setSessionConfigOption: set });
        Object.assign(raw, { client: { __almaSessionUpdatePatched: true } });
        const modes = ['build', 'guarded', 'plan', 'yolo'];
        raw.sessionResponse.modes.availableModes = modes.map(id => ({ id }));
        raw.sessionResponse.modes.currentModeId = 'build';
        Object.assign(input.meta, { agentPermission: 'yolo', agentOptions: modes, agentPermissionRevision: 3 });
        input.current.handlerSetUp = false;
        start.mockImplementation(async () => {
            input.current.handlerSetUp = true;
        });
        // The phone changes only the effort, as it does right after a native compaction.
        return { request: { ...input, confirm: false, permission: undefined, effort: 'high' }, raw, set, modes };
    }

    it('takes back the confirmed permission on the session an effort-only write starts', async () => {
        const { request, raw, set, modes } = await coldAfterCompaction();
        const result = await prepareAgent(request);
        expect(result).toMatchObject({
            reused: false,
            confirmed: 'high',
            permissions: { agentPermission: 'yolo', agentOptions: modes, agentPermissionRevision: 3 },
        });
        expect(set).toHaveBeenCalledExactlyOnceWith({ sessionId: 's', configId: 'reasoning_effort', value: 'high' });
        expect(raw.connection.setSessionMode).toHaveBeenCalledExactlyOnceWith({ sessionId: 's', modeId: 'yolo' });
    });

    it.each(['plan', 'removed', 'refused', 'live'])(
        'still rejects an effort-only write when the resumed session cannot take back the permission: %s',
        async change => {
            const { request, raw, set } = await coldAfterCompaction();
            if (change === 'plan') raw.sessionResponse.modes.currentModeId = 'plan';
            if (change === 'removed') raw.sessionResponse.modes.availableModes.pop();
            if (change === 'refused') raw.connection.setSessionMode.mockRejectedValueOnce(new Error('mode refused'));
            if (change === 'live') {
                // A session that was already running keeps a change Alma never confirmed.
                request.current.handlerSetUp = true;
            }
            await expect(prepareAgent(request)).rejects.toThrow();
            expect(set).toHaveBeenLastCalledWith({ sessionId: 's', configId: 'reasoning_effort', value: 'high' });
            expect(raw.connection.setSessionMode.mock.calls.length).toBe(change === 'refused' ? 1 : 0);
        }
    );

    it('does not publish an unconfirmed effort when a settings response arrives on a replaced connection with the same session id', async () => {
        const { request, set, options } = await warmAgent();
        set.mockImplementationOnce(async () => {
            request.raw.connection = { ...request.raw.connection };
            return { configOptions: options('model', 'high') };
        });
        await expect(prepareAgent(request)).rejects.toThrow('Agent binding changed');
        expect(request.raw.connection.setSessionMode).not.toHaveBeenCalled();
    });

    it.each(['connection', 'client', 'handler', 'catalog', 'permission', 'launch', 'local'])('revalidates the model when %s invalidates the readback', async change => {
        const { request, response, client, set } = await warmAgent();
        if (change === 'connection') request.raw.connection = { ...request.raw.connection };
        if (change === 'client') Object.assign(request.raw, { client: { ...client } });
        if (change === 'handler') client.__almaSessionUpdatePatched = false;
        if (change === 'catalog') response.configOptions[0].options?.pop();
        if (change === 'permission') request.meta.agentOptions = ['build'];
        if (change === 'launch') request.config.cwd = 'other';
        if (change === 'local') response.configOptions = structuredClone(response.configOptions);
        await prepareAgent(request);
        expect(set).toHaveBeenNthCalledWith(1, { sessionId: 's', configId: 'model', value: 'model' });
    });

    it('does not turn a stale selection into another effort after switching models', async () => {
        const { request, set } = await warmAgent();
        await expect(prepareAgent({ ...request, model: 'other', effort: 'medium' })).rejects.toThrow('Effort mismatch');
        expect(set).toHaveBeenCalledExactlyOnceWith({ sessionId: 's', configId: 'model', value: 'other' });
        expect(request.raw.connection.setSessionMode).not.toHaveBeenCalled();
    });

    it.each(['model', 'effort'])('does not confirm a managed %s from a local fallback when the adapter omitted configOptions', async target => {
        const { request, set } = await warmAgent();
        set.mockResolvedValueOnce({} as never);
        await expect(prepareAgent({ ...request, model: target === 'model' ? 'other' : 'model' })).rejects.toThrow();
        expect(request.raw.connection.setSessionMode).not.toHaveBeenCalled();
    });

    it('rejects an effort response that silently changes the selected model', async () => {
        const { request, set, options } = await warmAgent();
        set.mockResolvedValueOnce({ configOptions: options('other', 'high') });
        await expect(prepareAgent(request)).rejects.toThrow('Model mismatch');
        expect(request.raw.connection.setSessionMode).not.toHaveBeenCalled();
    });

    it('validates a matching live binding without starting or rewriting it', async () => {
        const { input, raw, start, verify } = fixture();
        expect(await prepareAgent(input)).toEqual({ reused: true });
        expect(verify).toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
        expect(raw.connection.setSessionMode).not.toHaveBeenCalled();
    });

    it('confirms the first send after switching ZCode models with different context windows', async () => {
        const { input, raw, start } = fixture();
        const model = 'opencode-go-chat:deepseek-v4.1-flash';
        const options = (currentValue: string) => [
            { id: 'model', currentValue },
            { id: 'reasoning_effort', currentValue: 'max', options: [{ value: 'high' }, { value: 'max' }] },
        ];
        const setSessionConfigOption = vi.fn(async ({ value }: { value: string }) => ({ configOptions: options(value) }));
        Object.assign(raw.sessionResponse, { configOptions: options('official-bigmodel-coding-plan:GLM-5.4') });
        raw.sessionResponse.modes.availableModes.push({ id: 'guarded' });
        Object.assign(raw.connection, { setSessionConfigOption });
        const current = { ...input.current, config: { ...input.current.config, compactWindow: 500_000 } };
        const config = { ...input.config, compactWindow: 1_000_000 };
        const selection = { ...input, model, effort: 'max', permission: 'guarded', current, config };
        const written = await prepareAgent({ ...selection, confirm: false });
        if (written.reused) throw new Error('Expected settings write');
        const meta = { ...written.permissions, agentEfforts: written.efforts, agentEffort: written.confirmed };
        expect(await prepareAgent({ ...selection, meta })).toEqual({ reused: true });
        expect(start).toHaveBeenCalledTimes(1);
        expect(setSessionConfigOption).toHaveBeenCalledTimes(1);
        expect(raw.connection.setSessionMode).toHaveBeenCalledTimes(1);
        expect(raw.connection.setSessionMode).toHaveBeenCalledWith({ sessionId: 's', modeId: 'guarded' });
        expect(current.config.compactWindow).toBe(500_000);
        expect(config.compactWindow).toBe(1_000_000);
    });

    it('still rejects a stale model or a changed launch environment when the window changes', async () => {
        const { input, raw, start } = fixture();
        const config = { ...input.config, compactWindow: 500_000 };
        await expect(prepareAgent({ ...input, config, model: 'different' })).rejects.toThrow('Live Agent settings changed');
        const apiProviderEnv = { OPENAI_BASE_URL: 'http://localhost:1234' };
        await expect(prepareAgent({ ...input, config: { ...config, apiProviderEnv } })).rejects.toThrow('Agent binding changed');
        expect(start).not.toHaveBeenCalled();
        expect(raw.setModel).not.toHaveBeenCalled();
        expect(raw.connection.setSessionMode).not.toHaveBeenCalled();
    });

    it('never applies stale permissions during first-send validation', async () => {
        const { input, raw } = fixture();
        raw.sessionResponse.modes.currentModeId = 'plan';
        await expect(prepareAgent(input)).rejects.toThrow();
        expect(raw.connection.setSessionMode).not.toHaveBeenCalled();
    });

    it('does not silently repair a changed binding with a setter during confirmation', async () => {
        const { input, start, raw } = fixture();
        input.config.command = 'different';
        await expect(prepareAgent(input)).rejects.toThrow();
        expect(start).not.toHaveBeenCalled();
        expect(raw.setModel).not.toHaveBeenCalled();
        expect(raw.connection.setSessionMode).not.toHaveBeenCalled();
    });

    it('rejects a response for another session even when the live process ID matches', async () => {
        const { input, raw } = fixture();
        raw.sessionResponse.sessionId = 'previous';
        await expect(prepareAgent(input)).rejects.toThrow();
    });

    it('does not overwrite an active plan when a cold provider resumes an existing session', async () => {
        const { input, raw } = fixture();
        input.current.handlerSetUp = false;
        input.start.mockImplementation(async () => {
            input.current.handlerSetUp = true;
            raw.sessionResponse.modes.currentModeId = 'plan';
        });
        await expect(prepareAgent(input)).rejects.toThrow();
        expect(raw.connection.setSessionMode).not.toHaveBeenCalled();
        expect(raw.setModel).not.toHaveBeenCalled();
    });

    function coldDraft() {
        const { input, raw, start, verify } = fixture();
        const options = ['build', 'guarded', 'plan', 'yolo'];
        raw.sessionResponse.modes.availableModes = options.map(id => ({ id }));
        Object.assign(raw.sessionResponse, { _meta: { almaRecreatedSessionId: 's' } });
        raw.currentModelId = 'default-model';
        raw.setModel.mockImplementation(async () => {
            raw.currentModelId = input.model;
        });
        input.current.handlerSetUp = false;
        start.mockImplementation(async () => {
            input.current.handlerSetUp = true;
        });
        input.permission = 'guarded';
        Object.assign(input.meta, { agentPermission: 'guarded', agentPermissionRevision: 6, agentOptions: options });
        return { input, raw, start, verify };
    }

    it('restores a recreated empty ZCode draft when the Agent picker supplies only the model', async () => {
        const { input, raw } = coldDraft();
        const result = await prepareAgent({ ...input, confirm: false, permission: undefined });
        expect(result).toMatchObject({ reused: false, sessionId: 's', permissions: { agentPermission: 'guarded', agentPermissionRevision: 6 } });
        expect(raw.connection.setSessionMode).toHaveBeenCalledExactlyOnceWith({ sessionId: 's', modeId: 'guarded' });
        expect(await prepareAgent(input)).toEqual({ reused: true });
        expect(raw.connection.setSessionMode).toHaveBeenCalledTimes(1);
    });

    it('initializes only the new process on a first send after restart, then confirms without more setters', async () => {
        const { input, raw, start } = coldDraft();
        expect(await prepareAgent(input)).toEqual({ reused: true });
        expect(await prepareAgent(input)).toEqual({ reused: true });
        expect(start).toHaveBeenCalledTimes(1);
        expect(raw.setModel).toHaveBeenCalledTimes(1);
        expect(raw.connection.setSessionMode).toHaveBeenCalledExactlyOnceWith({ sessionId: 's', modeId: 'guarded' });
    });

    it('never restores over history, another session, an active plan, a resumed process or a stale permission', async () => {
        for (const change of ['history', 'other', 'plan', 'resumed', 'warm', 'stale', 'other-agent', 'catalog']) {
            const { input, raw } = coldDraft();
            if (change === 'history')
                input.requireBlank.mockImplementation(() => {
                    throw new Error('not blank');
                });
            if (change === 'other') Object.assign(raw.sessionResponse, { _meta: { almaRecreatedSessionId: 'other' } });
            if (change === 'plan') raw.sessionResponse.modes.currentModeId = 'plan';
            if (change === 'resumed') Object.assign(raw.sessionResponse, { _meta: {} });
            if (change === 'warm') input.current.handlerSetUp = true;
            if (change === 'stale') input.permission = 'yolo';
            if (change === 'other-agent') input.command = 'dsh';
            if (change === 'catalog') raw.sessionResponse.modes.availableModes.pop();
            await expect(prepareAgent(input)).rejects.toThrow();
            expect(raw.setModel).not.toHaveBeenCalled();
            expect(raw.connection.setSessionMode).not.toHaveBeenCalled();
        }
    });

    it.each(['plan', 'yolo'])('stops recovery if the live mode changes to %s during model selection', async mode => {
        const { input, raw } = coldDraft();
        raw.setModel.mockImplementation(async () => {
            raw.currentModelId = input.model;
            raw.sessionResponse.modes.currentModeId = mode;
        });
        await expect(prepareAgent(input)).rejects.toThrow();
        expect(raw.connection.setSessionMode).not.toHaveBeenCalled();
    });

    it.each([
        ['effort', 'default'],
        ['reasoning_effort', 'none'],
        ['reasoning_effort', 'ultra'],
        ['reasoning_effort', 'persistent'],
        ['thought_level', 'high'],
    ])('round trips the advertised %s choice %s without treating it as unset', async (id, currentValue) => {
        const { input, raw } = fixture();
        const option = { id, currentValue, options: [{ value: currentValue }, { value: 'low' }] };
        Object.assign(raw.sessionResponse, { configOptions: [option] });
        const saved = await prepareAgent({ ...input, confirm: false });
        if (saved.reused) throw new Error('Expected settings write');
        expect(saved.confirmed).toBe(currentValue);
        expect(validAgentEffort(saved.confirmed, saved.efforts)).toBe(true);
        const confirmation = { ...input, effort: saved.confirmed, meta: { ...input.meta, agentEfforts: saved.efforts } };
        await expect(prepareAgent(confirmation)).resolves.toEqual({ reused: true });
        option.currentValue = '';
        await expect(prepareAgent(confirmation)).rejects.toThrow('Live Agent settings changed');
    });

    it.each(['none', 'default'])('recognizes the ACP default %s even when omitted from the selectable levels', async currentValue => {
        const { input, raw } = fixture();
        Object.assign(raw.sessionResponse, { configOptions: [{ id: 'effort', currentValue, options: [{ value: 'low' }] }] });
        const saved = await prepareAgent({ ...input, confirm: false });
        if (saved.reused) throw new Error('Expected settings write');
        expect(validAgentEffort(saved.confirmed, saved.efforts)).toBe(true);
        await expect(prepareAgent({ ...input, effort: saved.confirmed, meta: { ...input.meta, agentEfforts: saved.efforts } })).resolves.toEqual({
            reused: true,
        });
        await expect(prepareAgent({ ...input, confirm: false, effort: currentValue })).rejects.toThrow('Effort mismatch');
    });

    it('only accepts provider-specific choices from the same model and never accepts malformed requests', () => {
        expect(validAgentEffort('custom', ['custom'])).toBe(true);
        expect(validAgentEffort('custom', undefined)).toBe(false);
        for (const value of ['', false, 0, {}, ['high']]) expect(validAgentEffort(value, [value])).toBe(false);
    });

    it('does not collapse malformed live effort or changed options into an unset selection', async () => {
        const { input, raw } = fixture();
        const option = { id: 'thought_level', currentValue: false as unknown, options: [{ value: '' }] };
        Object.assign(raw.sessionResponse, { configOptions: [option] });
        await expect(prepareAgent({ ...input, confirm: false })).rejects.toThrow();
        await expect(prepareAgent(input)).rejects.toThrow();
        option.currentValue = '';
        option.options.push({ value: 'new' });
        await expect(prepareAgent(input)).rejects.toThrow('Live Agent settings changed');
    });

    it('verifies unset DSH effort and changes only effort through the real SDK', async () => {
        // No real profile, credentials or prompt. Reject every model or permission setter.
        const script = `const configOptions = currentValue => [
            {id:'reasoning_effort', name:'Effort', type:'select', currentValue,
                options:['','low','high','max'].map(value => ({value, name:value || 'Default'}))},
            {id:'model', name:'Model', type:'select', currentValue:'model', options:[{value:'model', name:'Model'}]},
        ];
        require('node:readline').createInterface({input: process.stdin}).on('line', line => {
            const {method, id, params} = JSON.parse(line);
            if (id === undefined) return;
            const result = method === 'initialize'
                ? {protocolVersion: 1, agentCapabilities: {}, authMethods: []}
                : method === 'session/new' ? {
                    sessionId: 's', models: {currentModelId: 'model', availableModels: [{modelId: 'model', name: 'Model'}]},
                    configOptions: configOptions(''),
                    modes: {currentModeId: 'build', availableModes: [{id: 'build', name: 'Build'}, {id: 'plan', name: 'Plan'}]}
                } : method === 'session/set_config_option' && params.sessionId === 's' && params.configId === 'reasoning_effort' && params.value === 'max'
                    ? {configOptions: configOptions('max')} : null;
            const reply = result ? {result} : {error:{code:-32601, message:'Unexpected setting RPC'}};
            console.log(JSON.stringify({jsonrpc:'2.0',id,...reply}));
        });`;
        const { createACPProvider } = await loadAcpSdk();
        const config = { command: process.execPath, args: ['-e', script], cwd: process.cwd(), mcpServers: [] };
        const provider = createACPProvider({ command: config.command, args: config.args, session: { cwd: config.cwd, mcpServers: [] }, persistSession: true });
        const raw = provider.languageModel() as unknown as Parameters<typeof prepareAgent>[0]['raw'] & {
            initSession(): Promise<unknown>;
            forceCleanup(): void;
            agentProcess: ChildProcess | null;
        };
        const start = vi.fn(async () => {
            await raw.initSession();
            // This is the flag set by the session manager's separately tested update hook.
            raw.client!.__almaSessionUpdatePatched = true;
        });
        const current = { config, handlerSetUp: false, activePrompts: 0 };
        const { input } = fixture();
        try {
            const initial = await prepareAgent({ ...input, raw, start, current, config, confirm: false, permission: undefined });
            expect(initial).toMatchObject({ reused: false, sessionId: 's', confirmed: null, efforts: ['low', 'high', 'max'] });
            if (initial.reused) throw new Error('Expected settings write');
            current.handlerSetUp = true;
            const meta = { ...initial.permissions, agentEfforts: initial.efforts, agentEffort: initial.confirmed };
            const request = { ...input, raw, start, current, config: { ...config, savedAgentSession: 's' }, meta, effort: initial.confirmed };
            expect(await prepareAgent(request)).toEqual({ reused: true });
            const option = raw.sessionResponse!.configOptions![0];
            option.currentValue = 'high';
            await expect(prepareAgent(request)).rejects.toThrow('Live Agent settings changed');
            expect(start).toHaveBeenCalledTimes(1);
            option.currentValue = '';
            const write = await prepareAgent({ ...request, confirm: false, effort: 'max' });
            expect(write).toMatchObject({ confirmed: 'max', sessionId: 's' });
            await expect(prepareAgent({ ...request, effort: 'max', meta: { ...meta, agentEffort: 'max' } })).resolves.toEqual({ reused: true });
        } finally {
            const child = raw.agentProcess;
            const exit = child && child.exitCode === null && child.signalCode === null ? once(child, 'exit') : undefined;
            raw.forceCleanup();
            await exit;
        }
    });

    it('a dead process or changed launch cannot use the fast path', async () => {
        for (const change of ['exit', 'cwd', 'command', 'binding', 'busy']) {
            const { input, raw, start } = fixture();
            if (change === 'exit') raw.agentProcess.exitCode = 1;
            if (change === 'cwd') input.config.cwd = 'other';
            if (change === 'command') input.config.command = 'other';
            if (change === 'binding') input.config.savedAgentSession = 'other';
            if (change === 'busy') input.current.activePrompts = 1;
            start.mockRejectedValue(new Error('cannot resume'));
            await expect(prepareAgent(input)).rejects.toThrow();
        }
    });

    it('distinguishes an invalid model selection from a transport failure without leaking the adapter error', async () => {
        const { input, raw } = fixture();
        raw.setModel.mockRejectedValueOnce({ code: -32602, message: 'private detail' });
        await expect(prepareAgent({ ...input, confirm: false })).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE', message: 'Model unavailable' });
        raw.setModel.mockRejectedValueOnce(new Error('timeout'));
        await expect(prepareAgent({ ...input, confirm: false })).rejects.toThrow('timeout');
    });

    it('pins an already confirmed initial model without a redundant setter', async () => {
        const { input, raw } = fixture();
        input.confirm = false;
        input.current.handlerSetUp = false;
        Object.assign(raw.sessionResponse, { sessionId: 's', models: { currentModelId: 'model' } });
        await prepareAgent(input);
        expect(raw.setModel).not.toHaveBeenCalled();
    });

    it('initializes once and rechecks ownership before applying a permission', async () => {
        const { input, raw, start, verify } = fixture();
        input.confirm = false;
        verify
            .mockImplementationOnce(() => {})
            .mockImplementationOnce(() => {
                throw new Error('stale');
            });
        await expect(prepareAgent(input)).rejects.toThrow('stale');
        expect(start).toHaveBeenCalledTimes(1);
        expect(raw.connection.setSessionMode).not.toHaveBeenCalled();
    });
});
