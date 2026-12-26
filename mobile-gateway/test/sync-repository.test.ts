import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RemoteDatabase } from '../src/storage/database.ts';
import { SqliteSyncRepository } from '../src/storage/sync-repository.ts';
import type { SyncCheckpointKey } from '../src/events/ports.ts';

const scratch = async (name: string): Promise<string> => join(await mkdtemp(join(tmpdir(), `dsh-sync-${name}-`)), 'test.db');

const key = (over: Partial<SyncCheckpointKey> = {}): SyncCheckpointKey => ({
    device_id: 'device-1',
    consumer_id: 'tab-a',
    session_id: 'session-1',
    log_generation: 'gen-1',
    ...over,
});
const cursor = (over: { coverage_id?: string; coverage_start_seq?: number; applied_through_seq?: number } = {}) => ({
    log_generation: 'gen-1',
    coverage_id: over.coverage_id ?? 'cov-1',
    coverage_start_seq: over.coverage_start_seq ?? 0,
    applied_through_seq: over.applied_through_seq ?? 100,
});

function fixture(): { database: RemoteDatabase; repository: SqliteSyncRepository } {
    const database = new RemoteDatabase(':memory:');
    return { database, repository: new SqliteSyncRepository(database) };
}

test('v3 databases migrate to v7 without damaging device and command records', async () => {
    const path = await scratch('migration');
    const legacy = new DatabaseSync(path);
    legacy.exec(`
    CREATE TABLE devices(device_id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE credentials(hash TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(device_id), kind TEXT NOT NULL, expires_at INTEGER NOT NULL, revision INTEGER NOT NULL, consumed_at INTEGER);
    CREATE TABLE pairings(id TEXT PRIMARY KEY, challenge_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL, claim_hash TEXT, name TEXT, fingerprint TEXT, scopes TEXT, workspaces TEXT, status TEXT NOT NULL);
    CREATE TABLE commands(device_id TEXT NOT NULL, command_id TEXT NOT NULL, kind TEXT NOT NULL, payload_hash TEXT NOT NULL, session_id TEXT, state TEXT NOT NULL, result TEXT, error TEXT, received_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(device_id,command_id));
    CREATE TABLE control_events(control_seq INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT, command_id TEXT, kind TEXT NOT NULL, at INTEGER NOT NULL, metadata TEXT NOT NULL);
    CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    PRAGMA user_version=3;
  `);
    legacy.prepare('INSERT INTO devices(device_id,value) VALUES(?,?)').run('keep-1', JSON.stringify({ device_id: 'keep-1' }));
    legacy
        .prepare('INSERT INTO commands(device_id,command_id,kind,payload_hash,state,received_at,updated_at) VALUES(?,?,?,?,?,?,?)')
        .run('keep-1', 'cmd-1', 'create', 'hash', 'applied', 1, 2);
    legacy.prepare("INSERT INTO metadata(key,value) VALUES('desktop_id','desktop-7')").run();
    legacy.close();

    const database = new RemoteDatabase(path);
    assert.equal(Number(database.connection.prepare('PRAGMA user_version').get()?.user_version), 10);
    assert.equal(database.connection.prepare('SELECT COUNT(*) AS n FROM devices').get()?.n, 1);
    assert.equal(database.connection.prepare("SELECT state FROM commands WHERE command_id='cmd-1'").get()?.state, 'applied');
    assert.equal(database.desktopId(), 'desktop-7');
    const repository = new SqliteSyncRepository(database);
    const saved = repository.advance(key({ device_id: 'keep-1' }), cursor(), { replaceCoverage: false });
    assert.equal(saved.coverage_id, 'cov-1');
    database.close();
});

test('v4 databases migrate to v7 with the pruning index without losing checkpoints', async () => {
    const path = await scratch('v4-index');
    const database = new RemoteDatabase(path);
    const repository = new SqliteSyncRepository(database);
    repository.advance(key(), cursor({ applied_through_seq: 42 }), { replaceCoverage: true });
    database.close();

    const legacy = new DatabaseSync(path);
    legacy.exec('DROP INDEX IF EXISTS sync_checkpoints_updated_at; PRAGMA user_version=4');
    legacy.close();

    const migrated = new RemoteDatabase(path);
    assert.equal(Number(migrated.connection.prepare('PRAGMA user_version').get()?.user_version), 10);
    assert.equal(new SqliteSyncRepository(migrated).get(key())?.applied_through_seq, 42);
    assert.ok(
        migrated.connection
            .prepare("PRAGMA index_list('sync_checkpoints')")
            .all()
            .some((row: Record<string, unknown>) => row.name === 'sync_checkpoints_updated_at')
    );
    migrated.close();
});

test('a v8 database refuses older plugin builds explicitly', async () => {
    const path = await scratch('future');
    const database = new RemoteDatabase(path);
    database.close();
    const raw = new DatabaseSync(path);
    raw.exec('PRAGMA user_version=11');
    raw.close();
    assert.throws(() => new RemoteDatabase(path), /Unsupported remote database version/);
});

test('advance stores the first checkpoint for a key and reads it back', () => {
    const { database, repository } = fixture();
    const saved = repository.advance(key(), cursor(), { replaceCoverage: false });
    assert.deepEqual(saved, { coverage_id: 'cov-1', coverage_start_seq: 0, applied_through_seq: 100, updated_at: saved.updated_at });
    const loaded = repository.get(key());
    assert.equal(loaded?.coverage_id, 'cov-1');
    assert.equal(loaded?.applied_through_seq, 100);
    assert.equal(repository.get(key({ consumer_id: 'tab-b' })), null);
    database.close();
});

test('duplicate and regressive ACKs are idempotent and never move the window backward', () => {
    const { database, repository } = fixture();
    repository.advance(key(), cursor(), { replaceCoverage: false });
    const duplicate = repository.advance(key(), cursor(), { replaceCoverage: false });
    assert.equal(duplicate.applied_through_seq, 100);
    const regressive = repository.advance(key(), cursor({ applied_through_seq: 40 }), { replaceCoverage: false });
    assert.equal(regressive.applied_through_seq, 100, 'a regressive ACK must not lower the saved watermark');
    const forward = repository.advance(key(), cursor({ applied_through_seq: 150 }), { replaceCoverage: false });
    assert.equal(forward.applied_through_seq, 150);
    database.close();
});

test('same-window advance keeps coverage identity; cross-window without replacement is a no-op', () => {
    const { database, repository } = fixture();
    repository.advance(key(), cursor(), { replaceCoverage: false });
    const moved = repository.advance(key(), cursor({ coverage_start_seq: 101, applied_through_seq: 199 }), { replaceCoverage: false });
    assert.equal(moved.coverage_id, 'cov-1', 'same coverage id must keep the stored window identity');
    assert.equal(moved.applied_through_seq, 100, 'a different window must not merge into the stored one');
    const replaced = repository.advance(key(), cursor({ coverage_id: 'cov-2', coverage_start_seq: 150, applied_through_seq: 199 }), { replaceCoverage: true });
    assert.deepEqual(
        { c: replaced.coverage_id, s: replaced.coverage_start_seq, a: replaced.applied_through_seq },
        { c: 'cov-2', s: 150, a: 199 },
        'replacement swaps the whole window atomically'
    );
    database.close();
});

test('disjoint windows never merge into one coverage claim', () => {
    const { database, repository } = fixture();
    repository.advance(key(), cursor({ coverage_id: 'cov-1', coverage_start_seq: 0, applied_through_seq: 100 }), { replaceCoverage: true });
    // A fresh baseline after local cache loss claims [150,199]; the old [0,100] claim must vanish, not merge.
    repository.advance(key(), cursor({ coverage_id: 'cov-9', coverage_start_seq: 150, applied_through_seq: 199 }), { replaceCoverage: true });
    const row = repository.get(key());
    assert.equal(row?.coverage_start_seq, 150);
    assert.equal(row?.applied_through_seq, 199);
    database.close();
});

test('devices and consumers are isolated namespaces for checkpoints', () => {
    const { database, repository } = fixture();
    repository.advance(key(), cursor({ applied_through_seq: 10 }), { replaceCoverage: false });
    repository.advance(key({ consumer_id: 'tab-b' }), cursor({ applied_through_seq: 55 }), { replaceCoverage: false });
    repository.advance(key({ device_id: 'device-2' }), cursor({ applied_through_seq: 77 }), { replaceCoverage: false });
    assert.equal(repository.get(key())?.applied_through_seq, 10);
    assert.equal(repository.get(key({ consumer_id: 'tab-b' }))?.applied_through_seq, 55);
    assert.equal(repository.get(key({ device_id: 'device-2' }))?.applied_through_seq, 77);
    database.close();
});

test('separate generation keys never share a row and old generations only linger for bounded cleanup', () => {
    const { database, repository } = fixture();
    repository.advance(key(), cursor({ applied_through_seq: 10 }), { replaceCoverage: false });
    const nextGeneration = key({ log_generation: 'gen-2' });
    repository.advance(nextGeneration, { ...cursor({ applied_through_seq: 12 }), log_generation: 'gen-2' }, { replaceCoverage: false });
    assert.equal(repository.get(key())?.applied_through_seq, 10);
    assert.equal(repository.get(nextGeneration)?.applied_through_seq, 12);
    database.close();
});

test('checkpoints survive a database reopen', async () => {
    const path = await scratch('reopen');
    const database = new RemoteDatabase(path);
    const repository = new SqliteSyncRepository(database);
    repository.advance(key(), cursor({ applied_through_seq: 88 }), { replaceCoverage: false });
    database.close();
    const reopened = new RemoteDatabase(path);
    const loaded = new SqliteSyncRepository(reopened).get(key());
    assert.equal(loaded?.applied_through_seq, 88);
    reopened.close();
});

test('revoking a device deletes its sync metadata only', () => {
    const { database, repository } = fixture();
    repository.advance(key(), cursor(), { replaceCoverage: false });
    repository.advance(key({ device_id: 'device-2', consumer_id: 'tab-b' }), cursor(), { replaceCoverage: false });
    repository.deleteForDevice('device-1');
    assert.equal(repository.get(key()), null);
    assert.notEqual(repository.get(key({ device_id: 'device-2', consumer_id: 'tab-b' })), null);
    database.close();
});

test('prune removes stale rows with a bounded batch and never touches fresh ones', () => {
    const { database } = fixture();
    const now = 1_000_000_000_000;
    const stale = new SqliteSyncRepository(database, { clock: () => now - 31 * 24 * 60 * 60 * 1000 });
    for (let index = 0; index < 150; index++) {
        stale.advance(key({ consumer_id: `stale-${index}` }), cursor(), { replaceCoverage: false });
    }
    const repository = new SqliteSyncRepository(database, { clock: () => now });
    repository.advance(key({ consumer_id: 'fresh' }), cursor(), { replaceCoverage: false });
    const removed = repository.prune(now, 100);
    assert.equal(removed, 100);
    assert.equal(repository.get(key({ consumer_id: 'stale-0' })), null);
    assert.notEqual(repository.get(key({ consumer_id: 'stale-149' })), null);
    assert.notEqual(repository.get(key({ consumer_id: 'fresh' })), null);
    assert.equal(repository.prune(now, 100), 50);
    assert.equal(repository.prune(now, 100), 0);
    database.close();
});

test('stale checkpoint pruning uses an updated_at index without sorting the full table', () => {
    const { database } = fixture();
    const plan = database.connection
        .prepare(
            `EXPLAIN QUERY PLAN
    SELECT device_id,consumer_id,session_id,log_generation FROM sync_checkpoints
    WHERE updated_at < ? ORDER BY updated_at LIMIT ?`
        )
        .all(0, 100) as { detail: string }[];
    const details = plan.map(row => row.detail).join('\n');
    assert.match(details, /USING (COVERING )?INDEX sync_checkpoints_updated_at/);
    assert.doesNotMatch(details, /TEMP B-TREE FOR ORDER BY/);
    database.close();
});

test('mismatched generation between key and cursor is refused', () => {
    const { database, repository } = fixture();
    assert.throws(() => repository.advance(key({ log_generation: 'gen-1' }), { ...cursor(), log_generation: 'gen-other' }, { replaceCoverage: false }));
    database.close();
});
