import { DatabaseSync } from 'node:sqlite';
import { fail, type AuthenticatedDeviceContext, type QueuedPrompt } from '../../../../protocol/src/index.ts';

/** A sending entry may already have reached Alma. Never put it back into the FIFO on timeout. */
export type Delivery = 'queued' | 'confirmed' | 'outcome_unknown' | 'removed';

/** Private ledger row. Settled entries retain only identity and disposition. */
export interface AlmaQueueItem {
    itemId: string;
    sessionId: string;
    text: string;
    state: Delivery;
    device: string;
    revision: number;
    mode: string;
    /** JSON-encoded extra Alma userMessage parts (uploaded images), or `[]`. */
    parts: string;
}

/** One SQLite writer per host. Every transition is a conditional, durable statement. */
export class AlmaQueue {
    readonly #db: DatabaseSync;

    constructor(path: string) {
        this.#db = new DatabaseSync(path);
        this.#db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS prompts (
        itemId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, text TEXT NOT NULL,
        state TEXT NOT NULL, device TEXT NOT NULL, revision INTEGER NOT NULL, mode TEXT NOT NULL,
        parts TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS pending ON prompts(sessionId,state);
    `);
        try {
            this.#db.exec("ALTER TABLE prompts ADD COLUMN parts TEXT NOT NULL DEFAULT '[]'");
        } catch {
            /* Existing databases already have the column. */
        }
    }

    /** Reserve an immutable identity before the first socket write. */
    add(sessionId: string, id: string, text: string, state: Delivery, mode: string, ctx?: AuthenticatedDeviceContext, parts = '[]'): void {
        this.#db
            .prepare('INSERT INTO prompts (itemId,sessionId,text,state,device,revision,mode,parts) VALUES (?,?,?,?,?,?,?,?)')
            .run(id, sessionId, text, state, ctx?.device_id ?? '', ctx?.revision ?? 0, mode, parts);
    }

    /** Read by both keys so a different thread cannot confirm a command. */
    get(sessionId: string, id: string): AlmaQueueItem | undefined {
        return this.#db.prepare('SELECT * FROM prompts WHERE sessionId=? AND itemId=?').get(sessionId, id) as unknown as AlmaQueueItem | undefined;
    }

    /** Queue order is the SQLite insertion order, including after a crash. */
    pending(sessionId: string): AlmaQueueItem[] {
        return this.#db
            .prepare("SELECT * FROM prompts WHERE sessionId=? AND state IN ('queued','outcome_unknown') ORDER BY rowid")
            .all(sessionId) as unknown as AlmaQueueItem[];
    }

    /** Only unsent entries are editable. */
    list(sessionId: string): QueuedPrompt[] {
        return this.pending(sessionId)
            .filter(item => item.state === 'queued')
            .map(item => ({
                item_id: item.itemId,
                placement: 'queued',
                text: item.text.length > 2000 ? item.text.slice(0, 2000) + '…' : item.text,
            }));
    }

    /** Recover only sessions with unresolved work. */
    sessions(): string[] {
        return this.#db
            .prepare("SELECT DISTINCT sessionId FROM prompts WHERE state IN ('queued','outcome_unknown')")
            .all()
            .map(row => String(row.sessionId));
    }

    /** Change only an item whose state was not changed by a concurrent action. */
    transition(item: AlmaQueueItem, next: Delivery, text = item.text, mode = item.mode): void {
        const result = this.#db
            .prepare('UPDATE prompts SET state=?,text=?,mode=? WHERE itemId=? AND sessionId=? AND state=? AND text=?')
            .run(next, next === 'confirmed' || next === 'removed' ? '' : text, mode, item.itemId, item.sessionId, item.state, item.text);
        if (!result.changes) {
            fail('NOT_FOUND');
        }
    }

    /** Close after all in-flight waiters have been invalidated. */
    close(): void {
        this.#db.close();
    }
}
