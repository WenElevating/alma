import { randomUUID } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import type { TimelineItem } from '../../protocol/src/index.ts';
import type { TimelineCacheCommand, TimelineCacheState } from './cache-types.ts';

const options = workerData as { path: string; maxSessionBytes: number; maxTotalBytes: number };
mkdirSync(dirname(options.path), { recursive: true });
const database = new DatabaseSync(options.path);
const statements = new Map<string, StatementSync>();
const restoredBodies = new Map<string, { bytes: Buffer; sha256: string; touched: number }>();
let restoredBytes = 0;
database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
  CREATE TABLE IF NOT EXISTS sessions (session TEXT PRIMARY KEY, generation TEXT NOT NULL, incarnation TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 0, watermark INTEGER NOT NULL DEFAULT -1, oldest INTEGER NOT NULL DEFAULT 0,
  has_more INTEGER NOT NULL DEFAULT 1, bytes INTEGER NOT NULL DEFAULT 0, touched INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS rows (session TEXT NOT NULL, row_id TEXT NOT NULL, seq INTEGER NOT NULL, revision TEXT NOT NULL, kind TEXT NOT NULL,
  descriptor TEXT NOT NULL, body BLOB NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(session,row_id));
  CREATE INDEX IF NOT EXISTS timeline_keyset ON rows(session,seq);
  CREATE INDEX IF NOT EXISTS timeline_questions ON rows(session,kind,seq);
  CREATE INDEX IF NOT EXISTS timeline_body ON rows(session,revision);
  CREATE INDEX IF NOT EXISTS timeline_body_victims ON rows(session,seq) WHERE length(body)>0;
  CREATE INDEX IF NOT EXISTS timeline_tool_identity ON rows(session,json_extract(descriptor,'$.process.call_id'),seq);
  CREATE INDEX IF NOT EXISTS timeline_turn_identity ON rows(session,json_extract(descriptor,'$.turn_id'),seq);`);

/** Reuse the finite set of internal SQL programs rather than recompiling statements per event. */
function prepare(query: string): StatementSync {
    let statement = statements.get(query);
    if (statement === undefined) {
        statement = database.prepare(query);
        statements.set(query, statement);
    }
    return statement;
}

/** Read one session's durable version and contiguous indexed coverage. */
function state(session: string): TimelineCacheState {
    const row = prepare('SELECT * FROM sessions WHERE session=?').get(session);
    if (row === undefined) {
        throw new Error('TIMELINE_INDEX_EVICTED');
    }
    return { epoch: `${row.incarnation}:${row.epoch}`, watermark: Number(row.watermark), oldest: Number(row.oldest), hasMore: row.has_more === 1 };
}

/** Decode only the bounded descriptors selected by a keyset query. */
function selected(session: string, direction: 'before' | 'after', pivot: number, limit: number) {
    const comparison = direction === 'before' ? '<' : '>';
    const order = direction === 'before' ? 'DESC' : 'ASC';
    const coverage = state(session);
    const rows = prepare(
        `SELECT descriptor,CASE WHEN length(body)<=2048 THEN body END AS inline_body FROM rows WHERE session=? AND seq${comparison}? AND seq>=? AND seq<=? ORDER BY seq ${order} LIMIT ?`
    ).all(session, pivot, coverage.oldest, coverage.watermark, limit);
    const items = rows.map(
        /** Hydrate complete short bodies without duplicating them in persisted JSON. */ row => {
            const item = JSON.parse(String(row.descriptor)) as TimelineItem;
            const inline = row.inline_body;
            if (item.body !== undefined && inline instanceof Uint8Array && inline.byteLength === item.body.byte_length) {
                item.body.inline_text = Buffer.from(inline).toString('utf8');
            }
            return item;
        }
    );
    for (const item of items) {
        const process = item.process;
        if (process?.call_id !== undefined && (process.event_type === 'tool/call' || process.event_type === 'tool/result')) {
            const counterpart = process.event_type === 'tool/call' ? 'tool/result' : 'tool/call';
            const related = prepare(
                "SELECT descriptor FROM rows WHERE session=? AND json_extract(descriptor,'$.process.call_id')=? AND json_extract(descriptor,'$.process.event_type')=? AND seq>=? AND seq<=? ORDER BY seq DESC LIMIT 1"
            ).get(session, process.call_id, counterpart, coverage.oldest, coverage.watermark);
            if (related !== undefined) {
                const other = JSON.parse(String(related.descriptor)) as TimelineItem;
                if (process.event_type === 'tool/call') {
                    process.state = other.process?.state ?? 'done';
                } else {
                    process.name = other.process?.name;
                    process.category = other.process?.category;
                    process.detail = other.process?.detail;
                }
            } else if (process.event_type === 'tool/call' && item.turn_id !== undefined) {
                const ended = prepare(
                    "SELECT descriptor FROM rows WHERE session=? AND json_extract(descriptor,'$.turn_id')=? AND json_extract(descriptor,'$.process.event_type')='turn/end' AND seq>? AND seq<=? ORDER BY seq LIMIT 1"
                ).get(session, item.turn_id, item.sort_seq, coverage.watermark);
                if (ended !== undefined) {
                    const outcome = (JSON.parse(String(ended.descriptor)) as TimelineItem).outcome?.kind;
                    process.state = outcome === 'failed' || outcome === 'aborted' ? 'failed' : 'done';
                }
            }
        }
        if (item.kind === 'answer' || item.kind === 'process') {
            const question = prepare("SELECT descriptor FROM rows WHERE session=? AND kind='user' AND seq<? AND seq>=? ORDER BY seq DESC LIMIT 1").get(
                session,
                item.sort_seq,
                coverage.oldest
            );
            if (question !== undefined) {
                const user = JSON.parse(String(question.descriptor)) as TimelineItem;
                item.context = { row_id: user.row_id, preview: user.preview };
            }
        }
    }
    if (direction === 'before') {
        items.reverse();
    }
    const first = items[0]?.sort_seq;
    const last = items.at(-1)?.sort_seq;
    return {
        items,
        before:
            first !== undefined &&
            prepare('SELECT 1 FROM rows WHERE session=? AND seq<? AND seq>=? LIMIT 1').get(session, first, coverage.oldest) !== undefined,
        after:
            last !== undefined &&
            prepare('SELECT 1 FROM rows WHERE session=? AND seq>? AND seq<=? LIMIT 1').get(session, last, coverage.watermark) !== undefined,
    };
}

/** Apply one bounded batch atomically, including epoch and resource accounting. */
function apply(command: Extract<TimelineCacheCommand, { op: 'apply' }>): TimelineCacheState {
    database.exec('BEGIN IMMEDIATE');
    try {
        let changed = command.replace;
        for (const row of command.rows) {
            const previous = prepare('SELECT revision,bytes FROM rows WHERE session=? AND row_id=?').get(command.session, row.item.row_id);
            if (previous?.revision === row.item.revision) {
                continue;
            }
            changed ||= previous !== undefined;
            const stored = structuredClone(row.item);
            if (stored.body !== undefined) {
                delete stored.body.inline_text;
            }
            const descriptor = JSON.stringify(stored);
            const body = Buffer.from(row.text, 'utf8');
            const bytes = body.byteLength + Buffer.byteLength(descriptor);
            prepare('INSERT OR REPLACE INTO rows VALUES(?,?,?,?,?,?,?,?)').run(
                command.session,
                row.item.row_id,
                row.item.sort_seq,
                row.item.revision,
                row.item.kind,
                descriptor,
                body,
                bytes
            );
            prepare('UPDATE sessions SET bytes=bytes+? WHERE session=?').run(bytes - Number(previous?.bytes ?? 0), command.session);
        }
        prepare('UPDATE sessions SET epoch=epoch+?, watermark=MAX(watermark,?),oldest=?,has_more=?,touched=? WHERE session=?').run(
            changed ? 1 : 0,
            command.watermark,
            command.oldest,
            command.hasMore ? 1 : 0,
            Date.now(),
            command.session
        );
        let bytes = Number(prepare('SELECT bytes FROM sessions WHERE session=?').get(command.session)!.bytes);
        while (bytes > options.maxSessionBytes) {
            const victim = prepare('SELECT row_id,length(body) AS length FROM rows WHERE session=? AND length(body)>0 ORDER BY seq LIMIT 1').get(
                command.session
            );
            if (victim === undefined) {
                throw new Error('TIMELINE_SESSION_QUOTA');
            }
            prepare("UPDATE rows SET body=X'',bytes=bytes-? WHERE session=? AND row_id=?").run(victim.length!, command.session, victim.row_id!);
            prepare('UPDATE sessions SET bytes=bytes-? WHERE session=?').run(victim.length!, command.session);
            bytes -= Number(victim.length);
        }
        let total = Number(prepare('SELECT COALESCE(SUM(bytes),0) AS total FROM sessions').get()!.total);
        while (total > options.maxTotalBytes) {
            const victim = prepare('SELECT session,bytes FROM sessions WHERE session<>? ORDER BY touched LIMIT 1').get(command.session);
            if (victim === undefined) {
                throw new Error('TIMELINE_TOTAL_QUOTA');
            }
            prepare('DELETE FROM rows WHERE session=?').run(victim.session!);
            prepare('DELETE FROM sessions WHERE session=?').run(victim.session!);
            total -= Number(victim.bytes);
        }
        database.exec('COMMIT');
    } catch (error) {
        database.exec('ROLLBACK');
        throw error;
    }
    // A single supported eight-MiB body can exceed the threshold in one transaction.
    // Automatic checkpoints recycle WAL pages but do not immediately shrink the file.
    const walBytes = options.path === ':memory:' ? 0 : (statSync(`${options.path}-wal`, { throwIfNoEntry: false })?.size ?? 0);
    if (walBytes > 4 * 1024 * 1024) {
        database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }
    return state(command.session);
}

/** Execute one serialized SQL operation; callers never send raw host events. */
function execute(command: TimelineCacheCommand): unknown {
    switch (command.op) {
        case 'init': {
            const existing = prepare('SELECT generation FROM sessions WHERE session=?').get(command.session);
            if (existing !== undefined && existing.generation !== command.generation) {
                prepare('DELETE FROM rows WHERE session=?').run(command.session);
                prepare('DELETE FROM sessions WHERE session=?').run(command.session);
            }
            prepare('INSERT OR IGNORE INTO sessions(session,generation,incarnation,touched) VALUES(?,?,?,?)').run(
                command.session,
                command.generation,
                randomUUID(),
                Date.now()
            );
            return state(command.session);
        }
        case 'apply':
            return apply(command);
        case 'state':
            return state(command.session);
        case 'page':
            return selected(command.session, command.direction, command.pivot, command.limit);
        case 'around': {
            const anchor = prepare('SELECT seq FROM rows WHERE session=? AND row_id=?').get(command.session, command.rowId);
            if (anchor === undefined) {
                return selected(command.session, 'before', Number.MAX_SAFE_INTEGER, command.limit);
            }
            const before = selected(command.session, 'before', Number(anchor.seq), Math.floor(command.limit / 2));
            const after = selected(command.session, 'after', Number(anchor.seq) - 1, command.limit - before.items.length);
            return { items: [...before.items, ...after.items], before: before.before, after: after.after };
        }
        case 'body': {
            const restoredKey = JSON.stringify([command.session, command.bodyId, command.revision]);
            const restored = restoredBodies.get(restoredKey);
            if (restored !== undefined && restored.touched + 60000 > Date.now()) {
                restored.touched = Date.now();
                if (command.offset > restored.bytes.byteLength) {
                    return null;
                }
                const chunk = restored.bytes.subarray(command.offset, command.offset + command.maxBytes);
                return { data: chunk.toString('base64'), next: command.offset + chunk.byteLength, total: restored.bytes.byteLength, sha256: restored.sha256 };
            }
            const row = prepare('SELECT descriptor,length(body) AS total,substr(body,?,?) AS chunk FROM rows WHERE session=? AND row_id=? AND revision=?').get(
                command.offset + 1,
                command.maxBytes,
                command.session,
                command.bodyId,
                command.revision
            );
            if (row === undefined || command.offset > Number(row.total)) {
                return null;
            }
            const descriptor = JSON.parse(String(row.descriptor)) as TimelineItem;
            if (Number(row.total) !== descriptor.body?.byte_length) {
                return null;
            }
            const bytes = row.chunk === null ? Buffer.alloc(0) : Buffer.from(row.chunk as Uint8Array);
            return { data: bytes.toString('base64'), next: command.offset + bytes.length, total: Number(row.total), sha256: descriptor.body!.sha256 };
        }
        case 'slice': {
            const body = Buffer.from(command.text);
            if (command.offset > body.byteLength) {
                return null;
            }
            const chunk = body.subarray(command.offset, command.offset + command.maxBytes);
            const restoredKey = JSON.stringify([command.session, command.bodyId, command.revision]);
            const old = restoredBodies.get(restoredKey);
            restoredBytes -= old?.bytes.byteLength ?? 0;
            restoredBodies.delete(restoredKey);
            while (restoredBodies.size >= 4 || restoredBytes + body.byteLength > 16 * 1024 * 1024) {
                const first = restoredBodies.entries().next().value;
                if (first === undefined) {
                    break;
                }
                restoredBytes -= first[1].bytes.byteLength;
                restoredBodies.delete(first[0]);
            }
            restoredBodies.set(restoredKey, { bytes: body, sha256: command.sha256, touched: Date.now() });
            restoredBytes += body.byteLength;
            return { data: chunk.toString('base64'), next: command.offset + chunk.byteLength, total: body.byteLength, sha256: command.sha256 };
        }
        case 'close':
            database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
            database.close();
            return null;
    }
}

parentPort!.on(
    'message',
    /** Keep failures local to one request and preserve worker availability. */ (message: { id: number; command: TimelineCacheCommand }) => {
        try {
            const result = execute(message.command);
            parentPort!.postMessage({ id: message.id, result });
            if (message.command.op === 'close') {
                parentPort!.close();
            }
        } catch (error) {
            parentPort!.postMessage({ id: message.id, error: error instanceof Error ? error.message : 'TIMELINE_CACHE_ERROR' });
        }
    }
);
