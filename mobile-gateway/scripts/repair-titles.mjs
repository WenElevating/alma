// Explicit offline maintenance only. The running gateway never opens Alma's thread database.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { mobileTitle } from '../src/integrations/alma/mapping/title.ts';

const digest = value => createHash('sha256').update(value).digest('hex');
const placeholder = '新会话';

// Scope the repair to the exact old gateway sentinel and a mobile command on
// the first user message. Ignore partial, private, discarded and live threads.
function candidates(db) {
    const rows = db
        .prepare(
            'SELECT id FROM chat_threads t WHERE title=? AND is_generating=0 AND is_incognito=0 AND parent_thread_id IS NULL ' +
                'AND NOT EXISTS (SELECT 1 FROM thread_trash WHERE thread_id=t.id) ' +
                "AND json_extract(metadata,'$.autoTitle') IS NULL AND coalesce(json_extract(metadata,'$.titleByUser'),0)=0"
        )
        .all(placeholder);
    const messages = db.prepare(
        "SELECT message,metadata FROM chat_messages WHERE thread_id=? AND json_extract(message,'$.role')='user' ORDER BY timestamp,rowid"
    );
    const result = [];
    for (const { id } of rows) {
        for (const row of messages.iterate(id)) {
            if (!/^mobile:[a-f0-9]{64}$/.test(JSON.parse(row.metadata || '{}')?.optimisticId)) break;
            const msg = JSON.parse(row.message);
            if (!Array.isArray(msg.parts)) continue;
            const title = mobileTitle(
                msg.parts
                    .filter(p => p?.type === 'text' && typeof p.text === 'string')
                    .map(p => p.text)
                    .join(' ')
            );
            if (!title) continue;
            if (title !== placeholder && title !== 'New Chat') result.push({ id, title });
            break;
        }
    }
    return result;
}

export function repairTitles(db, mode, backup) {
    if (mode === 'preview') return candidates(db).length;
    if (!['apply', 'rollback'].includes(mode) || !backup) throw Error('An action and a private rollback file are required');
    db.exec('BEGIN IMMEDIATE');
    try {
        let count = 0;
        const change = db.prepare(
            "UPDATE chat_threads SET title=? WHERE id=? AND title=? AND is_generating=0 AND coalesce(json_extract(metadata,'$.titleByUser'),0)=0 AND json_extract(metadata,'$.autoTitle') IS NULL"
        );
        if (mode === 'apply') {
            const rows = candidates(db);
            if (rows.length) {
                // Save only identifiers and fingerprints. Never save or print prompts.
                const records = rows.map(({ id, title }) => ({ id, hash: digest(title) }));
                writeFileSync(backup, JSON.stringify({ schema: 1, records }), { flag: 'wx', mode: 0o600, flush: true });
                for (const { id, title } of rows) count += change.run(title, id, placeholder).changes;
                if (count !== rows.length) throw Error('A thread changed during repair');
            }
        } else {
            const saved = JSON.parse(readFileSync(backup, 'utf8'));
            if (saved.schema !== 1 || !Array.isArray(saved.records)) throw Error('Invalid rollback file');
            const read = db.prepare('SELECT title FROM chat_threads WHERE id=?');
            for (const { id, hash } of saved.records) {
                const title = read.get(id)?.title;
                if (title && digest(title) === hash) count += change.run(placeholder, id, title).changes;
            }
        }
        if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw Error('Thread database integrity check failed');
        db.exec('COMMIT');
        return count;
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

if (import.meta.main) {
    const [mode, path, backup] = process.argv.slice(2);
    if (!path || !existsSync(path)) throw Error('Pass preview, apply or rollback and an existing Alma database path');
    const db = new DatabaseSync(path, { readOnly: mode === 'preview' });
    try {
        console.log(JSON.stringify({ mode, count: repairTitles(db, mode, backup) }));
    } finally {
        db.close();
    }
}
