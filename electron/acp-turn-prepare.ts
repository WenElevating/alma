/**
 * The ACP branch of getAIModel: a thread's agent, prepared for one turn.
 *
 * Spawn, initialize, load or create the session, then confirm the model, the
 * effort and the permission against what the thread saved — as one lifecycle
 * (shared/lib/agentLifecycle.ts): each stage is reported, the start is bounded
 * in time, a session the bridge recreated blank is repaired the way a first
 * send's is (agent-preparation.ts), and whatever fails leaves as the contract's
 * error, so the turn's retry loop can start over and the client can say what
 * happened in its own words.
 */
import type { AgentPrepareProgress } from '../shared/lib/agentLifecycle';
import {
    assertRecreatedDraft,
    permissionMetadata,
    permissionState,
    recreatedDraftId,
    restoreAgentPermission,
    setPermission,
    type AgentBinding,
} from './agent-context';
import { AgentLifecycleError, AgentPrepareReporter, agentInitBudgetMs, toAgentLifecycleError, withAgentInitBudget } from './agent-lifecycle';
import { canReuseAgentSettings } from './agent-preparation';
import { isAgyCommand, isDshCommand, resolveAcpLaunch } from './acp-launch';
import {
    acpSupportsFast,
    findModelConfigOption,
    findThoughtLevelConfigOption,
    getAcpCurrentModel,
    getAcpEffortValues,
    syncAcpSessionEffort,
    syncAcpSessionFast,
    syncAcpSessionModel,
    usesModelConfigOption,
    type AcpLanguageModelLike,
} from './acp-session-model';
import { AcpAgentStartError, acpSessionManager, type ACPSessionConfig } from './acp-session-manager';
import { databaseService, type Provider } from './database-sqlite';

export interface AcpTurnPrepareInput {
    provider: Provider;
    modelId: string;
    threadId: string;
    workspacePath?: string;
    /** Alma's reasoning level to push to an agent that advertises a thinking-depth option (undefined: leave the agent's own). */
    reasoningEffort?: string;
    /** The chat's Fast choice for an agent that advertises a Fast switch (undefined: leave the agent's own). */
    fastMode?: boolean;
}

/** What the preparation needs from the server that owns the thread. */
export interface AcpTurnPrepareDeps {
    buildAcpSessionConfig(provider: Provider, modelId: string, workspacePath: string | undefined, threadId: string): Promise<ACPSessionConfig>;
    recordAcpEffortLevels(providerId: string, modelId: string, values: string[], fast?: boolean): void;
    /** The typing row's words while the agent comes up. */
    onProgress(progress: AgentPrepareProgress): void;
    /** The thread row after its permission changed and was written. */
    onThreadUpdated(row: unknown): void;
}

/**
 * Apply an ACP `session/set_config_option` (configId/value) on a live provider session.
 * `@mcpc-tech/acp-ai-provider` only wraps `session/set_model`; agents like agy-acp expose
 * the model purely as a config option, so we reach the underlying SDK connection.
 */
export async function setAcpSessionConfigOption(acpProvider: unknown, configId: string, value: string): Promise<void> {
    const model = (
        acpProvider as {
            model?: {
                connection?: { setSessionConfigOption?: (params: { sessionId: string; configId: string; value: string }) => Promise<unknown> } | null;
                sessionId?: string | null;
                sessionResponse?: { configOptions?: unknown[] } | null;
            } | null;
        }
    ).model;
    const connection = model?.connection;
    const sessionId = model?.sessionId;
    if (!connection || typeof connection.setSessionConfigOption !== 'function' || !sessionId) {
        throw new Error('ACP session/set_config_option unavailable: no live session connection');
    }
    const result = (await connection.setSessionConfigOption({ sessionId, configId, value })) as { configOptions?: unknown[] } | null | undefined;
    if (model?.sessionResponse && Array.isArray(result?.configOptions)) {
        model.sessionResponse.configOptions = result.configOptions;
    }
}

/**
 * Prepares the thread's agent for a turn and returns its language model. A
 * failure leaves as an AgentLifecycleError naming the contract's code.
 */
export async function prepareAcpAgentForTurn(input: AcpTurnPrepareInput, deps: AcpTurnPrepareDeps): Promise<unknown> {
    const { provider, modelId, threadId, workspacePath, reasoningEffort, fastMode } = input;
    const reporter = new AgentPrepareReporter(threadId, deps.onProgress);
    try {
        const acpConfig = await deps.buildAcpSessionConfig(provider, modelId, workspacePath, threadId);
        const agentMeta = databaseService.getThreadById(threadId)?.metadata as Record<string, unknown> | undefined;
        if (acpConfig.agentContextMode && agentMeta?.agentBinding && !acpConfig.savedAgentSession)
            throw new Error('Agent binding changed, create a new conversation');

        reporter.stage('spawn');
        const acpProvider = await acpSessionManager.getOrCreateSession(threadId, provider.id, acpConfig);
        // Key the agent's reported context window (usage_update.size) to the model the
        // gauge and compactor look up — Alma's id, before display-name normalization.
        acpSessionManager.setSessionModel(threadId, provider.id, modelId, acpConfig.compactWindow);

        // Clean up other ACP sessions for this thread to free resources
        await acpSessionManager.cleanupOtherProvidersForThread(threadId, provider.id);
        // go-bridge(turns) B102: Node runs this one (a retry of a Go turn), so the
        // Go server's agent for the thread gives way.
        await acpSessionManager.cleanupGoSessions(threadId);

        // Initialize the session explicitly to ensure the connection is established
        // This also allows us to set up the command handler after the client is ready.
        // Bounded: an agent that is not ready within the budget is stopped, and the
        // turn says so instead of waiting on a process that will never answer.
        const launcher = resolveAcpLaunch(provider.acpCommand ?? '', provider.acpArgs ?? []).launcher;
        try {
            await withAgentInitBudget(
                agentInitBudgetMs(launcher),
                () => acpSessionManager.startSession(threadId, provider.id),
                () => acpSessionManager.cleanupSessionForProvider(threadId, provider.id)
            );
        } catch (initError) {
            // An agent that could not start, or did not become ready in time: the turn says so.
            if (acpConfig.agentContextMode || initError instanceof AcpAgentStartError || initError instanceof AgentLifecycleError) throw initError;
            console.error('[ACP] Error initializing session:', initError);
            // Continue anyway - the session might still work
        }
        reporter.stage('session');
        // Set up the session update handler OUTSIDE the try above: an initSession
        // failure must not silently skip it (chat still works via the provider's lazy
        // reconnect in doStream, but the notification capture — slash commands, tool
        // results, subagent parentage — would be dead for the whole session).
        // If the client isn't ready yet (init failed / lazy connect), retry shortly.
        {
            const setupOk = acpSessionManager.setupSessionUpdateHandler(threadId, provider.id);
            if (!setupOk) {
                let attempts = 0;
                const retrySetup = () => {
                    attempts++;
                    const ok = acpSessionManager.setupSessionUpdateHandler(threadId, provider.id);
                    if (!ok && attempts < 5) {
                        setTimeout(retrySetup, 2000);
                    }
                };
                setTimeout(retrySetup, 2000);
            }
        }

        // Normalize model ID - handle cases where display name was used instead of actual ID
        // e.g., "Default (recommended)" -> "default", "Opus" -> "opus"
        // agy-acp is exempt: its model option *values* are display names ("Gemini 3 Pro"),
        // and that exact string is what session/set_config_option expects back.
        const isAgyAcp = provider.acpCommand === 'agy-acp';
        // The CLI's own `agy acp` too: its ids are what it listed, and the first word
        // of one is another model or none (Discord: 思维怪怪). Same for `dsh` whose
        // option values are opaque JSON tuples `["provider","model"]` (X: @CNSA0422).
        const keepsModelId = acpConfig.agentContextMode || isAgyCommand(provider.acpCommand) || isDshCommand(provider.acpCommand) || modelId.startsWith('[');
        let normalizedModelId = modelId;
        if (!keepsModelId && (modelId.includes('(') || /^[A-Z]/.test(modelId))) {
            // Extract the first word and lowercase it
            normalizedModelId = modelId.split(/[\s(]/)[0].toLowerCase();
            console.log(`[ACP] Normalized model ID: "${modelId}" -> "${normalizedModelId}"`);
        }

        const acpModel = acpProvider.languageModel();
        const rawModel = acpModel as unknown as AcpLanguageModelLike;
        const selector = findModelConfigOption(rawModel.sessionResponse);
        reporter.stage('model');
        if (isAgyAcp && !usesModelConfigOption(rawModel)) {
            // Older agy-acp builds have no session/set_model and omit configOptions from
            // session/new; apply the model via session/set_config_option directly. Don't
            // hand the id to languageModel(): the provider would replay it through
            // unstable_setSessionModel on the next (re)connect and fail the whole session start.
            if (normalizedModelId !== 'default') {
                try {
                    await setAcpSessionConfigOption(acpProvider, 'model', normalizedModelId);
                    console.log(`[ACP] Applied agy-acp model config option: ${normalizedModelId}`);
                } catch (setOptionError) {
                    console.warn(`[ACP] Could not set agy-acp model "${normalizedModelId}":`, setOptionError);
                }
            }
        } else {
            // Reuse a managed setting only with a matching, live readback. Otherwise push
            // the model on every turn. Current Claude Code adapters only accept a
            // model through the "model" config option (session/set_config_option) — they no
            // longer implement session/set_model, which is all acp-ai-provider's setModel()
            // speaks — so syncAcpSessionModel picks the method the agent advertised and
            // re-applies it to any session the provider opens later. The id is deliberately NOT
            // handed to languageModel(id): the provider would replay it via session/set_model
            // when it opens a new session, which config-option agents reject (failing the turn).
            try {
                const current = acpConfig.agentContextMode && acpSessionManager.getSession(threadId, provider.id);
                const reuse = !!current && !!agentMeta && canReuseAgentSettings({
                    raw: rawModel, model: normalizedModelId, config: acpConfig, current, meta: agentMeta, resetting: false,
                });
                const method = await syncAcpSessionModel(rawModel, normalizedModelId, { acceptSessionReadback: reuse, requireReadback: !!acpConfig.agentContextMode });
                console.log(
                    `[ACP] Session model: requested "${normalizedModelId}" via ${method}; agent reports "${getAcpCurrentModel(rawModel) ?? 'unknown'}"`
                );
            } catch (setModelError) {
                if (acpConfig.agentContextMode) throw setModelError;
                console.warn(`[ACP] Could not set session model "${normalizedModelId}":`, setModelError);
            }
        }

        // Thinking depth: after the model, whose own effort option the agent advertises
        // (Claude Code "effort", codex-acp "reasoning_effort"). Re-applied, like the model,
        // to any session the provider opens later; a reused session already on that value
        // is left alone.
        {
            // A confirmed null leaves the Agent at its own default. Only legacy threads lack the field entirely.
            const confirmed = acpConfig.agentContextMode ? agentMeta?.agentEffort : undefined;
            const requestedEffort = confirmed === null ? undefined : typeof confirmed === 'string' ? confirmed : reasoningEffort;
            try {
                const applied = await syncAcpSessionEffort(rawModel, requestedEffort, { exact: typeof confirmed === 'string' });
                if (applied === 'config_option') console.log(`[ACP] Session effort: applied "${requestedEffort}"`);
            } catch (effortError) {
                if (typeof confirmed === 'string') throw effortError;
                console.warn(`[ACP] Could not set session effort "${requestedEffort}":`, effortError);
            }
            try {
                const applied = await syncAcpSessionFast(rawModel, fastMode);
                if (applied === 'config_option') console.log(`[ACP] Session Fast: applied ${fastMode}`);
            } catch (fastError) {
                console.warn(`[ACP] Could not set session Fast ${fastMode}:`, fastError);
            }
            if (rawModel.sessionResponse) {
                deps.recordAcpEffortLevels(provider.id, modelId, getAcpEffortValues(rawModel.sessionResponse), acpSupportsFast(rawModel.sessionResponse));
            }
        }

        if (acpConfig.agentContextMode) {
            const verifyModel = () => {
                const current = selector ? findModelConfigOption(rawModel.sessionResponse)?.currentValue : getAcpCurrentModel(rawModel);
                if (modelId !== 'default' && current !== normalizedModelId) throw new Error('Agent model not confirmed');
            };
            verifyModel();
            if (!rawModel.sessionId) throw new Error('Agent model not confirmed');
            if (acpConfig.savedAgentSession && acpConfig.savedAgentSession !== rawModel.sessionId) throw new Error('Agent could not resume');
            reporter.stage('permission');
            let state: ReturnType<typeof permissionState>;
            if (recreatedDraftId(rawModel.sessionResponse) !== undefined) {
                // ZCode kept no session for this binding and the bridge made a blank one under
                // the same id. It may stand in only for a thread the agent never answered: a
                // thread with a reply has history the replacement would lose. As a draft it
                // takes the thread's permission afresh, plan included (nothing ran in it, so
                // there is no review to bypass), the way a first send's preparation sets one up.
                if (databaseService.hasAssistantMessage(threadId)) throw new Error('Agent could not resume');
                const draft = assertRecreatedDraft(rawModel, agentMeta);
                state =
                    typeof agentMeta?.agentPermission === 'string'
                        ? await setPermission(rawModel, agentMeta.agentPermission, provider.acpCommand)
                        : permissionState(rawModel);
                if (JSON.stringify(draft.options) !== JSON.stringify(state.options)) throw new Error('ZCode draft changed');
            } else {
                state = await restoreAgentPermission(rawModel, agentMeta?.agentPermission, provider.acpCommand, agentMeta?.agentPermissionBeforePlan);
                // A verified overlay transition can happen while Alma was offline. Other
                // mismatches (including an unsupported or removed preset) still block the turn.
                const planTransition = provider.acpCommand === 'zcode-acp' && (agentMeta?.agentPermission === 'plan' || state.current === 'plan');
                if (
                    agentMeta?.agentPermission &&
                    ((!planTransition && state.current !== agentMeta.agentPermission) || !state.current || !state.options.includes(state.current))
                )
                    throw new Error('Agent permissions changed');
            }
            reporter.stage('verify');
            verifyModel();
            if (agentMeta?.agentEffort && findThoughtLevelConfigOption(rawModel.sessionResponse)?.currentValue !== agentMeta.agentEffort)
                throw new Error('Agent effort changed');
            const storedOptions = Array.isArray(agentMeta?.agentOptions) ? agentMeta.agentOptions : [];
            const permissionsChanged =
                state.options.length > 0 && (agentMeta?.agentPermission !== state.current || JSON.stringify(storedOptions) !== JSON.stringify(state.options));
            if (!acpConfig.savedAgentSession || permissionsChanged) {
                const updated = databaseService.updateThread(threadId, {
                    metadata: {
                        ...(!acpConfig.savedAgentSession
                            ? {
                                  agentBinding: {
                                      providerId: provider.id,
                                      sessionId: rawModel.sessionId,
                                      cwd: acpConfig.cwd,
                                      command: provider.acpCommand!,
                                  } satisfies AgentBinding,
                              }
                            : {}),
                        ...(permissionsChanged ? permissionMetadata(agentMeta, state) : {}),
                    } as never,
                });
                if (updated && permissionsChanged) deps.onThreadUpdated(updated);
            }
        }
        reporter.stage('ready');
        return acpModel;
    } catch (error) {
        const stage = reporter.current;
        reporter.stage('failed');
        throw toAgentLifecycleError(error, { stage });
    }
}
