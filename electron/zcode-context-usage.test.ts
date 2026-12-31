import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { currentNativeTokens, nativeZcodeUsage, readZcodeContextUsage, transcriptCompactSettings } from './zcode-context-usage';

it('does not run the transcript summarizer on native ZCode, even before the first usage sample', () => {
    const settings = { chat: { autoCompact: { enabled: true, threshold: 73, keepRecentMessages: 4 } } };
    expect(transcriptCompactSettings(settings, 'zcode-acp', true).enabled).toBe(false);
    expect(transcriptCompactSettings(settings, 'zcode-acp', false)).toMatchObject(settings.chat.autoCompact);
    expect(transcriptCompactSettings(settings, 'other', true)).toMatchObject(settings.chat.autoCompact);
    expect(settings.chat.autoCompact.enabled).toBe(true);
});

it('uses one native main request, ignores failed attempts, and never adds cache hits twice', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'alma-native-usage-'));
    const file = join(cwd, 'usage.sqlite');
    const db = new DatabaseSync(file);
    try {
        db.exec(`CREATE TABLE session(id TEXT, directory TEXT, path TEXT, parent_id TEXT, time_deleted INTEGER, time_archived INTEGER, time_compacting INTEGER);
            CREATE TABLE model_usage(session_id TEXT, provider_id TEXT, model_id TEXT, query_source TEXT, status TEXT, completed_at INTEGER,
                input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER, provider_total_tokens INTEGER, computed_total_tokens INTEGER);`);
        db.prepare("INSERT INTO session VALUES ('s',?,?,NULL,NULL,NULL,NULL)").run(cwd, cwd);
        db.exec(`INSERT INTO model_usage VALUES
            ('s','p','m','main_turn','completed',1000,212925,3644,212864,216569,216569),
            ('s','p','m','main_turn','completed',2000,219866,609,212864,220475,220475),
            ('s','p','m','main_turn','error',3000,0,0,0,NULL,0),
            ('s','p','m','subagent','completed',4000,500000,200,0,500200,500200);`);
        const input = { file, sessionId: 's', cwd, modelId: 'p:m' };
        expect(readZcodeContextUsage(input)).toEqual({ tokens: 220475, at: 2000 });
        expect(readZcodeContextUsage({ ...input, cwd: tmpdir() })).toBeUndefined();
        expect(readZcodeContextUsage({ ...input, sessionId: 'other' })).toBeUndefined();
        expect(readZcodeContextUsage({ ...input, modelId: 'p:other' })).toBeUndefined();
        db.exec("INSERT INTO model_usage VALUES ('s','p','m','main_turn','completed',5000,501000,200,500000,NULL,501200)");
        expect(readZcodeContextUsage(input)?.tokens).toBe(501200);
        db.exec("INSERT INTO model_usage VALUES ('s','p','other','main_turn','completed',5500,2345,123,2000,NULL,NULL)");
        expect(readZcodeContextUsage(input)).toBeUndefined();
        const binding = { providerId: 'zcode-acp', command: 'zcode-acp', sessionId: 's', cwd };
        const thread = { model: 'zcode-acp:p:other', workspaceId: 'w', metadata: { agentContextMode: 'native', agentBinding: binding } };
        const provider = { enabled: true, type: 'acp', acpCommand: 'zcode-acp' };
        const source = { getWorkspaceById: () => ({ path: cwd }), getProviderByIdFromDatabaseOnly: () => provider };
        const managed = () => nativeZcodeUsage(thread, 'zcode-acp', 'p:other', source, { zcodeSessionDatabase: () => file });
        expect(managed()).toEqual({ tokens: 2468, at: 5500 });
        expect(currentNativeTokens(managed(), new Date(5499).toISOString())).toBe(2468);
        expect(currentNativeTokens(managed(), new Date(5500).toISOString())).toBeUndefined();
        expect(currentNativeTokens(managed(), 'invalid')).toBeUndefined();
        thread.metadata.agentContextMode = 'alma';
        expect(managed()).toBeUndefined();
        thread.metadata.agentContextMode = 'native';
        provider.enabled = false;
        expect(managed()).toBeUndefined();
        provider.enabled = true;
        binding.cwd = tmpdir();
        expect(managed()).toBeUndefined();
        db.exec('UPDATE session SET time_compacting=6000');
        expect(readZcodeContextUsage({ ...input, modelId: 'p:other' })).toBeUndefined();
        db.exec('DROP TABLE model_usage');
        expect(readZcodeContextUsage(input)).toBeUndefined();
    } finally {
        db.close();
        rmSync(cwd, { recursive: true, force: true });
    }
});
