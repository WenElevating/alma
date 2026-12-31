import { isDeepStrictEqual } from 'node:util';
import { assertRecreatedDraft, permissionMetadata, permissionState, recreatedDraftId, setPermission } from './agent-context';
import type { ACPSessionConfig } from './acp-session-manager';
import {
    ACP_ALMA_EFFORT_ORDER,
    findThoughtLevelConfigOption,
    getAcpCurrentModel,
    getAcpEffortValues,
    isAcpInvalidParams,
    resolveAcpEffortValue,
    syncAcpSessionEffort,
    syncAcpSessionModel,
    type AcpLanguageModelLike,
} from './acp-session-model';

/** Monotonic timings only. Never include launch arguments, agent responses or workspace paths. */
export class AgentStages {
    private previous = performance.now();
    readonly ms: Record<string, number> = {};

    /** Record each sequential stage separately, including a failed operation's elapsed time. */
    mark(stage: 'cleanup' | 'config' | 'provider' | 'initialize' | 'model' | 'effort' | 'permission' | 'persist' | 'verify' | 'failure') {
        const now = performance.now();
        this.ms[stage] = Math.round(now - this.previous);
        this.previous = now;
    }
}

interface Preparation {
    model: string;
    effort: unknown;
    permission: unknown;
    command: string;
    raw: AcpLanguageModelLike & { agentProcess?: { exitCode: number | null; signalCode: string | null; killed: boolean } | null };
    config: ACPSessionConfig;
    current: { config: ACPSessionConfig; activePrompts: number; handlerSetUp: boolean };
    confirm: boolean;
    start(): Promise<void>;
    verify(): void;
    /** Require zero message rows now and on every subsequent ownership check. */
    requireBlank(): void;
    stages: AgentStages;
    meta: Record<string, unknown>;
    changingAgent: boolean;
    resetting: boolean;
}

/** An existing process is reusable only for its own verified launch and workspace.
 * savedAgentSession is populated after the initial write, so compare it to the live ID separately. */
function canConfirm(p: Preparation) {
    const child = p.raw.agentProcess;
    // Switching models can change Alma's compaction threshold without restarting ACP.
    // Keep launch-time overrides in apiProviderEnv and verify the live model separately.
    const { savedAgentSession, compactWindow: _requestedWindow, ...requested } = p.config;
    const { savedAgentSession: original, compactWindow: _runningWindow, ...running } = p.current.config;
    return (
        !p.resetting &&
        savedAgentSession &&
        (!original || original === savedAgentSession) &&
        p.raw.sessionId === savedAgentSession &&
        p.raw.sessionResponse?.sessionId === savedAgentSession &&
        p.raw.connection &&
        p.current.handlerSetUp &&
        child?.exitCode === null &&
        child.signalCode === null &&
        !child.killed &&
        isDeepStrictEqual(requested, running)
    );
}

// Claude Code and Codex can report their default even when it isn't a selectable level.
const knownEfforts = new Set<string>(['off', 'minimal', 'default', 'none', ...ACP_ALMA_EFFORT_ORDER]);

/** Other provider-specific choices must come from the current model. Writes still check the live option. */
export function validAgentEffort(value: unknown, advertised: unknown) {
    if (value == null) return true;
    if (typeof value !== 'string' || !value) return false;
    return knownEfforts.has(value) || (Array.isArray(advertised) && advertised.includes(value));
}

/** DSH reports the unselected level as an empty string. Keep named levels such as "none" and "default" distinct. */
function readAgentEffort(raw: AcpLanguageModelLike): string | null {
    const value = findThoughtLevelConfigOption(raw.sessionResponse)?.currentValue;
    if (value == null || value === '') return null;
    if (typeof value !== 'string') throw new Error('Invalid Agent effort');
    return value;
}

/** Check the live state after initialization. No setter may repair a resumed session. */
function confirmAgent(p: Preparation) {
    const { raw, meta, stages, model, effort, permission } = p;
    if (!canConfirm(p)) throw new Error('Agent binding changed');
    const state = permissionState(raw);
    const currentEffort = readAgentEffort(raw);
    if (
        (model !== 'default' && getAcpCurrentModel(raw) !== model) ||
        (effort ?? null) !== currentEffort ||
        (permission ?? null) !== state.current ||
        !isDeepStrictEqual(meta.agentOptions, state.options) ||
        !isDeepStrictEqual(meta.agentEfforts, getAcpEffortValues(raw.sessionResponse).filter(Boolean))
    )
        throw new Error('Live Agent settings changed');
    stages.mark('verify');
    return { reused: true } as const;
}

/** Revalidate ownership after async calls and fence the final SQLite transaction. */
export async function prepareAgent(p: Preparation) {
    const { raw, meta, stages, model, effort, permission } = p;
    if (p.current.activePrompts !== 0) throw new Error('Agent busy');
    const fresh = !p.current.handlerSetUp;
    if (!p.confirm || fresh) {
        // A cold provider may resume the saved session, but a confirmation must
        // never rewrite the resumed permissions or manufacture a replacement.
        await p.start();
        stages.mark('initialize');
    }
    p.verify();
    // ZCode stores a session only after its first turn. On restart, session/load
    // may have created a new blank under the same ID. Never infer this from a
    // permission mismatch, a missing DB row or a cold process alone.
    const recreated = fresh && p.command === 'zcode-acp' ? recreatedDraftId(raw.sessionResponse) : undefined;
    let initialMode: string | null = null;
    if (recreated !== undefined) {
        p.requireBlank();
        if (!canConfirm(p) || (p.confirm && permission !== meta.agentPermission)) throw new Error('Unverified ZCode draft');
        // The same proof a turn's own preparation makes of such a draft (acp-turn-prepare.ts).
        initialMode = assertRecreatedDraft(raw, meta).initialMode;
    } else if (p.confirm) return confirmAgent(p);

    try {
        await syncAcpSessionModel(raw, model, { acceptSessionReadback: fresh && process.env.ALMA_DISABLE_AGENT_CONFIRM !== '1' });
    } catch (error) {
        if (isAcpInvalidParams(error)) {
            throw Object.assign(new Error('Model unavailable'), { code: 'MODEL_UNAVAILABLE' });
        }
        throw error;
    }
    stages.mark('model');
    if (!raw.sessionId || (model !== 'default' && getAcpCurrentModel(raw) !== model)) throw new Error('Model mismatch');
    if (typeof effort === 'string') {
        p.verify();
        const applied = await syncAcpSessionEffort(raw, effort);
        if (
            applied === 'unsupported' ||
            findThoughtLevelConfigOption(raw.sessionResponse)?.currentValue !== resolveAcpEffortValue(effort, getAcpEffortValues(raw.sessionResponse))
        )
            throw new Error('Effort mismatch');
    }
    stages.mark('effort');
    const target = permission ?? ((p.resetting || recreated !== undefined) && !p.changingAgent ? meta.agentPermission : undefined);
    p.verify();
    const before = permissionState(raw);
    const previous = before.current;
    if (recreated !== undefined && (previous !== initialMode || !isDeepStrictEqual(meta.agentOptions, before.options))) throw new Error('ZCode draft changed');
    const state = typeof target === 'string' && (recreated === undefined || target !== previous) ? await setPermission(raw, target, p.command) : before;
    if (permission === undefined && !p.changingAgent && meta.agentPermission && meta.agentPermission !== state.current) throw new Error('Permission changed');
    stages.mark('permission');
    if (p.confirm) {
        p.verify();
        return confirmAgent(p);
    }
    return {
        reused: false,
        sessionId: raw.sessionId,
        confirmed: readAgentEffort(raw),
        efforts: getAcpEffortValues(raw.sessionResponse).filter(Boolean),
        permissions: permissionMetadata(meta, state, previous === 'plan' && !p.changingAgent ? undefined : previous),
    } as const;
}
