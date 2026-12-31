import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { AcpLanguageModelLike, AcpSessionResponseLike } from './acp-session-model';
import type { DatabaseService } from './database-sqlite';

export type AgentMode = 'native' | 'alma';

/** A DSH preview is ephemeral. Never let a notification select a different chat or forward tool data. */
export function agentPreview(input: unknown, sessionId: string | null | undefined) {
    if (!sessionId || !input || typeof input !== 'object') return;
    const { sessionId: owner, attemptId, kind, index, text } = input as Record<string, unknown>;
    if (owner !== sessionId || typeof attemptId !== 'string' || !attemptId || attemptId.length > 128) return;
    if (kind === 'reset') return { attemptId, kind } as const;
    if (kind !== 'text-delta' && kind !== 'reasoning-delta') return;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return;
    if (typeof text !== 'string' || !text || Buffer.byteLength(text) > 4096) return;
    return { attemptId, kind, index, text } as const;
}
export interface AgentBinding {
    providerId: string;
    sessionId: string;
    cwd: string;
    command: string;
}

/** Absence means an existing thread using Alma's original execution pipeline. */
export function agentMode(metadata: unknown): AgentMode | undefined {
    const mode = (metadata as { agentContextMode?: unknown } | undefined)?.agentContextMode;
    return mode === 'native' || mode === 'alma' ? mode : undefined;
}

/** Build from the submitted input, before Alma enriches history, never by stripping text prefixes. */
export function nativeTurn(input: {
    role: string;
    parts: readonly { type: string; text?: string; mediaType?: string; url?: string; data?: string; filename?: string }[];
} | null) {
    if (input?.role !== 'user' || !input.parts.length) throw new Error('Original user input required');
    const content = input.parts.map(part => {
        if (part.type === 'text' && typeof part.text === 'string') return { type: 'text' as const, text: part.text };
        // ACP providers take images as base64 data URLs (acp-ai-provider maps
        // this file part to an ACP image block). The server resolves local
        // gallery-cache URLs before this runs.
        if (part.type === 'file' && typeof part.mediaType === 'string' && part.mediaType.startsWith('image/') && typeof part.data === 'string' && part.data) {
            return {
                type: 'file' as const,
                mediaType: part.mediaType,
                data: part.data,
                ...(typeof part.filename === 'string' && part.filename ? { filename: part.filename } : {}),
            };
        }
        throw new Error('Unsupported native input');
    });
    return [{ role: 'user' as const, content }];
}

interface SessionModel {
    connection?: {
        unstable_resumeSession?: (params: object) => Promise<AcpSessionResponseLike>;
        loadSession?: (params: object) => Promise<AcpSessionResponseLike>;
    };
    config: { session: { cwd: string; mcpServers: unknown[] } };
    sessionId?: string | null;
    sessionResponse?: AcpSessionResponseLike;
    isFreshSession?: boolean;
    startSession: (tools?: unknown[]) => Promise<void>;
}

/** The SDK defaults to session/new after reaping. Never turn an unavailable resume into a second conversation. */
export function installAgentSession(raw: unknown, saved: string | undefined, native: boolean) {
    const model = raw as SessionModel;
    const start = model.startSession.bind(model);
    let expected = saved;
    model.startSession = async tools => {
        if (model.sessionId) return;
        if (!expected) {
            await start(native ? undefined : tools);
            if (!model.sessionId) throw new Error('Agent session unavailable');
            expected = model.sessionId;
            return;
        }
        const connection = model.connection;
        const params = { ...model.config.session, sessionId: expected };
        let result: AcpSessionResponseLike | undefined;
        try {
            result = await connection?.unstable_resumeSession?.(params);
        } catch (error) {
            if ((error as { code?: number }).code !== -32601) throw error;
        }
        if (!result) result = await connection?.loadSession?.(params);
        if (!result || (result.sessionId && result.sessionId !== expected)) throw new Error('Agent cannot resume this conversation');
        model.sessionId = expected;
        model.sessionResponse = { ...result, sessionId: expected };
        model.isFreshSession = false;
    };
}

/** Keep only selectable identifiers. The DSH catalog owns membership and ordering. */
export function permissionIds(values: unknown[]): string[] {
    return [...new Set(values.filter((value): value is string => typeof value === 'string' && value !== 'custom' && /^[\w.-]{1,96}$/u.test(value)))];
}

/** Only expose explicitly supported sandbox presets, never infer them from global approval. */
export function permissionState(model: AcpLanguageModelLike) {
    const select = model.sessionResponse?.configOptions?.find(item => item.id === 'permission_preset');
    if (select !== undefined) {
        const options = permissionIds(select.options?.map(option => option.value) ?? []);
        return { options, current: typeof select.currentValue === 'string' ? select.currentValue : null };
    }
    // ACP agents that expose permission modes (ZCode: build/guarded/plan/yolo) instead of a
    // permission_preset select use session modes as their permission presets.
    const modes = model.sessionResponse?.modes;
    const list = Array.isArray(modes?.availableModes) ? modes.availableModes : [];
    const options = permissionIds(list.map(mode => mode?.id));
    return { options, current: typeof modes?.currentModeId === 'string' ? modes.currentModeId : null };
}

type PermissionState = ReturnType<typeof permissionState>;
/** A notification has an explicit mode ID. Only discovery may report a null current mode. */
interface ObservedPermission extends PermissionState {
    current: string;
    proof: Record<string, unknown>;
}

/** A plan transition can toggle only the overlay. Switching the underlying
 * permission requires the separate user-initiated settings RPC. Old threads
 * may lack a predecessor, which is never sufficient to infer full access. */
export function validPlanTransition(state: PermissionState, proof: Record<string, unknown> | undefined | null, saved: unknown, beforePlan: unknown) {
    const base = proof?.zcodeBaseMode;
    if (!state.current || !state.options.includes(state.current) || typeof base !== 'string' || base === 'plan' || !state.options.includes(base)) return false;
    if (proof?.zcodePlanEnabled !== (state.current === 'plan') || (state.current !== 'plan' && state.current !== base)) return false;
    const expected = saved === 'plan' ? beforePlan : saved;
    return typeof expected === 'string' ? base === expected : base === 'guarded' || base === 'build';
}

/** Keep the confirmed preset and its predecessor in one metadata write. A revision
 * belongs to one thread, and protects clients from a late pre-approval snapshot. */
export function permissionMetadata(meta: Record<string, unknown> | undefined, state: PermissionState, previous?: unknown) {
    const prior = previous !== undefined ? previous : meta?.agentPermission === 'plan' ? meta.agentPermissionBeforePlan : meta?.agentPermission;
    const revision = meta?.agentPermissionRevision;
    const last = typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
    const before = state.current === 'plan' && typeof prior === 'string' && prior !== 'plan' && state.options.includes(prior) ? prior : null;
    const changed = state.current !== meta?.agentPermission || before !== (meta?.agentPermissionBeforePlan ?? null);
    return {
        agentPermission: state.current,
        agentOptions: state.options,
        agentPermissionBeforePlan: before,
        agentPermissionRevision: last + Number(changed),
    };
}

/** Recheck the persisted binding at the write boundary. Return only the committed
 * row so thread_updated and subsequent agent-settings reads agree. */
export function persistAgentPermission(
    db: Pick<DatabaseService, 'getThreadById' | 'updateThread'>,
    threadId: string,
    providerId: string,
    sessionId: string,
    state: ObservedPermission
) {
    const meta = db.getThreadById(threadId)?.metadata as Record<string, unknown> | undefined;
    const binding = meta?.agentBinding as AgentBinding | undefined;
    if (!agentMode(meta) || binding?.providerId !== providerId || binding.sessionId !== sessionId || binding.command !== 'zcode-acp') return;
    if (!validPlanTransition(state, state.proof, meta?.agentPermission, meta?.agentPermissionBeforePlan)) return;
    const next = permissionMetadata(meta, state, state.proof.zcodeBaseMode);
    if (next.agentPermissionRevision === (meta?.agentPermissionRevision ?? 0)) return;
    return db.updateThread(threadId, { metadata: next as never });
}

/** The SDK delivers mode changes as notifications without updating sessionResponse.
 * Patch only the current session's mode catalog. A DSH permission select has separate semantics. */
export function confirmedModeUpdate(
    model: AcpLanguageModelLike,
    owner: unknown,
    update: Record<string, unknown>,
    commit?: (state: ObservedPermission) => boolean
) {
    const modes = model.sessionResponse?.modes;
    if (!owner || owner !== model.sessionId || !modes || update.sessionUpdate !== 'current_mode_update') return;
    if (model.sessionResponse?.configOptions?.some(option => option.id === 'permission_preset')) return;
    const current = update.currentModeId;
    const { options } = permissionState(model);
    if (typeof current !== 'string') return;
    const proof = update._meta as Record<string, unknown> | undefined;
    if (!proof || !validPlanTransition({ current, options }, proof, modes.currentModeId, modes._meta?.zcodeBaseMode)) return;
    const state = { current, options, proof };
    if (commit && !commit(state)) return;
    model.sessionResponse = { ...model.sessionResponse, modes: { ...modes, currentModeId: current, _meta: proof } };
    return state;
}

/** Confirm the effective state of this exact live session, including changes to the option catalog. */
export async function setPermission(model: AcpLanguageModelLike, value: string, command?: string | null) {
    const select = model.sessionResponse?.configOptions?.find(item => item.id === 'permission_preset');
    if (select !== undefined) {
        const { sessionId, connection } = model;
        if (!sessionId || !connection?.setSessionConfigOption || !permissionState(model).options.includes(value)) {
            throw new Error('Permission unavailable');
        }
        const response = (await connection.setSessionConfigOption({ sessionId, configId: 'permission_preset', value })) as AcpSessionResponseLike;
        if (model.sessionId !== sessionId || !Array.isArray(response?.configOptions)) throw new Error('Permission not confirmed');
        model.sessionResponse = { ...model.sessionResponse, configOptions: response.configOptions };
        const state = permissionState(model);
        if (state.current !== value || !state.options.includes(value)) throw new Error('Permission mismatch');
        return state;
    }
    const { sessionId, connection } = model;
    const modes = model.sessionResponse?.modes;
    const list = Array.isArray(modes?.availableModes) ? modes.availableModes : [];
    if (
        !sessionId ||
        typeof connection?.setSessionMode !== 'function' ||
        !list.some(mode => mode?.id === value) ||
        !permissionState(model).options.includes(value)
    ) {
        throw new Error('Permission unavailable');
    }
    await connection.setSessionMode({ sessionId, modeId: value });
    if (model.sessionId !== sessionId) throw new Error('Permission not confirmed');
    // A notification may arrive before the setter resolves. Do not retain stale
    // plan evidence from the previous mode if the adapter only acknowledges the RPC.
    const live = model.sessionResponse?.modes;
    // Retain the known base across an explicit plan setter even if a concurrent
    // configuration transaction suppressed its notification. No exit bit is inferred.
    const base = value === 'plan' && modes?.currentModeId !== 'plan' ? modes?.currentModeId : undefined;
    const proof = typeof base === 'string' ? { zcodeBaseMode: base } : undefined;
    model.sessionResponse = {
        ...model.sessionResponse,
        modes: { ...modes, currentModeId: value, ...(command === 'zcode-acp' ? { _meta: live?.currentModeId === value ? live._meta : proof } : {}) },
    };
    const state = permissionState(model);
    if (state.current !== value || !state.options.includes(value)) throw new Error('Permission mismatch');
    return state;
}

/**
 * Re-apply the permission a conversation already confirmed to a live session that reports a
 * different one. A recreated or resumed agent session falls back to its default (ZCode returns
 * to `build` after compaction), which must not fail every later turn. A session that already
 * agrees is left alone; a value the agent no longer offers is reported as-is, never substituted.
 */
export async function restoreAgentPermission(model: AcpLanguageModelLike, saved: unknown, command?: string | null, beforePlan?: unknown) {
    const state = permissionState(model);
    if (typeof saved !== 'string' || state.current === saved) return state;
    // Plan is an overlay owned by the running ZCode session. Replaying a stored
    // value in either direction can undo approval or bypass an active review.
    if (command === 'zcode-acp' && (saved === 'plan' || state.current === 'plan')) {
        // An unpersisted blank session may have been recreated at its default.
        // A missing ZCode record alone does not prove Alma has no older history.
        if (!validPlanTransition(state, model.sessionResponse?.modes?._meta, saved, beforePlan))
            throw new Error('ZCode plan state could not be verified. Select the intended permission again in Agent settings before sending.');
        return state;
    }
    if (!state.options.includes(saved)) return state;
    try {
        return await setPermission(model, saved, command);
    } catch (error) {
        console.warn(`[ACP] Could not restore session permission "${saved}":`, error);
        return permissionState(model);
    }
}

/** A send owns one immutable input. Retries after dispatch must reconcile instead of double-running tools. */
const currentInput = new AsyncLocalStorage<{ thread: string; prompt: ReturnType<typeof nativeTurn>; sent: boolean }>();

export function runNativeTurn<T>(thread: string, input: Parameters<typeof nativeTurn>[0], run: () => T): T {
    return currentInput.run({ thread, prompt: nativeTurn(input), sent: false }, run);
}

/**
 * A mid-turn steering message becomes the next native input of the same turn.
 *
 * One input is still sent once: resetting `sent` only happens for a new user
 * steering message, so automatic retries without new input remain refused.
 */
export function steerNativeTurn(thread: string, input: Parameters<typeof nativeTurn>[0]): boolean {
    const current = currentInput.getStore();
    if (!current || current.thread !== thread) return false;
    current.prompt = nativeTurn(input);
    current.sent = false;
    return true;
}

/** Final SDK boundary. Never substitute a summary, reminder or previous history on a fresh session. */
export function protectNativeInput(raw: unknown, thread: string) {
    const model = raw as { doStream: (args: Record<string, unknown>) => Promise<unknown>; doGenerate: () => Promise<unknown> };
    const stream = model.doStream.bind(model);
    model.doStream = async args => {
        const input = currentInput.getStore();
        if (!input || input.thread !== thread || input.sent) throw new Error('Native agent input unavailable');
        input.sent = true;
        return stream({ ...args, prompt: input.prompt, tools: undefined, toolChoice: undefined });
    };
    model.doGenerate = async () => {
        throw new Error('Native agent requires an explicit chat turn');
    };
}

/**
 * Whether this turn's native input has left. A preparation that failed before
 * it did never reached the agent, so the turn may start over; one that failed
 * after it may not (the input goes out once).
 */
export function nativeInputDispatched(thread: string): boolean {
    const input = currentInput.getStore();
    return !!input && input.thread === thread && input.sent;
}

/**
 * The user message a native retry answers, read from the thread's rows: a
 * regenerate from the end answers the last one; a retry of an assistant row,
 * the user message before it (that row itself when it names a user's). None
 * when the thread has nothing to answer.
 */
export function nativeRetryTarget<T extends { id?: unknown; message?: unknown }>(rows: readonly T[], retryOfMessageId?: string | null): T | null {
    const isUser = (row: T) => (row.message as { role?: unknown } | undefined)?.role === 'user';
    const end = retryOfMessageId ? rows.findIndex(row => row.id === retryOfMessageId) : rows.length - 1;
    for (let i = end; i >= 0; i--) if (isUser(rows[i])) return rows[i];
    return null;
}

/** The id a bridge reports when it recreated a missing session blank under the same id (ZCode keeps a session only once its first turn ran). */
export function recreatedDraftId(sessionResponse: unknown): string | undefined {
    const id = (sessionResponse as { _meta?: { almaRecreatedSessionId?: unknown } } | undefined)?._meta?.almaRecreatedSessionId;
    return typeof id === 'string' && id ? id : undefined;
}

/**
 * A recreated session may stand in for the saved one only as a provable draft:
 * the same id as the live session, a real mode that is not plan, and the
 * mode list the thread already knew. Anything else is a session Alma cannot
 * vouch for; the caller separately proves the thread holds no agent history.
 */
export function assertRecreatedDraft(raw: AcpLanguageModelLike, meta: Record<string, unknown> | undefined): { initialMode: string; options: string[] } {
    const state = permissionState(raw);
    if (
        recreatedDraftId(raw.sessionResponse) !== raw.sessionId ||
        !state.current ||
        state.current === 'plan' ||
        !state.options.includes(state.current) ||
        !isDeepStrictEqual(meta?.agentOptions, state.options)
    )
        throw new Error('Unverified ZCode draft');
    return { initialMode: state.current, options: state.options };
}
