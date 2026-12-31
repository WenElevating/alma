import { isAbsolute, relative } from 'node:path';
import { agentMode, type AgentBinding } from './agent-context';
import type { ChatThread } from './database-schema';
import { resolveAutoCompactSettings } from '../shared/lib/autoCompactDefaults';

/** Native ZCode receives just the new input. Summarizing Alma's transcript spends quota
 * without shrinking that session. The ACP compact guard and manual /compact remain independent. */
export function transcriptCompactSettings(settings: unknown, providerId: string | undefined, native: boolean) {
    const config = resolveAutoCompactSettings(settings);
    return native && providerId === 'zcode-acp' ? { ...config, enabled: false } : config;
}

interface UsageSource {
    file?: string;
    cwd: string;
    sessionId: string;
    modelId: string;
}

/** ZCode owns the native prompt. Tool transcripts and totals across steps are not its current context. */
export function readZcodeContextUsage({ file, cwd, sessionId, modelId }: UsageSource) {
    if (!file || !isAbsolute(file) || !sessionId || !isAbsolute(cwd)) return;
    try {
        const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
        const db = new DatabaseSync(file, { readOnly: true, timeout: 50 });
        try {
            // Unary + keeps SQLite from choosing the global query_source index over session_id.
            // Check the model AFTER selecting the latest request, so switching models cannot resurrect an older count.
            const row = db
                .prepare(
                    `
                SELECT s.directory, s.path, m.provider_id, m.model_id, m.completed_at,
                       m.provider_total_tokens, m.computed_total_tokens, m.input_tokens, m.output_tokens
                FROM session s JOIN model_usage m ON m.session_id = s.id
                WHERE s.id = ? AND s.parent_id IS NULL AND s.time_deleted IS NULL
                  AND s.time_archived IS NULL AND s.time_compacting IS NULL
                  AND +m.query_source = 'main_turn' AND m.status = 'completed'
                ORDER BY m.completed_at DESC LIMIT 1`
                )
                .get(sessionId);
            if (!row || typeof row.provider_id !== 'string' || typeof row.model_id !== 'string' || row.provider_id + ':' + row.model_id !== modelId) return;
            for (const path of [row.directory, row.path]) {
                if (typeof path !== 'string' || !isAbsolute(path) || relative(cwd, path) !== '') return;
            }
            const at = row.completed_at;
            if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) return;
            // BigModel already includes cache hits in input_tokens.
            const { input_tokens: input, output_tokens: output } = row;
            const sum = typeof input === 'number' && input > 0 && typeof output === 'number' && output >= 0 ? input + output : undefined;
            for (const tokens of [row.provider_total_tokens, row.computed_total_tokens, sum]) {
                if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0) return { tokens, at };
            }
        } finally {
            db.close();
        }
    } catch {
        // An older CLI, a locked file or a missing schema must not break the gauge.
        return;
    }
}

/** Only follow the desktop's managed local binding. Never take the DB path or session from a client. */
export function nativeZcodeUsage(
    thread: Pick<ChatThread, 'model' | 'metadata' | 'workspaceId'> | undefined,
    providerId: string,
    modelId: string,
    db: {
        getWorkspaceById(id: string): { path: string } | undefined;
        getProviderByIdFromDatabaseOnly(id: string): { enabled: boolean; type: string; acpCommand?: string | null; acpEnv?: unknown } | undefined;
    },
    sessions: { zcodeSessionDatabase(cwd: string, env: unknown): string | undefined }
) {
    if (providerId !== 'zcode-acp' || thread?.model !== providerId + ':' + modelId || agentMode(thread.metadata) !== 'native') return;
    const binding = (thread.metadata as { agentBinding?: AgentBinding }).agentBinding;
    if (
        binding?.command !== 'zcode-acp' ||
        binding.providerId !== providerId ||
        typeof binding.sessionId !== 'string' ||
        !binding.sessionId ||
        !thread.workspaceId
    )
        return;
    const { cwd, sessionId } = binding;
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || db.getWorkspaceById(thread.workspaceId)?.path !== cwd) return;
    const provider = db.getProviderByIdFromDatabaseOnly(providerId);
    if (!provider?.enabled || provider.type !== 'acp' || provider.acpCommand !== binding.command) return;
    return readZcodeContextUsage({ file: sessions.zcodeSessionDatabase(cwd, provider.acpEnv), cwd, sessionId, modelId });
}

/** A compaction marker invalidates the previous native measurement until ZCode records a new request. */
export function currentNativeTokens(usage: ReturnType<typeof readZcodeContextUsage>, compactedAt?: string) {
    if (usage && (compactedAt === undefined || usage.at > Date.parse(compactedAt))) return usage.tokens;
}
