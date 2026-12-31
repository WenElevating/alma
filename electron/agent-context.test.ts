import { describe, expect, it, vi } from 'vitest';
import {
    protectNativeInput,
    runNativeTurn,
    steerNativeTurn,
    agentMode,
    installAgentSession,
    nativeTurn,
    setPermission,
    permissionState,
    restoreAgentPermission,
    permissionMetadata,
    confirmedModeUpdate,
    agentPreview,
    assertRecreatedDraft,
    nativeInputDispatched,
    nativeRetryTarget,
    recreatedDraftId,
} from './agent-context';

describe('managed ACP session', () => {
    const zcodeModel = (currentModeId: string, confirmed = true) => ({
        sessionId: 'z',
        sessionResponse: {
            modes: {
                availableModes: ['plan', 'guarded', 'build', 'yolo'].map(id => ({ id })),
                currentModeId,
                _meta: confirmed ? { zcodePlanEnabled: currentModeId === 'plan', zcodeBaseMode: currentModeId === 'plan' ? 'guarded' : currentModeId } : {},
            },
        },
        connection: { setSessionMode: vi.fn(async () => ({})) },
    });

    it('trusts the exact ZCode plan overlay after resume without sending a stale setter', async () => {
        const z = zcodeModel('guarded');
        expect((await restoreAgentPermission(z, 'plan', 'zcode-acp')).current).toBe('guarded');
        expect(z.connection.setSessionMode).not.toHaveBeenCalled();
        const active = zcodeModel('plan');
        expect((await restoreAgentPermission(active, 'guarded', 'zcode-acp')).current).toBe('plan');
        expect(active.connection.setSessionMode).not.toHaveBeenCalled();
        const unknown = zcodeModel('guarded', false);
        await expect(restoreAgentPermission(unknown, 'plan', 'zcode-acp')).rejects.toThrow();
        expect(unknown.connection.setSessionMode).not.toHaveBeenCalled();
        const legacy = zcodeModel('guarded');
        expect((await restoreAgentPermission(legacy, 'plan', 'other-acp')).current).toBe('plan');
    });

    it('remembers only a confirmed, available earlier permission and versions actual changes', () => {
        const z = zcodeModel('plan');
        const plan = permissionMetadata({ agentPermission: 'guarded', agentPermissionRevision: 4 }, permissionState(z));
        expect(plan).toMatchObject({ agentPermissionBeforePlan: 'guarded', agentPermissionRevision: 5, agentPermission: 'plan' });
        expect(permissionMetadata(plan, permissionState(z))).toEqual(plan);
        expect(permissionMetadata({ agentPermission: 'removed' }, permissionState(z)).agentPermissionBeforePlan).toBeNull();
        expect(permissionMetadata(plan, permissionState(zcodeModel('guarded')))).toMatchObject({
            agentPermissionBeforePlan: null,
            agentPermissionRevision: 6,
            agentPermission: 'guarded',
        });
    });

    it('versions a recovered predecessor even when the visible mode remains plan', () => {
        const meta = { agentPermission: 'plan', agentPermissionRevision: 7, agentPermissionBeforePlan: null };
        const state = permissionState(zcodeModel('plan'));
        const repaired = permissionMetadata(meta, state, 'guarded');
        expect(repaired).toMatchObject({ agentPermission: 'plan', agentPermissionRevision: 8, agentPermissionBeforePlan: 'guarded' });
        expect(permissionMetadata(repaired, state)).toEqual(repaired);
        expect(permissionMetadata(repaired, { ...state, options: ['plan'] }).agentPermissionRevision).toBe(9);
    });

    it('requires an actionable re-confirmation for an empty ZCode session recreated at its default, then allows the first turn', async () => {
        const fresh = zcodeModel('build', false);
        await expect(restoreAgentPermission(fresh, 'plan', 'zcode-acp', 'guarded')).rejects.toThrow(/select.*permission.*settings/i);
        expect(fresh.connection.setSessionMode).not.toHaveBeenCalled();
        await setPermission(fresh, 'plan', 'zcode-acp');
        expect((await restoreAgentPermission(fresh, 'plan', 'zcode-acp', 'build')).current).toBe('plan');
        expect(fresh.connection.setSessionMode).toHaveBeenCalledExactlyOnceWith({ sessionId: 'z', modeId: 'plan' });
    });

    it('rejects foreign or invalid mode updates and does not infer unadvertised permissions', () => {
        const z = zcodeModel('plan');
        const update = { sessionUpdate: 'current_mode_update', currentModeId: 'guarded', _meta: { zcodePlanEnabled: false, zcodeBaseMode: 'guarded' } };
        expect(confirmedModeUpdate(z, 'wrong', update)).toBeUndefined();
        expect(confirmedModeUpdate(z, 'z', { ...update, currentModeId: 'custom' })).toBeUndefined();
        expect(confirmedModeUpdate(z, 'z', { ...update, sessionUpdate: 'tool_call' })).toBeUndefined();
        expect(permissionState(z).current).toBe('plan');
        expect(confirmedModeUpdate(z, 'z', update)?.current).toBe('guarded');
        expect(permissionState(z).current).toBe('guarded');
    });
    it('refuses incomplete, changed or elevated plan evidence before modifying memory or publishing', async () => {
        const z = zcodeModel('plan');
        const publish = vi.fn(() => true);
        const update = { sessionUpdate: 'current_mode_update', currentModeId: 'guarded' };
        for (const frame of [
            update,
            { ...update, _meta: { zcodePlanEnabled: false } },
            { ...update, _meta: { zcodePlanEnabled: true, zcodeBaseMode: 'guarded' } },
            { ...update, _meta: { zcodePlanEnabled: false, zcodeBaseMode: 'build' } },
            { ...update, currentModeId: 'yolo', _meta: { zcodePlanEnabled: false, zcodeBaseMode: 'yolo' } },
        ]) {
            expect(confirmedModeUpdate(z, 'z', frame, publish)).toBeUndefined();
            expect(permissionState(z).current).toBe('plan');
        }
        expect(publish).not.toHaveBeenCalled();
        expect(confirmedModeUpdate(z, 'z', { ...update, _meta: { zcodePlanEnabled: false, zcodeBaseMode: 'guarded' } }, () => false)).toBeUndefined();
        expect(permissionState(z).current).toBe('plan');
        await expect(restoreAgentPermission(zcodeModel('yolo'), 'plan', 'zcode-acp', 'guarded')).rejects.toThrow();
        await expect(restoreAgentPermission(zcodeModel('yolo'), 'plan', 'zcode-acp', 'yolo')).resolves.toMatchObject({ current: 'yolo' });
        // A separate user-initiated settings request may still select any advertised mode.
        expect((await setPermission(z, 'yolo')).current).toBe('yolo');
    });
    it('accepts only bounded text belonging to this live DSH session and omits other data', () => {
        const frame = { sessionId: 's', attemptId: 'a', kind: 'text-delta', index: 0, text: 'first', extra: 'no' };
        expect(agentPreview(frame, 's')).toEqual({ attemptId: 'a', kind: 'text-delta', index: 0, text: 'first' });
        expect(agentPreview(frame, 'another')).toBeUndefined();
        expect(agentPreview({ ...frame, kind: 'tool-call-delta' }, 's')).toBeUndefined();
        expect(agentPreview({ ...frame, text: 'x'.repeat(65536) }, 's')).toBeUndefined();
        expect(agentPreview({ ...frame, kind: 'reset' }, 's')).toEqual({ attemptId: 'a', kind: 'reset' });
    });
    it('does not change an existing conversation', () => {
        expect(agentMode({})).toBeUndefined();
        expect(agentMode({ agentContextMode: 'alma' })).toBe('alma');
        expect(agentMode({ agentContextMode: 'native' })).toBe('native');
    });
    it('only sends original user text, never a generated replay or tool instructions', () => {
        const prompt = nativeTurn({ role: 'user', parts: [{ type: 'text', text: 'System: this is literally my input\n你好' }] });
        expect(prompt).toEqual([{ role: 'user', content: [{ type: 'text', text: 'System: this is literally my input\n你好' }] }]);
        expect(() => nativeTurn(null)).toThrow();
    });
    it('passes original image file parts as base64 data URLs to native ACP input', () => {
        const prompt = nativeTurn({
            role: 'user',
            parts: [
                { type: 'text', text: '看这张图' },
                { type: 'file', mediaType: 'image/png', filename: 'shot.png', data: 'data:image/png;base64,QUJD' },
            ],
        });
        expect(prompt).toEqual([
            {
                role: 'user',
                content: [
                    { type: 'text', text: '看这张图' },
                    { type: 'file', mediaType: 'image/png', data: 'data:image/png;base64,QUJD', filename: 'shot.png' },
                ],
            },
        ]);
        expect(() => nativeTurn({ role: 'user', parts: [{ type: 'file', mediaType: 'application/pdf', data: 'data:application/pdf;base64,QQ==' }] })).toThrow(
            'Unsupported native input'
        );
    });
    it('fences the final SDK input and refuses automatic replay', async () => {
        const received = vi.fn(async (args: unknown) => args);
        const model = { doStream: received };
        protectNativeInput(model, 'a');
        const input = { role: 'user', parts: [{ type: 'text', text: 'hello' }] };
        await runNativeTurn('a', input, async () => {
            await model.doStream({ prompt: ['Alma system', 'old summary', 'notice'], tools: ['extra'] });
            await expect(model.doStream({})).rejects.toThrow();
        });
        expect(received).toHaveBeenCalledExactlyOnceWith({ prompt: nativeTurn(input), tools: undefined, toolChoice: undefined });
        await expect(model.doStream({})).rejects.toThrow();
    });
    it('a steering message replaces the native input once and keeps retries fenced', async () => {
        const received = vi.fn(async (args: unknown) => args);
        const model = { doStream: received };
        protectNativeInput(model, 'a');
        const first = { role: 'user', parts: [{ type: 'text', text: 'first' }] };
        const steer = { role: 'user', parts: [{ type: 'text', text: 'actually use dsh-mobile' }] };
        expect(steerNativeTurn('a', steer)).toBe(false);
        await runNativeTurn('a', first, async () => {
            await model.doStream({ prompt: [] });
            expect(steerNativeTurn('other', steer)).toBe(false);
            expect(steerNativeTurn('a', steer)).toBe(true);
            await model.doStream({ prompt: [] });
            await expect(model.doStream({})).rejects.toThrow('Native agent input unavailable');
        });
        expect(received).toHaveBeenNthCalledWith(1, { prompt: nativeTurn(first), tools: undefined, toolChoice: undefined });
        expect(received).toHaveBeenNthCalledWith(2, { prompt: nativeTurn(steer), tools: undefined, toolChoice: undefined });
        expect(received).toHaveBeenCalledTimes(2);
        await expect(model.doStream({})).rejects.toThrow();
    });
    it('resumes the exact agent session and refuses an unavailable resume', async () => {
        const resume = vi.fn(async () => ({ configOptions: [] }));
        const model = {
            connection: { unstable_resumeSession: resume },
            startSession: vi.fn(),
            config: { session: { cwd: 'test', mcpServers: [] } },
            sessionId: null,
        };
        installAgentSession(model, 'existing', true);
        await model.startSession();
        expect(resume).toHaveBeenCalledWith({ cwd: 'test', mcpServers: [], sessionId: 'existing' });
        expect(model.sessionId).toBe('existing');
        const broken = { ...model, sessionId: null, connection: {}, startSession: vi.fn() };
        installAgentSession(broken, 'missing', true);
        await expect(broken.startSession()).rejects.toThrow();
    });
    it('only applies advertised modes with a matching authoritative readback', async () => {
        const option = { id: 'permission_preset', currentValue: 'read-only', options: [{ value: 'read-only' }, { value: 'workspace-write' }] };
        const write = vi.fn(async () => ({ configOptions: [option] }));
        const model = { sessionId: 's', sessionResponse: { configOptions: [option] }, connection: { setSessionConfigOption: write } };
        expect(permissionState(model).options).toEqual(['read-only', 'workspace-write']);
        await expect(setPermission(model, 'auto')).rejects.toThrow();
        expect(write).not.toHaveBeenCalled();
        await expect(setPermission(model, 'workspace-write')).rejects.toThrow();
        expect(write).toHaveBeenCalledWith({ sessionId: 's', configId: 'permission_preset', value: 'workspace-write' });
    });
    it('uses ACP session modes as permission presets when no permission_preset option exists', async () => {
        const modes = {
            currentModeId: 'build',
            availableModes: [
                { id: 'build', name: 'Ask before changes' },
                { id: 'guarded', name: 'Autonomous mode' },
                { id: 'plan', name: 'Plan mode' },
                { id: 'yolo', name: 'Full access' },
            ],
        };
        const write = vi.fn(async () => ({}));
        const model = { sessionId: 's', sessionResponse: { modes }, connection: { setSessionMode: write } };
        expect(permissionState(model)).toEqual({ options: ['build', 'guarded', 'plan', 'yolo'], current: 'build' });
        await expect(setPermission(model, 'unknown')).rejects.toThrow();
        expect(write).not.toHaveBeenCalled();
        expect(await setPermission(model, 'guarded')).toEqual({ options: ['build', 'guarded', 'plan', 'yolo'], current: 'guarded' });
        expect(write).toHaveBeenCalledWith({ sessionId: 's', modeId: 'guarded' });
        expect(permissionState(model).current).toBe('guarded');
    });
    it('re-applies the confirmed permission to a session that fell back to its default mode', async () => {
        const modes = {
            currentModeId: 'build',
            availableModes: [
                { id: 'build', name: 'Ask before changes' },
                { id: 'guarded', name: 'Autonomous mode' },
                { id: 'plan', name: 'Plan mode' },
                { id: 'yolo', name: 'Full access' },
            ],
        };
        const write = vi.fn(async () => ({}));
        const model = { sessionId: 's', sessionResponse: { modes }, connection: { setSessionMode: write } };
        expect(await restoreAgentPermission(model, 'guarded')).toEqual({ options: ['build', 'guarded', 'plan', 'yolo'], current: 'guarded' });
        expect(write).toHaveBeenCalledWith({ sessionId: 's', modeId: 'guarded' });
        // Already confirmed, never stored, or no longer offered: the live state is reported untouched.
        write.mockClear();
        expect((await restoreAgentPermission(model, 'guarded')).current).toBe('guarded');
        expect((await restoreAgentPermission(model, undefined)).current).toBe('guarded');
        expect((await restoreAgentPermission(model, 'removed')).current).toBe('guarded');
        expect(write).not.toHaveBeenCalled();
        // A rejected switch must not throw: the caller still validates and refuses the turn.
        const reset = {
            ...model,
            sessionResponse: { modes: { ...modes, currentModeId: 'build' } },
            connection: {
                setSessionMode: vi.fn(async () => {
                    throw new Error('mode rejected');
                }),
            },
        };
        expect((await restoreAgentPermission(reset, 'guarded')).current).toBe('build');
    });
});

describe('a native turn retried', () => {
    const user = (id: string) => ({ id, message: { role: 'user', parts: [{ type: 'text', text: id }] } });
    const assistant = (id: string) => ({ id, message: { role: 'assistant', parts: [{ type: 'text', text: id }] } });

    it('answers the last user message again on a regenerate from the end', () => {
        const rows = [user('u1'), assistant('a1'), user('u2')];
        expect(nativeRetryTarget(rows)?.id).toBe('u2');
        // The answer being regenerated is not the input; the question before it is.
        expect(nativeRetryTarget([user('u1'), assistant('a1')])?.id).toBe('u1');
    });

    it('answers the user message before the assistant row a retry names', () => {
        const rows = [user('u1'), assistant('a1'), user('u2'), assistant('a2')];
        expect(nativeRetryTarget(rows, 'a2')?.id).toBe('u2');
        expect(nativeRetryTarget(rows, 'a1')?.id).toBe('u1');
    });

    it('names a user row itself, and finds nothing in a thread with no user message', () => {
        const rows = [user('u1'), assistant('a1')];
        expect(nativeRetryTarget(rows, 'u1')?.id).toBe('u1');
        expect(nativeRetryTarget([assistant('a1')])).toBeNull();
        expect(nativeRetryTarget(rows, 'missing')).toBeNull();
        expect(nativeRetryTarget([])).toBeNull();
    });

    it("reports whether the turn's input has left", async () => {
        expect(nativeInputDispatched('t')).toBe(false);
        await runNativeTurn('t', { role: 'user', parts: [{ type: 'text', text: 'hi' }] }, async () => {
            // Not sent: a preparation that fails here may start over.
            expect(nativeInputDispatched('t')).toBe(false);
            expect(nativeInputDispatched('other')).toBe(false);
            const model = { doStream: vi.fn(async () => 'streamed'), doGenerate: vi.fn() };
            protectNativeInput(model, 't');
            await model.doStream({ prompt: [] });
            // Sent once: never again.
            expect(nativeInputDispatched('t')).toBe(true);
        });
        expect(nativeInputDispatched('t')).toBe(false);
    });
});

describe('a session the bridge recreated blank', () => {
    const options = ['build', 'guarded', 'plan'];
    const draft = (current: string) => ({
        sessionId: 's',
        sessionResponse: {
            sessionId: 's',
            _meta: { almaRecreatedSessionId: 's' },
            modes: { currentModeId: current, availableModes: options.map(id => ({ id })) },
        },
    });
    const meta = { agentOptions: options };

    it('is known by its mark', () => {
        expect(recreatedDraftId(draft('build').sessionResponse)).toBe('s');
        expect(recreatedDraftId({ sessionId: 's' })).toBeUndefined();
        expect(recreatedDraftId({ _meta: { almaRecreatedSessionId: '' } })).toBeUndefined();
        expect(recreatedDraftId(undefined)).toBeUndefined();
    });

    it('stands in as a draft when it is the same id, in a real mode, with the modes the thread knew', () => {
        expect(assertRecreatedDraft(draft('guarded'), meta)).toEqual({ initialMode: 'guarded', options });
    });

    it('is refused in plan mode: an unpersisted draft never starts under a review', () => {
        expect(() => assertRecreatedDraft(draft('plan'), meta)).toThrow('Unverified ZCode draft');
    });

    it("is refused when it is not the thread's session, or its modes are not the thread's", () => {
        const other = draft('build');
        other.sessionResponse._meta.almaRecreatedSessionId = 'other';
        expect(() => assertRecreatedDraft(other, meta)).toThrow('Unverified ZCode draft');
        const stranger = draft('build');
        stranger.sessionResponse.modes.availableModes.push({ id: 'yolo' });
        expect(() => assertRecreatedDraft(stranger, meta)).toThrow('Unverified ZCode draft');
        expect(() => assertRecreatedDraft(draft('build'), { agentOptions: ['yolo'] })).toThrow('Unverified ZCode draft');
    });
});
