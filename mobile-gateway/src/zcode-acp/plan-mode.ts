import { isAbsolute, relative } from 'node:path';
import { obj, parseEvent } from '../integrations/zcode/protocol.ts';
import type { ZcodeAppServer } from '../integrations/zcode/process.ts';
import { isZcodeMode } from './mapping.ts';

// ZCode keeps the underlying permission even in plan mode. In particular,
// session.mode === 'guarded' alone says nothing about whether edits are allowed.
export function planMode(value: unknown) {
    const { mode, planEnabled } = obj(value);
    if (!isZcodeMode(mode) || typeof planEnabled !== 'boolean' || (mode === 'plan' && !planEnabled)) return;
    return {
        currentModeId: planEnabled ? 'plan' : mode,
        _meta: { zcodePlanEnabled: planEnabled, zcodeBaseMode: mode },
    };
}

/** Recover a missed mode notification from the bounded replay window of this snapshot only. */
export async function snapshotPlanMode(server: ZcodeAppServer, sessionId: string, snapshot: Record<string, unknown>, after = 0) {
    const session = obj(snapshot.session);
    if (session.sessionId !== sessionId) return;
    const direct = planMode(session);
    if (direct) return direct;
    const last = obj(snapshot.runtime).eventSeq;
    if (typeof last !== 'number' || !Number.isSafeInteger(last) || last <= after) return;
    let timer: NodeJS.Timeout | undefined;
    try {
        // Optional replay must not delay opening a resumed conversation for the
        // app-server's normal 30-second request deadline.
        const afterSeq = Math.max(after, last - 64);
        const result = obj(
            await Promise.race([
                server.request('session/events', { sessionId, afterSeq, limit: 64 }),
                new Promise<undefined>(resolve => {
                    timer = setTimeout(() => resolve(undefined), 500);
                    timer.unref();
                }),
            ])
        );
        let latest = afterSeq;
        let mode: ReturnType<typeof planMode>;
        for (const raw of Array.isArray(result.events) ? result.events : []) {
            const event = parseEvent(raw);
            if (!event || event.sessionId !== sessionId || event.type !== 'session.updated' || event.seq > last || event.seq <= latest) continue;
            const payload = obj(event.payload);
            if (!('planEnabled' in payload || 'mode' in payload)) continue;
            latest = event.seq;
            mode = payload.mode === session.mode ? planMode(payload) : undefined;
        }
        return mode;
    } catch {
        // Some app-server versions do not retain a replay window across restarts.
        return;
    } finally {
        clearTimeout(timer);
    }
}

/** Offline evidence must join the bound root and its execution state in a single SQLite snapshot.
 * A cold resume additionally has to agree with the base reported by the new process. */
export async function persistedPlanMode(file: string | undefined, sessionId: string, cwd: string, base?: unknown) {
    if (!file || !isAbsolute(file) || !sessionId || !isAbsolute(cwd) || (base !== undefined && !isZcodeMode(base))) return;
    try {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(file, { readOnly: true, timeout: 50 });
        try {
            const rows = db
                .prepare(
                    `SELECT s.directory,s.path,e.data FROM session s JOIN session_entry e ON e.session_id=s.id
                WHERE s.id=? AND s.parent_id IS NULL AND s.time_deleted IS NULL AND s.time_archived IS NULL
                AND s.time_compacting IS NULL AND e.type='runtime/execution_state' LIMIT 2`
                )
                .all(sessionId);
            if (rows.length !== 1 || typeof rows[0]?.data !== 'string') return;
            for (const path of [rows[0].directory, rows[0].path]) {
                if (typeof path !== 'string' || !isAbsolute(path) || relative(cwd, path) !== '') return;
            }
            const state = obj(JSON.parse(rows[0].data));
            if (state.mode !== 'plan' && (base === undefined || state.mode === base)) return planMode(state);
        } finally {
            db.close();
        }
    } catch {
        // Missing schema, a locked database, or a malformed row is not proof of an exit.
        return;
    }
}
