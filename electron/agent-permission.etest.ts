import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { expect, it, vi } from 'vitest';
import { ZcodeAcpServer } from '../mobile-gateway/src/zcode-acp/server.ts';
import { FakeZcodeHost, fakeSpawnFactory } from '../mobile-gateway/test/zcode/fake-host.ts';
import { DatabaseService } from './database-sqlite';
import { confirmedModeUpdate, persistAgentPermission } from './agent-context';
import type { AcpLanguageModelLike } from './acp-session-model';

it('persists only the bound ZCode overlay through ACP SDK notifications and publishes the committed row', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'alma-plan-state-'));
    const db = new DatabaseService();
    (db as unknown as { dbPath: string }).dbPath = join(dir, 'test.db');
    const input = new PassThrough();
    const output = new PassThrough();
    const host = new FakeZcodeHost();
    host.defaultResponses['session/create'] = { session: { sessionId: 'live', mode: 'guarded' } };
    const server = new ZcodeAcpServer({ zcodeEntry: 'stub', cwd: dir, input, output, spawnImpl: fakeSpawnFactory(host) as never });
    try {
        await db.initialize();
        const { id } = db.createThread('Plan approval', 'z:model');
        const agentBinding = { command: 'zcode-acp', providerId: 'z', sessionId: 'live', cwd: dir };
        db.updateThread(id, { metadata: { agentContextMode: 'native', agentBinding, agentPermission: 'guarded' } as never });
        const model: AcpLanguageModelLike = {};
        const published: unknown[] = [];
        const stream = ndJsonStream(Writable.toWeb(input) as WritableStream<Uint8Array>, Readable.toWeb(output) as ReadableStream<Uint8Array>);
        const connection = new ClientSideConnection(
            () => ({
                requestPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
                sessionUpdate: async ({ sessionId, update }) => {
                    confirmedModeUpdate(model, sessionId, update, state => {
                        const row = persistAgentPermission(db, id, 'z', sessionId, state);
                        if (row) published.push(row.metadata);
                        return !!row;
                    });
                },
            }),
            stream
        );
        server.start();
        const created = await connection.newSession({ cwd: dir, mcpServers: [] });
        model.sessionId = created.sessionId;
        model.sessionResponse = { modes: created.modes };
        const push = (seq: number, planEnabled: boolean) =>
            host.push('session/event', { sessionId: 'live', seq, type: 'session.updated', payload: { mode: 'guarded', planEnabled } });
        push(1, true);
        await vi.waitFor(() => expect(published).toHaveLength(1));
        expect(published[0]).toMatchObject({ agentPermission: 'plan', agentPermissionRevision: 1, agentPermissionBeforePlan: 'guarded' });
        expect(
            persistAgentPermission(db, id, 'z', 'live', {
                current: 'yolo',
                options: ['plan', 'guarded', 'yolo'],
                proof: { zcodePlanEnabled: false, zcodeBaseMode: 'yolo' },
            })
        ).toBeUndefined();
        expect(db.getThreadById(id)?.metadata).toEqual(published[0]);
        push(2, false);
        await vi.waitFor(() => expect(published).toHaveLength(2));
        expect(published[1]).toMatchObject({ agentPermission: 'guarded', agentPermissionRevision: 2, agentPermissionBeforePlan: null, agentBinding });
        expect(db.getThreadById(id)?.metadata).toEqual(published[1]);
        expect(
            persistAgentPermission(db, id, 'z', 'stale', {
                current: 'plan',
                options: ['plan', 'guarded'],
                proof: { zcodePlanEnabled: true, zcodeBaseMode: 'guarded' },
            })
        ).toBeUndefined();
        expect(db.getThreadById(id)?.metadata).toEqual(published[1]);
    } finally {
        await server.close();
        input.end();
        output.end();
        db.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
