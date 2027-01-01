// Loaded by the DSH CLI in its own Cordis context. Resolve the CLI's own dependencies.
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { createRequire } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { setImmediate } from 'node:timers';
import { realpathSync } from 'node:fs';
const cli = createRequire(realpathSync(process.argv[1]));
const acp = cli('@deepseek-ai/dsh-acp');
const { ndJsonStream } = createRequire(cli.resolve('@deepseek-ai/dsh-acp'))('@agentclientprotocol/sdk');
export const name = 'alma-acp-control';
export const inject = [...acp.inject, 'permissionPresets'];

/** Decorate the standard ACP config list using DSH's live session projection.
 * All prompts, tool calls, approvals and model changes still belong to DSH. */
export function apply(ctx, config) {
    const permissions = ctx.permissionPresets;
    const original = Array.from(ctx.loader.entries()).find(entry => entry.options.id === 'acp')?.options.config;
    if (!original) throw new Error('Missing DSH ACP profile');
    if (process.env.ALMA_DSH_DEFAULTS_ONLY === '1') {
        // Let other profile contributions register, including optional approval modes.
        // EOF from Alma shuts down the CLI. No session, tools, or prompt are created.
        const llm = ctx.llm;
        process.stdin.resume();
        setImmediate(async () => {
            try {
                const route = await llm.resolveCallConfig({ provider: original.provider, model: original.model });
                const { defaultPreset, options } = permissions.catalog();
                const model = JSON.stringify([route.provider, route.model]);
                process.stdout.write(JSON.stringify({ model, permissionPreset: defaultPreset, options: options.map(option => option.value) }) + '\n');
            } catch {
                process.stdout.write('null\n');
            }
        });
        return;
    }
    const sessions = ctx.sessions;
    const transport = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
    const output = transport.writable.getWriter();
    const pending = new Map();
    const live = new Map();
    const key = 'permission_preset';
    // DSH's ACP prompt treats slash commands as user messages. Only use the
    // compaction service for the exact agent owned by this ACP connection.
    const compactTarget = sid => {
        const row = live.get(sid);
        if (!row || sessions.get(sid) !== row.session) return;
        try {
            const agent = ctx.agents.get(sid);
            if (!agent || agent.session !== row.session) return;
            const engine = ctx.get('compaction') ?? ctx.get('agentPresets')?.serviceFor(agent, 'compaction');
            if (typeof engine?.compactNow === 'function') return { row, agent, engine };
        } catch {
            // A reduced profile may have no compaction service.
        }
    };
    const compact = async sid => {
        const target = compactTarget(sid);
        if (!target) return { code: 'native_unavailable' };
        const { row, agent, engine } = target;
        if (row.prompt || row.compacting) return { code: 'busy' };
        row.compacting = true;
        try {
            const result = await engine.compactNow(agent, AbortSignal.timeout(9 * 60_000));
            if (result === null) return { code: 'nothing_to_compact' };
            if (!Array.isArray(result?.shadowedSeqs) || !result.shadowedSeqs.length) return { code: 'outcome_unknown' };
            return { code: 'compacted', compactedCount: result.shadowedSeqs.length };
        } catch (error) {
            if (error?.name === 'ManualCompactionError') {
                if (error.code === 'busy') return { code: 'busy' };
                if (['changed', 'summary', 'cancelled'].includes(error.code)) return { code: 'native_compact_failed' };
            }
            return { code: 'outcome_unknown' };
        } finally {
            row.compacting = false;
        }
    };
    // Standard DSH ACP updates arrive after commit. Forward only transient
    // text for an owned prompt, never tool arguments, history or child agents.
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        const sessionId = agent.session.id;
        const row = live.get(sessionId);
        if (!row?.prompt || row.session !== agent.session || sessions.get(sessionId) !== agent.session) return;
        const attemptId = frame.attemptId;
        const send = data => {
            if (output.desiredSize < -64) return;
            void output.write({ jsonrpc: '2.0', method: '_alma/assistant-stream', params: { sessionId, attemptId, ...data } }).catch(() => {});
        };
        if (frame.type === 'end' && frame.outcome.eventType !== 'assistant/message') send({ kind: 'reset' });
        if (frame.type !== 'chunk') return;
        const { type, text, index } = frame.chunk;
        if ((type === 'text-delta' || type === 'reasoning-delta') && typeof text === 'string' && text && Buffer.byteLength(text) <= 4096) {
            send({ kind: type, index, text });
        }
    });
    const options = sid => {
        const row = live.get(sid);
        const session = sessions.get(sid);
        if (!row || !session || row.session !== session) throw new Error('Not an owned ACP session');
        const current = permissions.current(session);
        const supported = permissions.catalog().options;
        return [...row.config, { id: key, type: 'select', name: 'Permissions', currentValue: current, options: supported }];
    };
    const readable = transport.readable.pipeThrough(
        new TransformStream({
            async transform(message, controller) {
                const { id, method, params } = message;
                const sid = params?.sessionId;
                if (method === '_alma/dsh/compact') {
                    if (id != null) {
                        const result = await compact(sid);
                        await output.write({ jsonrpc: '2.0', id, result: { sessionId: sid, ...result } });
                    }
                    return;
                }
                if (method === 'session/set_config_option' && params.configId === key) {
                    try {
                        const row = live.get(sid);
                        if (
                            !options(sid)
                                .at(-1)
                                .options.some(o => o.value === params.value)
                        )
                            throw new Error('Unknown option');
                        permissions.set(row.session, params.value);
                        row.required = params.value;
                        const configOptions = options(sid);
                        if (configOptions.at(-1).currentValue !== params.value) throw new Error('Not applied');
                        await output.write({ jsonrpc: '2.0', id, result: { configOptions } });
                    } catch {
                        await output.write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Permission not confirmed' } });
                    }
                    return;
                }
                if (method === 'session/prompt' && live.has(sid)) {
                    const row = live.get(sid);
                    const choice = options(sid).at(-1);
                    if (row.required && (choice.currentValue !== row.required || !choice.options.some(o => o.value === row.required))) {
                        await output.write({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Permission unavailable' } });
                        return;
                    }
                    row.prompt = true;
                    pending.set(id, { method, sid });
                }
                if (['session/new', 'session/resume', 'session/set_config_option', 'session/close'].includes(method)) pending.set(id, { method, sid });
                controller.enqueue(message);
            },
        })
    );
    const writable = new WritableStream({
        async write(message) {
            const request = !message.method && pending.get(message.id);
            if (request) {
                pending.delete(message.id);
                const result = message.result;
                const sid = result?.sessionId ?? request.sid;
                if (request.method === 'session/prompt') {
                    const row = live.get(sid);
                    if (row) row.prompt = false;
                } else if (result && request.method === 'session/close') live.delete(sid);
                else if (Array.isArray(result?.configOptions)) {
                    const session = sessions.get(sid);
                    if (session) {
                        live.set(sid, { session, config: result.configOptions, required: live.get(sid)?.required });
                        const capability = compactTarget(sid) ? { _meta: { ...result._meta, almaCompact: true } } : {};
                        message = { ...message, result: { ...result, ...capability, configOptions: options(sid) } };
                    }
                }
            }
            const update = message.params?.update;
            const sid = message.params?.sessionId;
            if (update?.sessionUpdate === 'config_option_update' && live.has(sid)) {
                live.get(sid).config = update.configOptions;
                update.configOptions = options(sid);
            }
            await output.write(message);
        },
    });
    return acp.apply(ctx, { ...original, ...config, stream: { readable, writable } });
}
