/** End-to-end ACP configuration against the installed DSH, never using the regular profile. */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { once } from 'node:events';
const home = mkdtempSync(join(tmpdir(), 'dsh-acp-check-'));
const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(path|systemroot|windir|comspec|pathext|temp|tmp|systemdrive)$/iu.test(k))),
    HOME: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    USERPROFILE: home,
    DSH_HOME: join(home, '.dsh'),
    DEEPSEEK_API_KEY: 'local-interoperability-only',
};
const cli = process.env.ALMA_DSH_BIN ?? join(process.execPath, '../node_modules/@deepseek-ai/dsh/lib/bin.js');
const patch = fileURLToPath(new URL('../electron/dsh-acp.patch.yml', import.meta.url));
const review = fileURLToPath(new URL('../electron/dsh-review.patch.yml', import.meta.url));
const child = spawn(process.execPath, [cli, '--profile', 'acp', '--patch', patch, '--patch', review], {
    env,
    cwd: home,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
});
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const finished = once(child, 'exit');
let seq = 0;
const timer = setTimeout(() => child.kill(), 45000);
child.stderr.on('data', data => {
    if (process.env.ALMA_LAB_DEBUG === '1') console.error(String(data).slice(0, 650));
});
/** Consume notifications while waiting for the matching response. */
async function rpc(method, params) {
    const id = ++seq;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    for (;;) {
        const line = await lines.next();
        assert(!line.done, method + ' agent exited');
        const msg = JSON.parse(line.value);
        if (msg.id !== id || msg.method) continue;
        if (msg.error) throw new Error(method + ' ' + msg.error.code);
        return msg.result;
    }
}
try {
    await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const first = await rpc('session/new', { cwd: home, mcpServers: [] });
    const preset = r => r.configOptions.find(x => x.id === 'permission_preset');
    assert(preset(first), 'Missing DSH permission selector');
    const options = preset(first).options.map(x => x.value);
    assert.deepEqual(options, ['read-only', 'workspace-write', 'danger-full-access', 'auto']);
    console.log('DSH permissions', options);
    const sessionId = first.sessionId;
    for (const value of [...options, 'read-only']) {
        const changed = await rpc('session/set_config_option', { sessionId, configId: 'permission_preset', value });
        assert.equal(preset(changed).currentValue, value);
        assert(changed.configOptions.some(x => x.id === 'model'));
    }
    const second = await rpc('session/new', { cwd: home, mcpServers: [] });
    assert.equal(preset(second).currentValue, 'workspace-write');
    await assert.rejects(rpc('session/set_config_option', { sessionId, configId: 'permission_preset', value: 'invalid' }));
    console.log('PASS DSH settings and session isolation');
} finally {
    clearTimeout(timer);
    child.stdin.end();
    const limit = setTimeout(() => child.kill(), 5000);
    await finished;
    clearTimeout(limit);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
