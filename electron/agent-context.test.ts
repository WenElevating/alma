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
    agentPreview,
} from './agent-context';

describe('managed ACP session', () => {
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
