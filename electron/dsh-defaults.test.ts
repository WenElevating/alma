import { describe, expect, it, vi } from 'vitest';
import { DshDefaults, selectDshDefault } from './dsh-defaults';
import { permissionState } from './agent-context';

const route = JSON.stringify(['team', 'second']);
const snapshot = { model: route, permissionPreset: 'read-only', options: ['read-only', 'project-review'] };
const agents = ['first', 'second'].map(model => ({ providerId: 'team-acp', model: JSON.stringify(['team', model]), dsh: true }));

/** Use a local process emitting only the public payload. No Agent or credentials are needed. */
function launch(value: unknown) {
    return { command: process.execPath, args: ['-e', 'console.log(' + JSON.stringify(JSON.stringify(value)) + ')'], cwd: process.cwd() };
}

describe('new DSH conversations', () => {
    it('returns previews immediately and shares expired refreshes without authorizing stale defaults', async () => {
        const reader = new DshDefaults();
        const config = launch(snapshot);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
        try {
            expect(reader.preview(config)).toEqual({ profile: null, fresh: false });
            expect(await reader.read(config)).toEqual(snapshot);
            expect(reader.preview(config)).toEqual({ profile: snapshot, fresh: true });
            clock.mockReturnValue(62_000);
            expect(reader.preview(config)).toEqual({ profile: snapshot, fresh: false });
            const pending = reader.read(config);
            expect(reader.read(config)).toBe(pending);
            expect(reader.preview(launch(null))).toEqual({ profile: null, fresh: false });
            expect(await pending).toBeNull();
            expect(await reader.read(launch(null))).toBeNull();
        } finally {
            reader.close();
            clock.mockRestore();
        }
    });

    it('uses the configured route and only honors a desktop override inside this Agent', () => {
        expect(selectDshDefault(agents, undefined, snapshot)?.model).toBe(route);
        expect(selectDshDefault(agents, 'other:elsewhere', snapshot)?.model).toBe(route);
        expect(selectDshDefault(agents, 'team-acp:' + agents[0]!.model, snapshot)?.model).toBe(agents[0]!.model);
        expect(selectDshDefault(agents.slice(0, 1), undefined, snapshot)).toBeNull();
        expect(selectDshDefault(agents, undefined, null)).toBeNull();
    });

    it('shares concurrent reads, drops private fields and invalidates changed launch settings', async () => {
        const reader = new DshDefaults();
        const config = launch({ ...snapshot, secret: 'never forward' });
        const [a, b] = await Promise.all([reader.read(config), reader.read(config)]);
        expect(a).toEqual(snapshot);
        expect(a).toBe(b);
        expect(await reader.read(launch({ ...snapshot, permissionPreset: 'project-review' }))).toEqual({ ...snapshot, permissionPreset: 'project-review' });
        expect(await reader.read(launch({ ...snapshot, options: [] }))).toBeNull();
        expect(await reader.read(launch({ ...snapshot, permissionPreset: 'missing' }))).toBeNull();
        reader.close();
    });

    it('preserves the actual Agent option set, including a nonstandard preset', () => {
        const preset = { id: 'permission_preset', currentValue: 'project-review', options: [{ value: 'project-review' }, { value: 'read-only' }] };
        expect(permissionState({ sessionResponse: { configOptions: [preset] } }).options).toEqual(['project-review', 'read-only']);
    });

    it('cancels a blocked read and does not expose partial or oversized output', async () => {
        const reader = new DshDefaults();
        const pending = reader.read({ ...launch(null), args: ['-e', 'process.stdin.resume()'] });
        reader.close();
        expect(await pending).toBeNull();
        expect(await reader.read(launch({ ...snapshot, extra: 'x'.repeat(17000) }))).toBeNull();
        expect(await reader.read(launch(snapshot))).toEqual(snapshot);
        reader.close();
    });
});
