import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { repairTitles } from '../scripts/repair-titles.mjs';

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), 'alma-repair-'));
    const db = new DatabaseSync(':memory:');
    t.after(() => {
        db.close();
        rmSync(dir, { recursive: true, force: true });
    });
    db.exec(
        'CREATE TABLE chat_threads(id TEXT PRIMARY KEY,title TEXT,metadata TEXT,is_incognito INT,is_generating INT,parent_thread_id TEXT,updated_at TEXT); CREATE TABLE chat_messages(thread_id TEXT,message TEXT,metadata TEXT,timestamp INT); CREATE TABLE thread_trash(thread_id TEXT);'
    );
    for (const id of ['a', 'b', 'custom', 'other', 'empty', 'private', 'running', 'trash', 'auto', 'manual-placeholder', 'desktop', 'not-first']) {
        db.prepare('INSERT INTO chat_threads VALUES(?,?,?,?,?,?,?)').run(
            id,
            id === 'custom' ? 'manual' : id === 'other' ? 'New Chat' : '新会话',
            id === 'auto' ? '{"autoTitle":"previous"}' : '{}',
            Number(id === 'private'),
            Number(id === 'running'),
            null,
            '2026'
        );
        if (id === 'empty') continue;
        const text = id === 'a' ? '  项目   计划\n请确认 ' : '📌'.repeat(55);
        const msg = JSON.stringify({ role: 'user', parts: [{ type: 'text', text }] });
        if (id === 'not-first') db.prepare('INSERT INTO chat_messages VALUES(?,?,?,1)').run(id, msg, '{}');
        db.prepare('INSERT INTO chat_messages VALUES(?,?,?,2)').run(
            id,
            msg,
            JSON.stringify({ optimisticId: id === 'desktop' ? 'client-id' : 'mobile:' + 'f'.repeat(64) })
        );
    }
    db.exec("INSERT INTO thread_trash VALUES('trash')");
    db.prepare("UPDATE chat_threads SET metadata=? WHERE id='manual-placeholder'").run(JSON.stringify({ titleByUser: true }));
    return { db, backup: join(dir, 'undo.json'), get: id => db.prepare('SELECT title FROM chat_threads WHERE id=?').get(id).title };
}
test('repair only old gateway first messages offline, idempotently, with conditional rollback', t => {
    const { db, backup, get } = fixture(t);
    assert.equal(repairTitles(db, 'preview'), 2);
    assert.equal(get('a'), '新会话');
    assert.equal(repairTitles(db, 'apply', backup), 2);
    assert.equal(get('a'), '项目 计划 请确认');
    assert.equal(Array.from(get('b')).length, 48);
    assert.equal(get('custom'), 'manual');
    assert.equal(get('manual-placeholder'), '新会话');
    assert.equal(get('other'), 'New Chat');
    assert.equal(get('empty'), '新会话');
    assert.equal(repairTitles(db, 'apply', backup), 0);
    assert.ok(!readFileSync(backup, 'utf8').includes('项目'));
    db.exec("UPDATE chat_threads SET title='renamed' WHERE id='b'");
    assert.equal(repairTitles(db, 'rollback', backup), 1);
    assert.equal(get('a'), '新会话');
    assert.equal(get('b'), 'renamed');
});
test('a storage error rolls the complete repair back', t => {
    const { db, backup, get } = fixture(t);
    db.exec("CREATE TRIGGER deny BEFORE UPDATE ON chat_threads WHEN NEW.id='b' BEGIN SELECT RAISE(ABORT,'test abort'); END;");
    assert.throws(() => repairTitles(db, 'apply', backup), /test abort/);
    assert.equal(get('a'), '新会话');
});
test('use the first nonblank mobile text and leave later manual edits alone on rollback', t => {
    const { db, backup, get } = fixture(t);
    const blank = JSON.stringify({ role: 'user', parts: [{ type: 'text', text: '   ' }] });
    db.prepare("INSERT INTO chat_messages VALUES('a',?,?,1)").run(blank, JSON.stringify({ optimisticId: 'mobile:' + 'c'.repeat(64) }));
    assert.equal(repairTitles(db, 'apply', backup), 2);
    assert.equal(get('a'), '项目 计划 请确认');
    db.prepare("UPDATE chat_threads SET metadata=? WHERE id='a'").run(JSON.stringify({ titleByUser: true }));
    assert.equal(repairTitles(db, 'rollback', backup), 1);
    assert.equal(get('a'), '项目 计划 请确认');
});
