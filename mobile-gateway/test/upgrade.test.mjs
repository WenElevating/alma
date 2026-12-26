import process from 'node:process';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startFakeAlma } from './alma/fake-alma.ts';
import { startLab, dist } from '../scripts/lab.mjs';

/** The same device, TLS identity, session and command must survive a crash and a binary rollback. */
test('keep a mobile.v1 pairing and deduplicate a received command across CLI restarts', { timeout: 90_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'alma-upgrade-'));
    const fake = await startFakeAlma();
    const old = process.env.ALMA_GATEWAY_PREVIOUS_DIR || dist;
    let host;
    t.after(async () => {
        await host?.stop();
        await fake.close();
        await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    host = await startLab(dir, fake.baseUrl, old);
    const { access_token: token, device_id } = await host.pair('ws-1');
    const hello = { supported_protocols: [{ major: 1, minor: 37 }] };
    const first = await host.rpc('hello', token, hello);
    assert.equal(first.minor, 37);
    const { fingerprint, tlsPort } = host;
    const session = await host.rpc('create', token, { command_id: 'first', workspace_id: 'ws-1' });
    const session_id = session.result.session_id;
    const message = { session_id, command_id: 'once', text: 'regression', mode: 'queue' };
    const receipt = await host.rpc('prompt', token, message);
    assert.equal(receipt.state, 'accepted');
    await host.stop(true);
    for (const [index, build] of [dist, old].entries()) {
        host = await startLab(dir, fake.baseUrl, build);
        assert.equal(host.tlsPort, tlsPort);
        assert.equal(host.fingerprint, fingerprint);
        assert.equal((await host.rpc('hello', token, hello)).minor, 37);
        assert.equal((await host.rpc('settings', token, { session_id })).permission_preset, 'workspace-write');
        assert.equal((await host.rpc('prompt', token, message)).state, 'accepted');
        assert.equal(fake.threadReceived.filter(frame => frame.type === 'generate_response').length, 1);
        const history = await host.rpc('history', token, { session_id, limit: 30 });
        assert.ok(history.records.some(event => event.event_type === 'user/message'));
        assert.ok((await host.send('/panel/session', token)).status >= 400);
        assert.equal((await host.send('/panel/index.js', null, undefined, true)).status, 200);
        assert.equal((await host.send('/dsh-remote/updates/android/stable/manifest.json', null)).status, 401);
        await assert.rejects(host.rpc('ownerWorkspaces', token));
        if (index === 0) await host.stop();
    }
    await host.admin('revokeDevice', { device_id });
    await assert.rejects(host.rpc('hello', token, hello));
});
