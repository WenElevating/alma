import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';

// Set ALMA_TEST_DSH_CLI to the installed @deepseek-ai/dsh/lib/bin.js. The CLI
// must create its own ACP profile, with no connection to any user session.
const cli = process.env.ALMA_TEST_DSH_CLI;
it.skipIf(!cli)(
    'compacts only a session owned by the isolated DSH ACP connection',
    async () => {
        const home = mkdtempSync(join(tmpdir(), 'alma-dsh-acp-'));
        const cwd = join(home, 'work');
        mkdirSync(cwd);
        // Simulate only the model's Messages SSE response. The installed CLI selects
        // the history, commits its checkpoint and constructs the next request.
        const offline = String.raw`
            import net from 'node:net';
            import fs from 'node:fs';
            net.Socket.prototype.connect = () => { throw Error('offline fixture') };
            globalThis.fetch = async (input, init) => {
                const body = await new Request(input,init).json();
                const history = JSON.stringify(body.messages);
                const summary = history.includes('EXACTLY the Markdown structure');
                const hasRaw = history.includes('original-fixture-start');
                const hasCheckpoint = history.includes('fixture-checkpoint-1234');
                fs.appendFileSync('calls.jsonl', JSON.stringify({model:body.model, effort:body.output_config?.effort, summary, hasRaw, hasCheckpoint})+'\n');
                const stream = [
                    {type:'message_start',message:{id:'m',type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,usage:{input_tokens:1000,output_tokens:0}}},
                    {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
                    {type:'content_block_delta',index:0,delta:{type:'text_delta',text:summary?'fixture-checkpoint-1234':'answer sent'}},
                    {type:'content_block_stop',index:0},
                    {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:6}},
                    {type:'message_stop'},
                ].map(msg => 'event: '+msg.type+'\ndata: '+JSON.stringify(msg)+'\n\n').join('');
                return new Response(stream,{headers:{'Content-Type':'text/event-stream'}});
            };
        `;
        const args = [
            '--import',
            'data:text/javascript,' + encodeURIComponent(offline),
            resolve(cli!),
            '--profile',
            'acp',
            '--patch',
            resolve('electron/dsh-acp.patch.yml'),
        ];
        const child = spawn(process.execPath, args, {
            cwd,
            windowsHide: true,
            timeout: 20_000,
            env: {
                APP_ROOT: home,
                VITE_PUBLIC: home,
                PATH: process.env.PATH,
                SystemRoot: process.env.SystemRoot,
                ComSpec: process.env.ComSpec,
                HOME: home,
                USERPROFILE: home,
                APPDATA: home,
                LOCALAPPDATA: home,
                TEMP: home,
                TMP: home,
                DSH_HOME: join(home, 'dsh'),
                DSH_TELEMETRY_DISABLED: '1',
                DEEPSEEK_API_KEY: 'invalid-offline-fixture',
            },
        });
        child.stderr.resume();
        const closed = once(child, 'close');
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        async function rpc(
            id: number,
            method: 'initialize' | 'session/new' | '_alma/dsh/compact' | 'session/set_config_option' | 'session/prompt',
            params: object
        ) {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
            for (;;) {
                const line = await lines.next();
                if (line.done) throw new Error(`DSH exited before ${method} completed`);
                const response = JSON.parse(line.value);
                if (response.id !== id) continue;
                expect(response.error).toBeUndefined();
                return response.result;
            }
        }
        try {
            const hello = await rpc(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
            expect(hello.protocolVersion).toBe(1);
            const session = await rpc(2, 'session/new', { cwd, mcpServers: [] });
            expect(session._meta?.almaCompact).toBe(true);
            const sessionId = session.sessionId;
            expect(sessionId).toBeTruthy();
            const other = sessionId + '-foreign';
            expect(await rpc(3, '_alma/dsh/compact', { sessionId: other })).toEqual({ sessionId: other, code: 'native_unavailable' });
            expect(await rpc(4, '_alma/dsh/compact', { sessionId })).toEqual({ sessionId, code: 'nothing_to_compact' });
            const model = 'deepseek-v4-pro';
            const value = JSON.stringify(['deepseek-official', model]);
            await rpc(5, 'session/set_config_option', { sessionId, configId: 'model', value });
            const saved = await rpc(6, 'session/set_config_option', { sessionId, configId: 'reasoning_effort', value: 'low' });
            expect(saved.configOptions).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ id: 'model', currentValue: value }),
                    expect.objectContaining({ id: 'reasoning_effort', currentValue: 'low' }),
                ])
            );
            const prompt = (id: number, text: string) => rpc(id, 'session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
            expect(await prompt(7, 'original-fixture-start ' + 'fixture item '.repeat(1500))).toMatchObject({ stopReason: 'end_turn' });
            const result = await rpc(8, '_alma/dsh/compact', { sessionId });
            expect(result).toMatchObject({ sessionId, code: 'compacted' });
            expect(result.compactedCount).toBeGreaterThan(0);
            expect(await prompt(9, 'verify')).toMatchObject({ stopReason: 'end_turn' });
            const calls = readFileSync(join(cwd, 'calls.jsonl'), 'utf8')
                .trim()
                .split('\n')
                .map(line => JSON.parse(line));
            expect(calls).toMatchObject([
                { model, effort: 'low', summary: false, hasRaw: true, hasCheckpoint: false },
                { model, summary: true, hasRaw: true },
                { model, effort: 'low', summary: false, hasRaw: false, hasCheckpoint: true },
            ]);
        } finally {
            child.stdin.end();
            const timer = setTimeout(() => child.kill(), 2_000);
            try {
                expect(await closed).toEqual([0, null]);
            } finally {
                clearTimeout(timer);
                rmSync(home, { recursive: true, force: true, maxRetries: 4 });
            }
        }
    },
    25_000
);
