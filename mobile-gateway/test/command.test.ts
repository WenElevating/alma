import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RemoteDatabase } from '../src/storage/database.ts';
import { SqliteCommandRepository } from '../src/storage/command-repository.ts';
import { CommandDispatcher } from '../src/commands/command-dispatcher.ts';

const ctx = { device_id: 'one', revision: 1, signal: new AbortController().signal };
test('100 concurrent and sequential retries dispatch once, bind every semantic field, isolate devices', async () => {
    const db = new RemoteDatabase(':memory:');
    const commands = new CommandDispatcher(new SqliteCommandRepository(db), { desktopId: 'desktop' });
    let calls = 0;
    const request = { command_id: 'c', session_id: 's', text: 'hello', mode: 'queue' };
    const handler = async () => {
        calls++;
        await Promise.resolve();
        return { state: 'accepted' as const, result: { accepted: true } };
    };
    await Promise.all(Array.from({ length: 100 }, () => commands.execute(ctx, 'prompt', request, handler)));
    for (let i = 0; i < 100; i++) await commands.execute(ctx, 'prompt', request, handler);
    assert.equal(calls, 1);
    for (const changed of [{ text: 'world' }, { mode: 'steer' }, { session_id: 'different' }]) {
        await assert.rejects(commands.execute(ctx, 'prompt', { ...request, ...changed }, handler), { code: 'IDEMPOTENCY_CONFLICT' });
    }
    await commands.execute({ ...ctx, device_id: 'two' }, 'prompt', request, handler);
    assert.equal(calls, 2);
    assert.notEqual(commands.requestId(ctx, 'c'), commands.requestId({ ...ctx, device_id: 'two' }, 'c'));
    assert.equal(commands.get({ ...ctx, device_id: 'three' }, 'c'), null);
    db.close();
});
test('crash uncertainty never repeats non-idempotent effects and audits are atomic with states', async () => {
    const db = new RemoteDatabase(':memory:');
    const repo = new SqliteCommandRepository(db);
    let commands = new CommandDispatcher(repo, { desktopId: 'desktop' });
    let calls = 0;
    const r = { command_id: 'create', workspace_id: 'ws' };
    const first = await commands.execute(ctx, 'create', r, async () => {
        calls++;
        throw new Error('lost response');
    });
    assert.equal(first.state, 'outcome_unknown');
    commands = new CommandDispatcher(repo, { desktopId: 'desktop' });
    await commands.execute(ctx, 'create', r, async () => {
        calls++;
        return { state: 'applied', result: {} };
    });
    assert.equal(calls, 1);
    assert.equal(db.connection.prepare('SELECT COUNT(*) AS n FROM control_events').get()?.n, 2);
    db.close();
});
test('delivery-aware prompts only reconcile the original request after response loss, including across restart', async () => {
    const db = new RemoteDatabase(':memory:');
    try {
        const repo = new SqliteCommandRepository(db);
        const input = { command_id: 'lost', session_id: 'thread' };
        let calls = 0;
        const send = async (): Promise<never> => {
            calls++;
            throw new Error('timeout after write');
        };
        let delivery: 'outcome_unknown' | 'confirmed' = 'outcome_unknown';
        const options = {
            desktopId: 'desktop',
            promptDelivery: async (id: string, thread: string) => {
                assert.equal(id, commands.requestId(ctx, 'lost'));
                assert.equal(thread, 'thread');
                return delivery;
            },
        };
        let commands: CommandDispatcher = new CommandDispatcher(repo, options);
        assert.equal((await commands.execute(ctx, 'prompt', input, send)).state, 'outcome_unknown');
        commands = new CommandDispatcher(repo, options);
        assert.equal((await commands.execute(ctx, 'prompt', input, send)).state, 'outcome_unknown');
        assert.equal(calls, 1);
        delivery = 'confirmed';
        assert.deepEqual(await commands.lookup(ctx, 'lost'), {
            command_id: 'lost',
            state: 'accepted',
            result: { accepted: true, delivery: 'confirmed' },
            error: null,
        });
        assert.equal((await commands.execute(ctx, 'prompt', input, send)).state, 'accepted');
        assert.equal(calls, 1);
    } finally {
        db.close();
    }
});
