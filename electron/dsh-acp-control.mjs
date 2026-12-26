// Loaded by the DSH CLI in its own Cordis context. Resolve the CLI's own dependencies.
import { createRequire } from 'node:module';
import { Readable, Writable } from 'node:stream';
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
    const sessions = ctx.sessions;
    const transport = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
    const output = transport.writable.getWriter();
    const pending = new Map();
    const live = new Map();
    const key = 'permission_preset';
    const options = sid => {
        const row = live.get(sid);
        const session = sessions.get(sid);
        if (!row || !session || row.session !== session) throw new Error('Not an owned ACP session');
        const current = permissions.current(session);
        const supported = permissions.catalog().options.filter(o => ['read-only', 'workspace-write', 'danger-full-access', 'auto'].includes(o.value));
        return [...row.config, { id: key, type: 'select', name: 'Permissions', currentValue: current, options: supported }];
    };
    const readable = transport.readable.pipeThrough(
        new TransformStream({
            async transform(message, controller) {
                const { id, method, params } = message;
                const sid = params?.sessionId;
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
                if (result && request.method === 'session/close') live.delete(sid);
                else if (Array.isArray(result?.configOptions)) {
                    const session = sessions.get(sid);
                    if (session) {
                        live.set(sid, { session, config: result.configOptions, required: live.get(sid)?.required });
                        message = { ...message, result: { ...result, configOptions: options(sid) } };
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
    const original = Array.from(ctx.loader.entries()).find(entry => entry.options.id === 'acp')?.options.config;
    if (!original) throw new Error('Missing DSH ACP profile');
    return acp.apply(ctx, { ...original, ...config, stream: { readable, writable } });
}
