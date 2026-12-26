import process from 'node:process';
import { Buffer } from 'node:buffer';
// Local QA only. Never use a user's host.db or device credentials in a gateway lab.
import { spawn } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const dist = resolve(import.meta.dirname, '../dist');

/** Start the packaged CLI with a caller-owned temporary profile, not the desktop supervisor. */
export async function startLab(dir, upstream, bundle = dist, feed = join(dir, 'updates')) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(upstream)) throw Error('Expected loopback test server');
    const child = spawn(process.execPath, [join(bundle, 'lib/alma-host.js')], {
        cwd: dir,
        windowsHide: true,
        stdio: 'ignore',
        env: {
            ...process.env,
            ALMA_BASE_URL: upstream,
            ALMA_HOST_DB: join(dir, 'host.db'),
            ALMA_HOST_PORT: '0',
            DSH_REMOTE_LAN_TLS_PORT: '0',
            ALMA_MOBILE_UPDATE_DIR: feed,
            NODE_PATH: '',
            NODE_OPTIONS: '',
        },
    });
    const exited = once(child, 'exit');
    const read = async file => (await readFile(join(dir, file), 'utf8')).trim();
    let base, owner, ca, tlsPort;
    async function stop(crash = false) {
        if (child.exitCode !== null || child.signalCode !== null) return;
        if (crash || !base || !owner) child.kill();
        else {
            const timer = setTimeout(() => child.kill(), 5000);
            try {
                await fetch(base + '/shutdown', {
                    method: 'POST',
                    headers: { authorization: 'Bearer ' + owner },
                    signal: AbortSignal.timeout(3000),
                });
                await exited;
            } finally {
                clearTimeout(timer);
                if (child.exitCode === null && child.signalCode === null) child.kill();
            }
        }
        await exited;
    }
    /** Send a request using only this lab's CA. Never follow redirects with the bearer credential. */
    function send(path, token, body, ownerRoute = false) {
        const headers = { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) };
        const init = { method: body ? 'POST' : 'GET', headers, signal: AbortSignal.timeout(35000) };
        if (!path.startsWith('/') || path.startsWith('//')) throw Error('Only local paths are accepted');
        if (ownerRoute) {
            return fetch(base + path, { ...init, redirect: 'error', body: JSON.stringify(body) }).then(async response => ({
                status: response.status,
                data: Buffer.from(await response.arrayBuffer()),
            }));
        }
        return new Promise((accept, reject) => {
            const req = request({ ...init, hostname: '127.0.0.1', port: tlsPort, path, ca, agent: false }, res => {
                const chunks = [];
                res.on('data', bytes => chunks.push(bytes));
                res.once('error', reject);
                res.once('end', () => accept({ status: res.statusCode, data: Buffer.concat(chunks) }));
            });
            req.once('error', reject);
            req.end(JSON.stringify(body));
        });
    }
    async function rpc(method, token, request = {}, local = false) {
        const wire = 'mobile.v1/' + method;
        const result = await send(
            '/dsh-remote/api/' + wire,
            token,
            {
                type: 'client-request',
                rpcId: randomUUID(),
                method: wire,
                payload: { args: { request } },
            },
            local
        );
        if (result.status !== 200) throw Error(method + ' HTTP ' + result.status);
        const reply = JSON.parse(result.data).result;
        if (!reply?.ok) throw Error(method + ' rejected');
        return reply.value;
    }
    const admin = (method, args) => rpc(method, owner, args, true);
    async function pair(workspace) {
        const { pairing_id, challenge } = await admin('openPairing');
        async function post(step, body) {
            const result = await send('/dsh-remote/pair/' + step, null, body);
            const reply = JSON.parse(result.data);
            if (!reply.ok) throw Error('Pairing failed at ' + step);
            return reply.value;
        }
        const { request_id, claim_secret } = await post('request', { pairing_id, challenge, name: 'Alma QA', fingerprint: 'test' });
        await admin('approvePairing', { request_id, scopes: ['read.session', 'control.session', 'respond.approval'], workspace_ids: [workspace] });
        return post('claim', { request_id, claim_secret });
    }
    try {
        const deadline = Date.now() + 25_000;
        while (Date.now() < deadline) {
            if (child.exitCode !== null) throw Error('Gateway exited during startup');
            try {
                base = 'http://127.0.0.1:' + (await read('host-port'));
                const health = await (await fetch(base + '/health', { signal: AbortSignal.timeout(1200) })).json();
                if (health.tls === 'ready' && health.upstream === 'connected') {
                    owner = await read('owner-token');
                    tlsPort = Number(await read('lan-tls-port'));
                    ca = JSON.parse(await read('tls/lan-ca.json')).certPem;
                    const der = new X509Certificate(ca).raw;
                    return {
                        send,
                        rpc,
                        admin,
                        pair,
                        stop,
                        tlsPort,
                        version: health.version,
                        fingerprint: createHash('sha256').update(der).digest('base64url'),
                        tlsCaDer: der.toString('base64'),
                    };
                }
            } catch (error) {
                if (!['ENOENT', 'ECONNREFUSED'].includes(error.code ?? error.cause?.code)) throw error;
            }
            await delay(100);
        }
        throw Error('Gateway readiness timeout');
    } catch (error) {
        await stop(true);
        throw error;
    }
}
