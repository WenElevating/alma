import assert from 'node:assert/strict';
import test from 'node:test';
import type { CommandState } from '../protocol/src/index.ts';
import { createApplication } from '../src/core/application.ts';
import { RemoteDatabase } from '../src/storage/database.ts';
import { SqliteCommandRepository } from '../src/storage/command-repository.ts';

/** Empty storage reports zeros without null SQL aggregates or private identifiers. */
test('command storage aggregate reports an empty database', () => {
    const database = new RemoteDatabase(':memory:');
    try {
        const repository = new SqliteCommandRepository(database);
        assert.deepEqual(repository.statistics(), { count: 0, utf8_bytes: 0, nonterminal_count: 0, warning: false });
    } finally {
        database.close();
    }
});

/** SQL counts UTF-8 persisted text bytes and keeps accepted distinct from execution completion. */
test('command storage aggregate measures Unicode text and unresolved receipt states', () => {
    const database = new RemoteDatabase(':memory:');
    try {
        const repository = new SqliteCommandRepository(database);
        const states: CommandState[] = ['received', 'accepted', 'applied', 'rejected', 'outcome_unknown'];
        let bytes = 0;
        for (const [index, state] of states.entries()) {
            const input = {
                device_id: 'private-device',
                command_id: `command-${index}`,
                kind: 'prompt',
                payload_hash: 'hash',
                session_id: '会话😀',
                workspace_id: index === 0 ? null : 'workspace',
            };
            repository.claim(input);
            const result = index === 0 ? null : { text: '私密正文😀' };
            const error = index === 0 ? null : '错误';
            if (state !== 'received') {
                repository.finish(input.device_id, input.command_id, state, result, error);
            }
            const fields = [
                input.device_id,
                input.command_id,
                input.kind,
                input.payload_hash,
                input.session_id,
                input.workspace_id ?? '',
                state,
                result === null ? '' : JSON.stringify(result),
                error ?? '',
            ];
            bytes += Buffer.byteLength(fields.join(''), 'utf8');
        }
        const statistics = repository.statistics();
        assert.deepEqual(statistics, { count: 5, utf8_bytes: bytes, nonterminal_count: 3, warning: false });
        assert.doesNotMatch(JSON.stringify(statistics), /private-device|私密正文|会话|command-/);
    } finally {
        database.close();
    }
});

/** A fixed unresolved-backlog warning never prunes old identities or changes their receipts. */
test('command storage warning flags one thousand unresolved records without deleting them', () => {
    const database = new RemoteDatabase(':memory:');
    try {
        const repository = new SqliteCommandRepository(database);
        database.connection.exec(`
      WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 1000)
      INSERT INTO commands(device_id, command_id, kind, payload_hash, state, received_at, updated_at)
      SELECT 'private-device', 'old-' || n, 'prompt', 'hash', 'outcome_unknown', 0, 0 FROM numbers
    `);
        const before = repository.statistics();
        assert.equal(before.count, 1000);
        assert.equal(before.nonterminal_count, 1000);
        assert.equal(before.warning, true);
        assert.deepEqual(repository.statistics(), before);
        assert.equal(repository.get('private-device', 'old-1')?.state, 'outcome_unknown');
        database.connection.exec("UPDATE commands SET state='applied'");
        const after = repository.statistics();
        assert.equal(after.count, 1000);
        assert.equal(after.nonterminal_count, 0);
        assert.equal(after.warning, false);
    } finally {
        database.close();
    }
});

/** A large collection of terminal receipts remains retained and independently triggers size warning. */
test('command storage warning includes one hundred thousand retained terminal identities', () => {
    const database = new RemoteDatabase(':memory:');
    try {
        const repository = new SqliteCommandRepository(database);
        database.connection.exec(`
      WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 100000)
      INSERT INTO commands(device_id, command_id, kind, payload_hash, state, received_at, updated_at)
      SELECT 'private-device', n, 'prompt', 'hash', 'applied', 0, 0 FROM numbers
    `);
        const statistics = repository.statistics();
        assert.equal(statistics.count, 100000);
        assert.equal(statistics.nonterminal_count, 0);
        assert.equal(statistics.warning, true);
        assert.ok(statistics.utf8_bytes > 0);
    } finally {
        database.close();
    }
});

/** Existing application diagnostics expose one aggregate dimension and stay readable after close. */
test('application diagnostics expose command_storage without command bodies or device labels', async () => {
    const application = await createApplication({
        config: {
            databasePath: ':memory:',
            pairingTtlMs: 120000,
            accessTtlMs: 900000,
            refreshTtlMs: 86400000,
            maxQueueBytes: 1024,
            maxFrameBytes: 512,
            lanEnabled: false,
            lanTlsEnabled: false,
            updateFeedEnabled: false,
        },
        gateways: { session: {} as never, approval: {} as never, question: {} as never, compaction: {} as never },
        /** Empty storage requires no host command reconciliation. */
        reconcilePrompt: async () => false,
        /** This diagnostics-only application owns no listening endpoint. */
        hostEntry: () => null,
    });
    try {
        assert.deepEqual(application.diagnostics().command_storage, { count: 0, utf8_bytes: 0, nonterminal_count: 0, warning: false });
        await application.commands.execute(
            { device_id: 'private-device', revision: 1, signal: new AbortController().signal },
            'prompt',
            { command_id: 'private-command' },
            /** Accepted receipt is retained as nonterminal aggregate data without exposing its result. */
            async () => ({ state: 'accepted', result: { text: '私密正文' } })
        );
        const statistics = application.diagnostics().command_storage;
        assert.equal(statistics?.count, 1);
        assert.equal(statistics?.nonterminal_count, 1);
        assert.doesNotMatch(JSON.stringify(statistics), /private-device|private-command|私密正文/);
        await application.close();
        assert.equal(application.diagnostics().command_storage, null);
    } finally {
        await application.close();
    }
});
