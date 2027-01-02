import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
    TurnIntent,
    TurnSubmissionDisposition,
    TurnSubmissionFilePart,
    TurnSubmissionPart,
    TurnSubmissionReceipt,
    TurnSubmissionReply,
    TurnSubmissionRequest,
    TurnSubmissionResume,
    TurnSubmissionSettings,
    TurnSubmissionState,
} from '../shared/turn-submission';

const validId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const validOwner = /^[a-f0-9]{32}$/i;
const validCode = /^[A-Za-z0-9_.-]{1,64}$/;
const day = 86_400_000;
const maxParts = 64;
const maxPartsBytes = 256 * 1024;
const maxImages = 6;
const maxImageBytes = 8 * 1024 * 1024;
const maxMessageImageBytes = 32 * 1024 * 1024;
const maxImagePixels = 40_000_000;
const maxDimension = 20_000;
const galleryUrl = /^(?:https?:\/\/localhost:\d{1,5})?\/api\/gallery\/cache\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const attachmentIdPattern = /^sha256:[a-f0-9]{64}$/;
const defaultRetentionMs = 30 * day;
const defaultResumeTtlMs = 30 * 60_000;
const dispositions: ReadonlySet<string> = new Set(['executed', 'steered']);
const intents: ReadonlySet<string> = new Set(['nextTurn', 'steer']);
const imageTypes: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const textKeys = ['type', 'text'];
const fileKeys = ['type', 'filename', 'mediaType', 'url', 'attachmentId', 'bytes', 'width', 'height'];

/** Idempotent schema owned by this journal; also run from database-sqlite's initialization. */
export const TURN_SUBMISSION_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS agent_turn_submissions (
    thread TEXT NOT NULL, owner TEXT NOT NULL, commandId TEXT NOT NULL, fingerprint TEXT NOT NULL,
    runner TEXT NOT NULL, state TEXT NOT NULL, seq INTEGER NOT NULL, code TEXT,
    messageId TEXT, settingsRevision INTEGER, disposition TEXT,
    tokenHash TEXT, resumeExpiresAt INTEGER, startedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
    PRIMARY KEY(thread, owner, commandId));
CREATE UNIQUE INDEX IF NOT EXISTS one_processing_turn_submission ON agent_turn_submissions(thread) WHERE state='processing';
CREATE INDEX IF NOT EXISTS turn_submission_retention ON agent_turn_submissions(updatedAt) WHERE state IN ('committed','rejected');
CREATE INDEX IF NOT EXISTS turn_submission_owner_time ON agent_turn_submissions(owner, startedAt);
CREATE TABLE IF NOT EXISTS agent_turn_submission_bindings (
    thread TEXT NOT NULL, owner TEXT NOT NULL, commandId TEXT NOT NULL, messageId TEXT NOT NULL,
    disposition TEXT NOT NULL, settingsRevision INTEGER, boundAt INTEGER NOT NULL,
    PRIMARY KEY(thread, owner, commandId));`;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControl(value: string): boolean {
    for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
}

function positiveInt(value: unknown, max: number): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max;
}

function parsePart(value: unknown): TurnSubmissionPart | undefined {
    if (!isRecord(value) || typeof value.type !== 'string') return;
    if (value.type === 'text') {
        if (typeof value.text !== 'string') return;
        if (Object.keys(value).some(key => !textKeys.includes(key))) return;
        return { type: 'text', text: value.text };
    }
    if (value.type !== 'file') return;
    const keys = Object.keys(value);
    if (keys.length !== fileKeys.length || keys.some(key => !fileKeys.includes(key))) return;
    const { filename, mediaType, url, attachmentId, bytes, width, height } = value;
    if (typeof filename !== 'string' || !filename || filename.length > 255 || hasControl(filename) || /[\\/]/.test(filename)) return;
    if (typeof mediaType !== 'string' || !imageTypes.has(mediaType)) return;
    if (typeof url !== 'string' || url.length > 512 || !galleryUrl.test(url)) return;
    if (typeof attachmentId !== 'string' || !attachmentIdPattern.test(attachmentId)) return;
    if (!positiveInt(bytes, maxImageBytes) || !positiveInt(width, maxDimension) || !positiveInt(height, maxDimension)) return;
    if (width * height > maxImagePixels) return;
    const part: TurnSubmissionFilePart = {
        type: 'file',
        filename,
        mediaType: mediaType as TurnSubmissionFilePart['mediaType'],
        url,
        attachmentId,
        bytes,
        width,
        height,
    };
    return part;
}

function parseParts(value: unknown): TurnSubmissionPart[] | undefined {
    if (!Array.isArray(value) || value.length < 1 || value.length > maxParts) return;
    const parts: TurnSubmissionPart[] = [];
    let files = 0;
    let imageBytes = 0;
    let hasContent = false;
    for (const item of value) {
        const part = parsePart(item);
        if (!part) return;
        if (part.type === 'file') {
            files++;
            imageBytes += part.bytes;
            hasContent = true;
        } else if (part.text.length > 0) {
            hasContent = true;
        }
        parts.push(part);
    }
    if (!hasContent || files > maxImages || imageBytes > maxMessageImageBytes) return;
    let bytes: number;
    try {
        bytes = Buffer.byteLength(JSON.stringify(parts), 'utf8');
    } catch {
        return;
    }
    if (bytes > maxPartsBytes) return;
    return parts;
}

/** `null` = present but invalid; `undefined` = absent. Exactly one settings mode may be given. */
function parseSettings(value: unknown): TurnSubmissionSettings | undefined | null {
    if (value === undefined) return;
    if (!isRecord(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== 1) return null;
    const key = keys[0];
    if (key === 'expectedSettingsRevision') {
        const revision = value[key];
        return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0 ? { expectedSettingsRevision: revision } : null;
    }
    if (key === 'useDesktopCurrent') return value[key] === true ? { useDesktopCurrent: true } : null;
    if (key === 'settingsOperationId') {
        const operationId = value[key];
        return typeof operationId === 'string' && validId.test(operationId) ? { settingsOperationId: operationId } : null;
    }
    return null;
}

/** Strict, bounded parsing: only the proposed fields, no caller-chosen sessions or extra options. */
export function parseTurnSubmissionRequest(value: unknown): TurnSubmissionRequest | undefined {
    if (!isRecord(value)) return;
    if (Object.keys(value).some(key => !['commandId', 'threadId', 'parts', 'intent', 'settings'].includes(key))) return;
    const { commandId, threadId, parts, intent, settings } = value;
    if (typeof commandId !== 'string' || !validId.test(commandId)) return;
    if (typeof threadId !== 'string' || !threadId || threadId.length > 128 || hasControl(threadId)) return;
    if (typeof intent !== 'string' || !intents.has(intent)) return;
    const parsedParts = parseParts(parts);
    if (!parsedParts) return;
    const parsedSettings = parseSettings(settings);
    if (parsedSettings === null) return;
    return {
        commandId,
        threadId,
        parts: parsedParts,
        intent: intent as TurnIntent,
        ...(parsedSettings ? { settings: parsedSettings } : {}),
    };
}

/** Key-order independent JSON for hashing; `undefined` members are absent, not null. */
function canonical(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    const record = value as Record<string, unknown>;
    return (
        '{' +
        Object.keys(record)
            .sort()
            .filter(key => record[key] !== undefined)
            .map(key => JSON.stringify(key) + ':' + canonical(record[key]))
            .join(',') +
        '}'
    );
}

/** Covers content, attachments, intent and settings condition; excludes commandId and resume credentials. */
export function submissionFingerprint(input: TurnSubmissionRequest): string {
    return createHash('sha256')
        .update(canonical({ threadId: input.threadId, parts: input.parts, intent: input.intent, settings: input.settings ?? null }))
        .digest('hex');
}

/** What the desktop decides at registration and again when a deferred command resumes. */
export type TurnSubmitDecision = { accept: true } | { reject: string } | { defer: string };

/** Both preparation guards are held for the duration of a turn. A live steer joins that turn. */
export function turnSubmissionBlock(
    input: TurnSubmissionRequest,
    thread: { configuring: boolean; preparing: boolean; busy: boolean; live: boolean; managed: boolean }
): TurnSubmitDecision | undefined {
    if (thread.configuring) return { defer: 'deferred_busy' };
    if (input.intent === 'steer') {
        if (!thread.live) return { reject: 'NO_ACTIVE_TURN' };
    } else if (thread.preparing || thread.busy) {
        return { defer: 'deferred_busy' };
    }
    if (!thread.managed && input.settings && !input.settings.useDesktopCurrent) return { reject: 'AGENT_SETTINGS_CONFLICT' };
}

export function isSubmissionResume(value: unknown): value is TurnSubmissionResume {
    return (
        isRecord(value) &&
        positiveInt(value.receiptSeq, Number.MAX_SAFE_INTEGER) &&
        typeof value.token === 'string' &&
        value.token.length >= 8 &&
        value.token.length <= 256
    );
}

/**
 * `acquired: true` means this call created the processing record (or consumed a
 * deferred credential into a new processing record) and is the only caller
 * allowed to enter the execution entry. Returning an existing processing
 * receipt has `acquired: false`.
 */
export type TurnSubmissionTakeResult = { receipt: TurnSubmissionReply; acquired: boolean } | 'OPERATION_CONFLICT' | 'BUSY' | 'INVALID_OPERATION';

export type TurnSubmissionResumeResult = { receipt: TurnSubmissionReply; acquired: boolean } | 'OPERATION_CONFLICT' | 'NOT_FOUND' | 'INVALID_OPERATION';

export type TurnSubmissionRecoveryResult = { receipt: TurnSubmissionReply } | 'OPERATION_CONFLICT' | 'NOT_FOUND' | 'NOT_DEFERRED' | 'INVALID_OPERATION';

export interface TurnSubmissionOptions {
    now?: () => number;
    resumeTtlMs?: number;
    retentionMs?: number;
    ownerLimitPerMinute?: number;
}

export interface TurnSubmissionCommit {
    messageId: string;
    disposition: TurnSubmissionDisposition;
    settingsRevision?: number;
}

type Stored = {
    thread: string;
    owner: string;
    commandId: string;
    fingerprint: string;
    runner: string;
    state: TurnSubmissionState;
    seq: number;
    code: string | null;
    messageId: string | null;
    settingsRevision: number | null;
    disposition: string | null;
    tokenHash: string | null;
    resumeExpiresAt: number | null;
    startedAt: number;
    updatedAt: number;
};

type Binding = {
    thread: string;
    owner: string;
    commandId: string;
    messageId: string;
    disposition: string;
    settingsRevision: number | null;
    boundAt: number;
};

function tokenHash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

function newToken(): string {
    return randomBytes(24).toString('base64url');
}

/**
 * Durable per-pairing turn submission receipts. It never stores message bodies:
 * the fingerprint covers content and resume credentials are kept hashed.
 *
 * Call [take] inside the same IMMEDIATE transaction as the thread checks it
 * relies on, and call [commit] inside the transaction that writes the user row;
 * both write the receipt and the trusted (thread, owner, commandId, messageId)
 * binding atomically. A processing record found on startup is only trusted
 * from that binding, otherwise it stays unknown.
 */
export class TurnSubmissions {
    private readonly runner = randomUUID();

    constructor(
        private readonly db: Database.Database,
        private readonly options: TurnSubmissionOptions = {}
    ) {
        db.exec(TURN_SUBMISSION_SCHEMA_SQL);
        this.expireDeferred(this.now());
        db.prepare("DELETE FROM agent_turn_submissions WHERE state IN ('committed','rejected') AND updatedAt<?").run(this.now() - this.retentionMs());
        db.prepare('DELETE FROM agent_turn_submission_bindings WHERE boundAt<?').run(this.now() - this.retentionMs());
    }

    /**
     * Explicit startup recovery: called by the service lifecycle only after the
     * previous execution owner is known to be gone. Merely opening another
     * connection/instance must never settle a live executor's record.
     */
    recoverInterrupted(): void {
        const interrupted = this.db.prepare("SELECT * FROM agent_turn_submissions WHERE state='processing'").all() as Stored[];
        for (const row of interrupted) {
            const binding = this.binding(row.thread, row.owner, row.commandId);
            const now = this.now();
            if (binding) {
                this.db
                    .prepare(
                        `UPDATE agent_turn_submissions SET state='committed',seq=seq+1,code=NULL,messageId=?,
                        settingsRevision=?,disposition=?,updatedAt=?
                    WHERE thread=? AND owner=? AND commandId=? AND state='processing' AND runner=?`
                    )
                    .run(binding.messageId, binding.settingsRevision, binding.disposition, now, row.thread, row.owner, row.commandId, row.runner);
            } else {
                this.db
                    .prepare(
                        `UPDATE agent_turn_submissions SET state='unknown',seq=seq+1,code='outcome_unknown',updatedAt=?
                    WHERE thread=? AND owner=? AND commandId=? AND state='processing' AND runner=?`
                    )
                    .run(now, row.thread, row.owner, row.commandId, row.runner);
            }
        }
    }

    private now(): number {
        return this.options.now ? this.options.now() : Date.now();
    }

    private retentionMs(): number {
        return this.options.retentionMs ?? defaultRetentionMs;
    }

    private resumeTtlMs(): number {
        return this.options.resumeTtlMs ?? defaultResumeTtlMs;
    }

    private binding(thread: string, owner: string, commandId: string): Binding | undefined {
        return this.db.prepare('SELECT * FROM agent_turn_submission_bindings WHERE thread=? AND owner=? AND commandId=?').get(thread, owner, commandId) as
            | Binding
            | undefined;
    }

    private getRow(thread: string, owner: string, commandId: string): Stored | undefined {
        return this.db.prepare('SELECT * FROM agent_turn_submissions WHERE thread=? AND owner=? AND commandId=?').get(thread, owner, commandId) as
            | Stored
            | undefined;
    }

    private view(row: Stored): TurnSubmissionReceipt {
        const { commandId, state, seq, code, messageId, settingsRevision, disposition, updatedAt } = row;
        return {
            commandId,
            state,
            seq,
            updatedAt,
            ...(code ? { code } : {}),
            ...(messageId ? { messageId } : {}),
            ...(settingsRevision != null ? { settingsRevision } : {}),
            ...(disposition ? { disposition: disposition as TurnSubmissionDisposition } : {}),
        };
    }

    private expireDeferred(now: number): void {
        this.db
            .prepare(
                `UPDATE agent_turn_submissions SET state='rejected',seq=seq+1,code='resume_expired',
                    disposition=NULL,tokenHash=NULL,resumeExpiresAt=NULL,updatedAt=?
                WHERE state='deferred' AND resumeExpiresAt IS NOT NULL AND resumeExpiresAt<=?`
            )
            .run(now, now);
    }

    private expire(row: Stored): Stored {
        if (row.state !== 'deferred' || row.resumeExpiresAt == null) return row;
        const now = this.now();
        if (row.resumeExpiresAt > now) return row;
        this.db
            .prepare(
                `UPDATE agent_turn_submissions SET state='rejected',seq=seq+1,code='resume_expired',
                    disposition=NULL,tokenHash=NULL,resumeExpiresAt=NULL,updatedAt=?
                WHERE thread=? AND owner=? AND commandId=? AND state='deferred' AND seq=?`
            )
            .run(now, row.thread, row.owner, row.commandId, row.seq);
        return this.getRow(row.thread, row.owner, row.commandId) ?? row;
    }

    /** Expire a deferred receipt; recover an unknown one only from its trusted binding record. */
    private resolve(row: Stored): Stored {
        let current = this.expire(row);
        if (current.state !== 'unknown') return current;
        const binding = this.binding(current.thread, current.owner, current.commandId);
        if (!binding) return current;
        this.db
            .prepare(
                `UPDATE agent_turn_submissions SET state='committed',seq=seq+1,code=NULL,messageId=?,
                    settingsRevision=?,disposition=?,updatedAt=?
                WHERE thread=? AND owner=? AND commandId=? AND state='unknown' AND seq=?`
            )
            .run(
                binding.messageId,
                binding.settingsRevision,
                dispositions.has(binding.disposition) ? binding.disposition : 'executed',
                this.now(),
                current.thread,
                current.owner,
                current.commandId,
                current.seq
            );
        current = this.getRow(current.thread, current.owner, current.commandId) ?? current;
        return current;
    }

    /** Read-only lookup for the original pairing. Never returns a resume credential. */
    read(thread: string, owner: string, commandId: string): TurnSubmissionReceipt | undefined {
        const row = this.getRow(thread, owner, commandId);
        return row ? this.view(this.resolve(row)) : undefined;
    }

    private overOwnerLimit(owner: string, now: number): boolean {
        const limit = this.options.ownerLimitPerMinute ?? 60;
        if (limit <= 0) return false;
        return !!this.db.prepare('SELECT 1 FROM agent_turn_submissions WHERE owner=? AND startedAt>? LIMIT 1 OFFSET ?').get(owner, now - 60_000, limit - 1);
    }

    private insertDeferred(thread: string, owner: string, commandId: string, fingerprint: string, code: string, now: number): TurnSubmissionReply {
        const token = newToken();
        const expiresAt = now + this.resumeTtlMs();
        this.db
            .prepare(
                `INSERT INTO agent_turn_submissions (thread,owner,commandId,fingerprint,runner,state,seq,code,tokenHash,resumeExpiresAt,startedAt,updatedAt)
                VALUES (?,?,?,?,?,'deferred',1,?,?,?,?,?)`
            )
            .run(thread, owner, commandId, fingerprint, this.runner, code, tokenHash(token), expiresAt, now, now);
        const row = this.getRow(thread, owner, commandId)!;
        return { ...this.view(row), resume: { receiptSeq: row.seq, token, expiresAt } };
    }

    /**
     * Register a submission before any side effect. A repeat with the same
     * content returns the stored receipt untouched (no state, credential,
     * expiry or seq change) and never acquires execution. Only a call that
     * newly inserts a processing record returns `acquired: true`.
     */
    take(thread: string, owner: string, input: TurnSubmissionRequest, decide?: () => TurnSubmitDecision): TurnSubmissionTakeResult {
        if (!validOwner.test(owner) || !validId.test(input.commandId) || input.threadId !== thread || hasControl(thread)) {
            return 'INVALID_OPERATION';
        }
        const fingerprint = submissionFingerprint(input);
        const prior = this.getRow(thread, owner, input.commandId);
        if (prior) {
            if (prior.fingerprint !== fingerprint) return 'OPERATION_CONFLICT';
            return { receipt: this.view(this.resolve(prior)), acquired: false };
        }
        const now = this.now();
        if (this.overOwnerLimit(owner, now)) return 'BUSY';
        if (this.db.prepare("SELECT 1 FROM agent_turn_submissions WHERE thread=? AND state='processing' LIMIT 1").get(thread)) {
            return { receipt: this.insertDeferred(thread, owner, input.commandId, fingerprint, 'deferred_busy', now), acquired: false };
        }
        // A new tap can reach an idle desktop before this phone has resumed its queue head.
        // Only the owner of those tickets must wait. An explicit steer joins the live turn.
        if (
            input.intent === 'nextTurn' &&
            this.db
                .prepare("SELECT 1 FROM agent_turn_submissions WHERE thread=? AND owner=? AND state='deferred' AND resumeExpiresAt>? LIMIT 1")
                .get(thread, owner, now)
        ) {
            return { receipt: this.insertDeferred(thread, owner, input.commandId, fingerprint, 'deferred_busy', now), acquired: false };
        }
        const decision: TurnSubmitDecision = decide ? decide() : { accept: true };
        if ('reject' in decision || 'defer' in decision) {
            const code = 'reject' in decision ? decision.reject : decision.defer;
            if (typeof code !== 'string' || !validCode.test(code)) return 'INVALID_OPERATION';
            if ('defer' in decision) return { receipt: this.insertDeferred(thread, owner, input.commandId, fingerprint, code, now), acquired: false };
            this.db
                .prepare(
                    `INSERT INTO agent_turn_submissions (thread,owner,commandId,fingerprint,runner,state,seq,code,startedAt,updatedAt)
                    VALUES (?,?,?,?,?,'rejected',1,?,?,?)`
                )
                .run(thread, owner, input.commandId, fingerprint, this.runner, code, now, now);
            return { receipt: this.view(this.getRow(thread, owner, input.commandId)!), acquired: false };
        }
        if (decision.accept !== true) return 'INVALID_OPERATION';
        this.db
            .prepare(
                `INSERT INTO agent_turn_submissions (thread,owner,commandId,fingerprint,runner,state,seq,startedAt,updatedAt)
                VALUES (?,?,?,?,?,'processing',1,?,?)`
            )
            .run(thread, owner, input.commandId, fingerprint, this.runner, now, now);
        return { receipt: this.view(this.getRow(thread, owner, input.commandId)!), acquired: true };
    }

    /** Move this runner's processing record back to deferred with a fresh one-time credential. */
    private deferProcessing(thread: string, owner: string, commandId: string, code: string): TurnSubmissionReply | undefined {
        const row = this.getRow(thread, owner, commandId);
        if (!row || row.state !== 'processing' || row.runner !== this.runner) return;
        const token = newToken();
        const now = this.now();
        const expiresAt = now + this.resumeTtlMs();
        const changed = this.db
            .prepare(
                `UPDATE agent_turn_submissions SET state='deferred',seq=seq+1,code=?,disposition=NULL,
                    tokenHash=?,resumeExpiresAt=?,updatedAt=?
                WHERE thread=? AND owner=? AND commandId=? AND state='processing' AND runner=? AND seq=?`
            )
            .run(code, tokenHash(token), expiresAt, now, thread, owner, commandId, this.runner, row.seq);
        if (!changed.changes) return;
        const updated = this.getRow(thread, owner, commandId)!;
        return { ...this.view(updated), resume: { receiptSeq: updated.seq, token, expiresAt } };
    }

    /**
     * The only request allowed to advance a deferred record. It matches the
     * original content, the current receipt seq and the one-time credential,
     * then re-enters the same decision callback before anything may execute.
     * Re-deferral returns a fresh credential; rejection settles the record;
     * only `{ accept: true }` returns `acquired: true`.
     */
    resume(
        thread: string,
        owner: string,
        input: TurnSubmissionRequest,
        resume: TurnSubmissionResume,
        decide: () => TurnSubmitDecision
    ): TurnSubmissionResumeResult {
        if (!validOwner.test(owner) || !validId.test(input.commandId) || input.threadId !== thread || !isSubmissionResume(resume)) {
            return 'INVALID_OPERATION';
        }
        const row = this.getRow(thread, owner, input.commandId);
        if (!row) return 'NOT_FOUND';
        if (row.fingerprint !== submissionFingerprint(input)) return 'OPERATION_CONFLICT';
        const current = this.resolve(row);
        if (current.state !== 'deferred') return { receipt: this.view(current), acquired: false };
        const now = this.now();
        const consumed = this.db
            .prepare(
                `UPDATE agent_turn_submissions SET state='processing',seq=seq+1,code=NULL,disposition=NULL,
                    tokenHash=NULL,resumeExpiresAt=NULL,runner=?,updatedAt=?
                WHERE thread=? AND owner=? AND commandId=? AND state='deferred' AND seq=? AND tokenHash=? AND resumeExpiresAt>?
                AND NOT EXISTS (SELECT 1 FROM agent_turn_submissions p WHERE p.thread=agent_turn_submissions.thread AND p.state='processing')`
            )
            .run(this.runner, now, thread, owner, input.commandId, resume.receiptSeq, tokenHash(resume.token), now);
        if (!consumed.changes) return { receipt: this.view(this.getRow(thread, owner, input.commandId)!), acquired: false };

        let decision: TurnSubmitDecision;
        try {
            decision = decide();
        } catch {
            return { receipt: this.settleResume(thread, owner, input.commandId, { defer: 'deferred_error' }), acquired: false };
        }
        if ('reject' in decision) {
            if (typeof decision.reject !== 'string' || !validCode.test(decision.reject)) {
                return { receipt: this.settleResume(thread, owner, input.commandId, { defer: 'deferred_error' }), acquired: false };
            }
            const rejected = this.reject(thread, owner, input.commandId, decision.reject);
            return { receipt: rejected ?? this.view(this.getRow(thread, owner, input.commandId)!), acquired: false };
        }
        if ('defer' in decision) {
            if (typeof decision.defer !== 'string' || !validCode.test(decision.defer)) {
                return { receipt: this.settleResume(thread, owner, input.commandId, { defer: 'deferred_error' }), acquired: false };
            }
            const deferred = this.deferProcessing(thread, owner, input.commandId, decision.defer);
            if (!deferred) {
                const rejected = this.reject(thread, owner, input.commandId, 'DECISION_FAILED');
                return { receipt: rejected ?? this.view(this.getRow(thread, owner, input.commandId)!), acquired: false };
            }
            return { receipt: deferred, acquired: false };
        }
        if (decision.accept !== true) {
            const rejected = this.reject(thread, owner, input.commandId, 'INVALID_DECISION');
            return { receipt: rejected ?? this.view(this.getRow(thread, owner, input.commandId)!), acquired: false };
        }
        return { receipt: this.view(this.getRow(thread, owner, input.commandId)!), acquired: true };
    }

    /** Never leave a re-decided record stuck in processing when the decision itself is invalid or throws. */
    private settleResume(thread: string, owner: string, commandId: string, outcome: { defer: string } | { reject: string }): TurnSubmissionReply {
        if ('defer' in outcome) {
            const deferred = this.deferProcessing(thread, owner, commandId, outcome.defer);
            if (deferred) return deferred;
        } else {
            const rejected = this.reject(thread, owner, commandId, outcome.reject);
            if (rejected) return rejected;
        }
        const fallback = this.reject(thread, owner, commandId, 'DECISION_FAILED');
        return fallback ?? this.view(this.getRow(thread, owner, commandId)!);
    }

    /**
     * Explicit contract for a deferred command whose credential never reached
     * the client (e.g. the initial response was lost). It verifies the same
     * owner, thread and content, issues a new token and keeps the original
     * expiry unchanged. Ordinary repeated submissions never rotate a token.
     */
    recoverCredential(thread: string, owner: string, input: TurnSubmissionRequest, expectedSeq: number): TurnSubmissionRecoveryResult {
        if (
            !validOwner.test(owner) ||
            !validId.test(input.commandId) ||
            input.threadId !== thread ||
            hasControl(thread) ||
            !Number.isSafeInteger(expectedSeq) ||
            expectedSeq < 0
        ) {
            return 'INVALID_OPERATION';
        }
        const row = this.getRow(thread, owner, input.commandId);
        if (!row) return 'NOT_FOUND';
        if (row.fingerprint !== submissionFingerprint(input)) return 'OPERATION_CONFLICT';
        const current = this.resolve(row);
        if (current.state !== 'deferred' || current.resumeExpiresAt == null) return 'NOT_DEFERRED';
        if (current.seq !== expectedSeq) return 'OPERATION_CONFLICT';
        const token = newToken();
        const now = this.now();
        // Rotating advances the receipt seq atomically so an older recovery call can never overwrite the newer token.
        const changed = this.db
            .prepare(
                `UPDATE agent_turn_submissions SET tokenHash=?,seq=seq+1,updatedAt=?
                WHERE thread=? AND owner=? AND commandId=? AND state='deferred' AND seq=? AND resumeExpiresAt>?`
            )
            .run(tokenHash(token), now, thread, owner, input.commandId, current.seq, now);
        if (!changed.changes) return 'NOT_DEFERRED';
        const latest = this.getRow(thread, owner, input.commandId)!;
        return { receipt: { ...this.view(latest), resume: { receiptSeq: latest.seq, token, expiresAt: latest.resumeExpiresAt! } } };
    }

    /**
     * Bind the written user row and finish this runner's processing record.
     * MUST run in the same SQLite transaction as the user-row insert: both the
     * committed receipt and the trusted binding record become durable together.
     */
    commit(thread: string, owner: string, commandId: string, result: TurnSubmissionCommit): TurnSubmissionReceipt | undefined {
        if (
            typeof result.messageId !== 'string' ||
            !result.messageId ||
            result.messageId.length > 256 ||
            hasControl(result.messageId) ||
            !dispositions.has(result.disposition) ||
            (result.settingsRevision !== undefined && (!Number.isSafeInteger(result.settingsRevision) || result.settingsRevision < 0))
        ) {
            return;
        }
        const now = this.now();
        const changed = this.db
            .prepare(
                `UPDATE agent_turn_submissions SET state='committed',seq=seq+1,code=NULL,messageId=?,settingsRevision=?,
                    disposition=?,tokenHash=NULL,resumeExpiresAt=NULL,updatedAt=?
                WHERE thread=? AND owner=? AND commandId=? AND state='processing' AND runner=?`
            )
            .run(result.messageId, result.settingsRevision ?? null, result.disposition, now, thread, owner, commandId, this.runner);
        if (!changed.changes) return;
        this.db
            .prepare(
                `INSERT INTO agent_turn_submission_bindings (thread,owner,commandId,messageId,disposition,settingsRevision,boundAt)
                VALUES (?,?,?,?,?,?,?)`
            )
            .run(thread, owner, commandId, result.messageId, result.disposition, result.settingsRevision ?? null, now);
        const row = this.getRow(thread, owner, commandId);
        return row ? this.view(row) : undefined;
    }

    /** A proven not-executed rejection of this runner's processing record. */
    reject(thread: string, owner: string, commandId: string, code: string, settingsRevision?: number): TurnSubmissionReceipt | undefined {
        if (!validCode.test(code)) return;
        if (settingsRevision !== undefined && (!Number.isSafeInteger(settingsRevision) || settingsRevision < 0)) return;
        const changed = this.db
            .prepare(
                `UPDATE agent_turn_submissions SET state='rejected',seq=seq+1,code=?,settingsRevision=COALESCE(?,settingsRevision),
                    disposition=NULL,tokenHash=NULL,resumeExpiresAt=NULL,updatedAt=?
                WHERE thread=? AND owner=? AND commandId=? AND state='processing' AND runner=?`
            )
            .run(code, settingsRevision ?? null, this.now(), thread, owner, commandId, this.runner);
        if (!changed.changes) return;
        const row = this.getRow(thread, owner, commandId);
        return row ? this.view(row) : undefined;
    }

    /** A cancel and a resume compete for the same live lease. Retain only its hash for idempotent cancel replies. */
    cancel(
        thread: string,
        owner: string,
        commandId: string,
        resume: TurnSubmissionResume
    ): TurnSubmissionReceipt | 'NOT_FOUND' | 'OPERATION_CONFLICT' | 'INVALID_OPERATION' {
        if (!validOwner.test(owner) || !validId.test(commandId) || !isSubmissionResume(resume)) return 'INVALID_OPERATION';
        const hash = tokenHash(resume.token);
        const now = this.now();
        this.db
            .prepare(
                `UPDATE agent_turn_submissions SET state='rejected',seq=seq+1,code='CANCELLED',disposition=NULL,
                    resumeExpiresAt=NULL,updatedAt=?
                WHERE thread=? AND owner=? AND commandId=? AND state='deferred' AND seq=? AND tokenHash=? AND resumeExpiresAt>?`
            )
            .run(now, thread, owner, commandId, resume.receiptSeq, hash, now);
        const row = this.getRow(thread, owner, commandId);
        if (!row) return 'NOT_FOUND';
        if (row.state === 'rejected' && row.code === 'CANCELLED' && row.seq === resume.receiptSeq + 1 && row.tokenHash === hash) return this.view(row);
        return 'OPERATION_CONFLICT';
    }
}
