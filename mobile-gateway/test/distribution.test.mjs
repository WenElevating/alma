import process from 'node:process';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { readFile, readdir, cp, mkdtemp, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkImport } from '../scripts/boundary.mjs';

test('gateway cannot import sibling workspaces, protocol cannot import the host', () => {
    assert.throws(() => checkImport('src/alma-host.ts', '../../../other/src/index.ts'), /boundary/);
    assert.throws(() => checkImport('protocol/src/index.ts', '../../src/alma-host.ts'), /boundary/);
    assert.throws(() => checkImport('protocol/src/index.ts', 'node:fs'), /boundary/);
    assert.throws(() => checkImport('src/alma-host.ts', '@deepseek-ai/dsh-session'), /boundary/);
});

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('standalone gateway is pinned, complete and importable without the repository', async t => {
    const manifest = JSON.parse(await readFile(join(dist, 'manifest.json')));
    assert.equal(manifest.schema, 'alma-mobile-gateway/v1');
    assert.equal(manifest.host, 'alma');
    assert.equal(manifest.version, JSON.parse(await readFile(join(root, 'package.json'))).version);
    assert.equal(manifest.node, '24.11.1');
    assert.deepEqual(manifest.protocol, { major: 1, minor: 37 });
    assert.equal(manifest.lock, digest(await readFile(join(root, '../pnpm-lock.yaml'))));
    const bytes = await readFile(join(dist, 'checksums.json'));
    assert.equal(digest(bytes), manifest.checksums);
    const files = JSON.parse(bytes);
    for (const path of ['lib/alma-host.js', 'lib/zcode-acp.js', 'lib/panel/index.js', 'lib/timeline-cache-worker.js', 'package.json']) {
        assert.ok(files[path], path);
    }
    const dir = await mkdtemp(join(tmpdir(), 'alma-gateway-dist-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    for (const [path, sha] of Object.entries(files)) {
        assert.match(path, /^(package\.json|lib\/(?:panel\/)?[a-zA-Z0-9_-]+\.js)$/);
        assert.equal(digest(await readFile(join(dist, path))), sha);
        await cp(join(dist, path), join(dir, path));
    }
    assert.deepEqual((await readdir(dir)).sort(), ['lib', 'package.json']);
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./lib/alma-host.js'); await import('./lib/zcode-acp.js')"], {
        cwd: dir,
        windowsHide: true,
        timeout: 15_000,
        env: { ...process.env, ALMA_HOST_RUN: '', ZCODE_ACP_RUN: '', NODE_PATH: '', NODE_OPTIONS: '' },
    });
    assert.equal(result.status, 0, result.stderr?.toString());
});
