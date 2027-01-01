// Offline app-server behind the real Codex ACP adapter in acp-session-lifecycle.test.ts.
import fs from 'node:fs';
import process from 'node:process';
import { createInterface } from 'node:readline';
const read = createInterface({ input: process.stdin });
const send = msg => console.log(JSON.stringify({ jsonrpc: '2.0', ...msg }));
const notify = (method, params) => send({ method, params });
const threadId = '019990ab-944e-76d4-b494-123451234567';
const cwd = process.cwd();
const model = 'first';
const thread = { id: threadId, cwd, modelProvider: 'openai', turns: [], status: { type: 'idle' }, createdAt: 1700000000, updatedAt: 1700000000 };
const models = [model, 'second'].map(id => ({
    id,
    model: id,
    displayName: id,
    description: id,
    hidden: false,
    isDefault: id === model,
    supportedReasoningEfforts: ['medium', 'high'].map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })),
    defaultReasoningEffort: 'medium',
    inputModalities: ['text'],
    supportsPersonality: false,
}));
const results = {
    initialize: { userAgent: 'codex/0.180.0', codexHome: cwd },
    'account/read': { account: null, requiresOpenaiAuth: false },
    'config/read': { config: { model, model_provider: 'openai', model_providers: {}, features: {} }, origins: {}, layers: [] },
    'configRequirements/read': { requirements: null },
    'model/list': { data: models, nextCursor: null },
    'thread/start': { thread, approvalPolicy: 'never', sandbox: { type: 'readOnly' }, model, modelProvider: 'openai', reasoningEffort: 'medium', cwd },
    'thread/read': { thread },
};
read.on('line', line => {
    const { method, id, params } = JSON.parse(line);
    if (id === undefined) return;
    const compact = method === 'thread/compact/start';
    if (!compact && method !== 'turn/start') return send({ id, result: results[method] ?? { data: [], nextCursor: null } });
    fs.appendFileSync('calls.jsonl', JSON.stringify({ method, threadId: params.threadId, model: params.model, effort: params.effort }) + '\n');
    const turn = { id: compact ? 'compression' : 'next', items: [], status: 'inProgress', error: null };
    send({ id, result: compact ? {} : { turn } });
    notify('turn/started', { threadId, turn });
    if (compact) {
        const item = { id: 'item-1', type: 'contextCompaction' };
        notify('item/started', { threadId, turnId: turn.id, item });
        notify('item/completed', { threadId, turnId: turn.id, item });
        turn.items.push(item);
    }
    notify('turn/completed', { threadId, turn: { ...turn, status: 'completed' } });
});
