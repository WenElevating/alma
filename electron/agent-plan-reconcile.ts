import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { persistedPlanMode, planMode } from '../mobile-gateway/src/zcode-acp/plan-mode.ts';
import { agentMode, permissionIds, permissionMetadata, permissionState, validPlanTransition, type AgentBinding } from './agent-context';
import { findModelConfigOption, optionValues, type AcpLanguageModelLike } from './acp-session-model';
import type { DatabaseService } from './database-sqlite';
import type { ChatThread, Provider } from './database-schema';

/** No launch arguments, filesystem paths or credentials belong in the public settings response. */
export function agentSettingsView(thread: ChatThread, live?: AcpLanguageModelLike, enabled?: readonly string[]) {
    const meta = (thread.metadata ?? {}) as Record<string, unknown>;
    const binding = meta.agentBinding as AgentBinding | undefined;
    const liveBound =
        !!binding && live?.sessionId === binding.sessionId && live.sessionResponse?.sessionId === binding.sessionId;
    const selector = liveBound ? findModelConfigOption(live!.sessionResponse) : undefined;
    const offered = new Set(selector ? optionValues(selector) : []);
    const storedOptions = Array.isArray(meta.agentOptions) ? meta.agentOptions : [];
    // 旧线程或桌面端创建的空白会话可能尚未落盘权限目录；从绑定中的实时
    // ACP 会话补齐选项，让手机能展示并可进入计划模式。未知时仍返回 []。
    const options = storedOptions.length ? storedOptions : liveBound ? permissionState(live!).options : [];
    const view = {
        id: thread.id,
        model: thread.model,
        agentContextMode: agentMode(meta),
        reasoningEffort: meta.agentEffort ?? null,
        permissionPreset: meta.agentPermission ?? null,
        agentPermissionRevision: meta.agentPermissionRevision ?? 0,
        agentPermissionBeforePlan: meta.agentPermissionBeforePlan ?? null,
        agentBinding: binding ? { providerId: binding.providerId, sessionId: binding.sessionId } : null,
        options,
        efforts: meta.agentEfforts ?? [],
    };
    // An opaque equality token over persisted public state, also valid after a restart
    // or writes by older clients. Live fallback options are display-only and must not
    // change the revision compared by conditional writes (matchesAgentSettings has no live).
    // Never use agentSettingsVersion (contains credentials).
    const revisionView = options === storedOptions ? view : { ...view, options: storedOptions };
    const settingsRevision = createHash('sha256')
        .update(JSON.stringify([thread.workspaceId, revisionView]))
        .digest()
        .readUIntBE(0, 6);
    return {
        ...view,
        settingsRevision,
        ...(enabled && offered.size ? { selectableModels: enabled.filter(id => id === 'default' || offered.has(id)) } : {}),
    };
}

/** Missing conditions preserve old clients. Explicit null means “I observed an unbound thread”. */
export function matchesAgentSettings(thread: ChatThread, input: Record<string, unknown>) {
    const { agentPermissionRevision, agentBinding, settingsRevision } = agentSettingsView(thread);
    if (Object.hasOwn(input, 'expectedSettingsRevision') && input.expectedSettingsRevision !== settingsRevision) return false;
    if (Object.hasOwn(input, 'expectedPermissionRevision') && input.expectedPermissionRevision !== agentPermissionRevision) return false;
    if (!Object.hasOwn(input, 'expectedAgentBinding')) return true;
    const expected = input.expectedAgentBinding as Partial<AgentBinding> | null;
    return agentBinding === null ? expected === null : expected?.providerId === agentBinding.providerId && expected?.sessionId === agentBinding.sessionId;
}

/** Capture just the authority-affecting fields. A concurrent title edit is harmless. Never log this key. */
export function agentSettingsVersion(thread: ChatThread, provider: Provider) {
    const meta = (thread.metadata ?? {}) as Record<string, unknown>;
    return JSON.stringify([
        thread.model,
        meta.agentBinding,
        meta.agentContextMode,
        meta.agentPermission,
        meta.agentPermissionBeforePlan,
        meta.agentPermissionRevision,
        meta.agentOptions,
        meta.agentEfforts,
        meta.agentEffort,
        provider.id,
        provider.type,
        provider.enabled,
        provider.acpCommand,
        provider.acpArgs,
        provider.acpEnv,
        provider.acpApiProviderId,
        provider.models,
    ]);
}

interface LiveOwner {
    activePrompts: number;
    provider: { languageModel(): unknown };
    config: { cwd: string; agentContextMode?: string; agent?: { command: string; args: string[] } };
}

interface Dependencies {
    db: Pick<DatabaseService, 'getThreadById' | 'writeTransaction' | 'updateThread' | 'getProviderByIdFromDatabaseOnly'> & {
        getWorkspaceById(id: string): { path: string } | undefined;
    };
    sessions: {
        getSession(id: string, providerId: string): LiveOwner | undefined;
        sessionKeyOf(id: string, providerId: string): string;
        liveNodeExtMethod(key: string, method: string, params: Record<string, unknown>): Promise<unknown>;
        zcodeSessionDatabase(cwd: string, providerEnv: unknown): string | undefined;
    };
    busy(id: string): boolean;
    publish(thread: ChatThread): void;
}

type Result = 'updated' | 'unchanged' | 'unknown' | 'conflict' | 'busy';

/** A live instance owns its state even if its RPC fails. A stale SQLite row must never win that race. */
async function readLive(sessions: Dependencies['sessions'], id: string, binding: AgentBinding) {
    const key = sessions.sessionKeyOf(id, binding.providerId);
    const { sessionId, cwd } = binding;
    let timer: NodeJS.Timeout | undefined;
    try {
        const result = (await Promise.race([
            sessions.liveNodeExtMethod(key, '_alma/zcode/planState', { sessionId, cwd }),
            new Promise<undefined>(resolve => {
                timer = setTimeout(() => resolve(undefined), 1200);
            }),
        ])) as Record<string, unknown> | undefined;
        if (result?.known === true && result.sessionId === sessionId) return planMode(result);
    } catch {
        // A reaped or older bridge may not implement this method. Leave the explicit permission menu available.
    } finally {
        clearTimeout(timer);
    }
}

/** Repair only the plan overlay of a managed ZCode conversation, never the underlying access policy. */
export class AgentPermissionReconciler {
    private readonly inFlight = new Map<string, Promise<Result>>();

    constructor(private readonly deps: Dependencies) {}

    reconcile(id: string): Promise<Result> {
        const pending = this.inFlight.get(id);
        if (pending) return pending;
        const request = this.run(id).finally(() => this.inFlight.delete(id));
        this.inFlight.set(id, request);
        return request;
    }

    private async run(id: string): Promise<Result> {
        const { db, sessions, busy, publish } = this.deps;
        const thread = db.getThreadById(id);
        if (!thread) return 'conflict';
        const meta = (thread.metadata ?? {}) as Record<string, unknown>;
        if (meta.agentPermission !== 'plan') return 'unchanged';
        const binding = meta.agentBinding as AgentBinding | undefined;
        const mode = agentMode(meta);
        if (
            !mode ||
            binding?.command !== 'zcode-acp' ||
            !binding.providerId ||
            !binding.sessionId ||
            typeof binding.cwd !== 'string' ||
            !isAbsolute(binding.cwd) ||
            !thread.workspaceId
        )
            return 'unknown';
        const { providerId, cwd, sessionId } = binding;
        const provider = db.getProviderByIdFromDatabaseOnly(providerId);
        if (
            !provider?.enabled ||
            provider.type !== 'acp' ||
            provider.acpCommand !== binding.command ||
            !thread.model?.startsWith(providerId + ':') ||
            db.getWorkspaceById(thread.workspaceId)?.path !== cwd
        )
            return 'unknown';
        if (thread.isGenerating || busy(id)) return 'busy';
        const version = agentSettingsVersion(thread, provider);
        const owner = sessions.getSession(id, providerId);
        const raw = owner?.provider.languageModel() as AcpLanguageModelLike | undefined;
        const modes = raw?.sessionResponse?.modes;
        if (
            owner &&
            (!raw ||
                raw.sessionId !== sessionId ||
                !modes ||
                owner.activePrompts ||
                owner.config.agentContextMode !== mode ||
                owner.config.cwd !== cwd ||
                owner.config.agent?.command !== binding.command ||
                JSON.stringify(owner.config.agent.args) !== JSON.stringify(provider.acpArgs ?? []) ||
                raw.sessionResponse?.configOptions?.some(option => option.id === 'permission_preset'))
        )
            return 'unknown';
        const file = owner ? undefined : sessions.zcodeSessionDatabase(cwd, provider.acpEnv);
        const evidence = owner ? await readLive(sessions, id, binding) : await persistedPlanMode(file, sessionId, cwd);
        if (!evidence) return 'unknown';
        const options = raw ? permissionState(raw).options : permissionIds(Array.isArray(meta.agentOptions) ? meta.agentOptions : []);
        const state = { current: evidence.currentModeId, options };
        if (!validPlanTransition(state, evidence._meta, meta.agentPermission, meta.agentPermissionBeforePlan)) return 'unknown';
        const next = permissionMetadata(meta, state, evidence._meta.zcodeBaseMode);
        // All awaits are above this point. Recheck in a single IMMEDIATE transaction before writing;
        // a new live owner, send, compaction, explicit settings change or newer notification wins.
        const result = db.writeTransaction(() => {
            const current = db.getThreadById(id);
            const config = db.getProviderByIdFromDatabaseOnly(providerId);
            if (
                !current ||
                !config ||
                current.isGenerating ||
                busy(id) ||
                current.workspaceId !== thread.workspaceId ||
                db.getWorkspaceById(thread.workspaceId!)?.path !== cwd ||
                agentSettingsVersion(current, config) !== version ||
                sessions.getSession(id, providerId) !== owner ||
                owner?.activePrompts ||
                (raw && (owner?.provider.languageModel() !== raw || raw.sessionId !== sessionId || raw.sessionResponse?.modes !== modes)) ||
                (!owner && sessions.zcodeSessionDatabase(cwd, config.acpEnv) !== file)
            )
                return;
            if (next.agentPermissionRevision === (meta.agentPermissionRevision ?? 0)) return 'unchanged' as const;
            return db.updateThread(id, { metadata: next }, { skipUpdatedAt: true });
        });
        if (!result) return 'conflict';
        if (raw && modes) raw.sessionResponse = { ...raw.sessionResponse, modes: { ...modes, ...evidence } };
        if (result === 'unchanged') return result;
        publish(result);
        return 'updated';
    }
}
