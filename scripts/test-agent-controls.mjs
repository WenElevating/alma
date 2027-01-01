// Run after pnpm build:server with node scripts/test-agent-controls.mjs.
// This tests the actual bundled Node routes and SQLite store. The Go identity and ZCode bridge are fixtures.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import dbFactory from 'better-sqlite3';
import WebSocket from 'ws';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alma-op-qa-')),
    port = 33000 + Math.floor(Math.random() * 9000),
    secret = crypto.randomUUID();
const stub = path.join(root, 'stub.cjs');
fs.writeFileSync(
    stub,
    `
require('readline').createInterface({input:process.stdin}).on('line',async line=>{
 const {id,method}=JSON.parse(line);
 require('fs').appendFileSync('calls.txt',method+'\\n');
 if(method==='_alma/zcode/compact'){
    for (let i=0; i<300 && !require('fs').existsSync('release'); i++) await new Promise(r=>setTimeout(r,50));
 }
 const result=method==='_alma/zcode/compact'?{ok:true,state:'compacted',preTokens:1200,postTokens:234}:{};
 console.log(JSON.stringify({id,jsonrpc:'2.0',result}));
});
`
);
let child,
    db,
    ws,
    logs = '';
async function start() {
    const offline =
        'import net from "node:net"; globalThis.fetch=async()=>{throw Error("isolated smoke")};const connect=net.Socket.prototype.connect;net.Socket.prototype.connect=function(...args){const a=Array.isArray(args[0])?args[0][0]:args[0];if(["127.0.0.1","::1","localhost"].includes(a?.host??args[1]))return connect.apply(this,args);throw Error("isolated smoke")}';
    child = fork(path.resolve('bin/server.mjs'), ['serve', '--port', String(port)], {
        cwd: root,
        silent: true,
        windowsHide: true,
        execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(offline)],
        env: {
            PATH: process.env.PATH,
            ComSpec: process.env.ComSpec,
            SystemRoot: process.env.SystemRoot,
            HOME: root,
            USERPROFILE: root,
            APPDATA: root,
            LOCALAPPDATA: root,
            TEMP: root,
            TMP: root,
            ALMA_DATA_DIR: root,
            ALMA_USER_DATA_DIR: root,
            ALMA_GO_BRIDGE_SECRET: secret,
            ALMA_ZCODE_ACP: stub,
            ZCODE_BIN: stub,
            ALMA_TOOL_APPROVAL: 'deny',
        },
    });
    child.stdout.on('data', b => (logs = (logs + b).slice(-4000)));
    child.stderr.on('data', b => (logs = (logs + b).slice(-4000)));
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('not ready')), 25000);
        child.once('exit', code => {
            clearTimeout(timer);
            reject(Error('child exit ' + code));
        });
        child.on('message', msg => {
            if (msg.type === 'server-ready') {
                clearTimeout(timer);
                resolve(msg.port);
            }
        });
    });
}
async function stop() {
    if (child && child.exitCode === null) {
        await new Promise(r => {
            child.once('exit', r);
            child.kill();
        });
    }
}
(async () => {
    let actual = await start();
    db = dbFactory(path.join(root, 'chat_threads.db'));
    const meta = JSON.stringify({
        agentContextMode: 'native',
        agentBinding: { sessionId: 'fixture', command: 'zcode-acp', providerId: 'zcode-acp', cwd: root },
        agentEffort: 'high',
        agentEfforts: ['low', 'high'],
    });
    db.prepare(
        "INSERT OR REPLACE INTO providers (id, name, type, models, available_models, api_key, enabled, acp_command, acp_args, created_at, updated_at) VALUES ('zcode-acp','stub','acp','[\"testing\"]','[]','test',1,'zcode-acp','[]','x','x')"
    ).run();
    db.prepare("INSERT INTO workspaces (id,name,path,created_at,updated_at) VALUES ('q','q',?,'x','x')").run(root);
    db.prepare(
        "INSERT INTO chat_threads (id,workspace_id,title,model,metadata,created_at,updated_at) VALUES ('smoke','q','smoke','zcode-acp:testing',?,'2026-01-01','2026-01-01')"
    ).run(meta);
    const request = async (route, body, pairing = 'a'.repeat(32), method = body ? 'POST' : 'GET') => {
        const resp = await fetch('http://127.0.0.1:' + actual + '/api/threads/smoke' + (route ? '/' + route : ''), {
            method,
            headers: { 'content-type': 'application/json', 'x-alma-go-secret': secret, 'x-alma-pairing': pairing },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(8000),
        });
        const result = await resp.json();
        return { status: resp.status, result };
    };
    const view = (await request('agent-settings')).result;
    assert(view.controlCapabilities.compactOperations && view.controlCapabilities.compact.available);
    // A stale message must fail before preparation creates a user row.
    ws = new WebSocket('ws://127.0.0.1:' + actual + '/ws/threads');
    const events = [];
    ws.on('message', frame => events.push(JSON.parse(frame.toString())));
    await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
    ws.send(
        JSON.stringify({
            type: 'generate_response',
            data: {
                threadId: 'smoke',
                model: view.model,
                expectedSettingsRevision: 123,
                userMessage: { id: 'stale', role: 'user', parts: [{ type: 'text', text: 'fixture' }] },
            },
        })
    );
    for (let i = 0; i < 100 && !events.some(e => e.type === 'generation_error'); i++) await delay(50);
    assert(events.some(e => e.type === 'generation_error' && e.data.threadId === 'smoke' && e.data.error.includes('settings have changed')));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE thread_id='smoke'").get().n, 0);
    const data = { operationId: crypto.randomUUID(), kind: 'compact', expectedSettingsRevision: view.settingsRevision };
    assert.equal((await request('operations', { ...data, expectedSettingsRevision: 123 })).status, 409);
    assert.equal((await request('agent-settings', { expectedSettingsRevision: 123 }, undefined, 'PUT')).status, 409);
    assert.equal((await request('operations', data)).status, 202);
    assert.equal((await request('operations', data)).status, 202);
    assert.equal((await request('operations', { ...data, operationId: crypto.randomUUID() })).result.error, 'BUSY');
    assert.equal((await request('operations/' + data.operationId, null, 'b'.repeat(32))).status, 404);
    assert.equal((await request('compact', {})).result.code, 'already_compacting');
    assert.equal((await request('agent-settings', { expectedSettingsRevision: view.settingsRevision }, undefined, 'PUT')).result.error, 'BUSY');
    assert.equal((await request('', { reasoningEffort: 'low' }, undefined, 'PUT')).result.error, 'BUSY');
    fs.writeFileSync(path.join(root, 'release'), '');
    for (let i = 0; i < 300 && !events.some(e => e.type === 'thread_operation_updated' && e.data.state === 'succeeded'); i++) await delay(50);
    const updates = events.filter(e => e.type === 'thread_operation_updated').map(e => e.data);
    assert.deepEqual(
        updates.map(e => e.state),
        ['running', 'succeeded']
    );
    assert(updates.every(e => e.operationId === undefined));
    ws.close();
    const result = (await request('operations/' + data.operationId)).result;
    assert.equal(result.state, 'succeeded');
    assert.equal(result.result.savedTokens, 966);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE thread_id='smoke' AND json_extract(metadata,'$.compactionNative')=1").get().n, 1);
    // Simulate a crash after committing the native marker but before committing the receipt.
    await stop();
    db.prepare("UPDATE agent_compact_operations SET state='running',held=1,seq=2,result=NULL WHERE thread='smoke'").run();
    actual = await start();
    assert.equal((await request('operations', data)).result.state, 'succeeded');
    assert.equal(fs.readFileSync(path.join(root, 'calls.txt'), 'utf8').match(/_alma\/zcode\/compact/g).length, 1);
    console.log('PASS one dispatch, persistence, ownership, busy & stale preconditions');
})()
    .catch(e => {
        console.error(e, logs);
        process.exitCode = 1;
    })
    .finally(async () => {
        ws?.terminate();
        db?.close();
        await stop();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    });
