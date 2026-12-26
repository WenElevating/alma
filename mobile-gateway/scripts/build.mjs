import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { build } from 'esbuild';
import { checkedSource, digest, root } from './boundary.mjs';
import { WIRE_MINOR } from '../protocol/src/handshake.ts';

const source = await checkedSource(process.argv.includes('--check'));
if (WIRE_MINOR !== 37) throw new Error('Review the packaged mobile.v1 compatibility pin');
if (process.argv.includes('--check')) {
    console.log('Gateway dependency boundary OK', source);
    process.exit(0);
}
const dist = join(root, 'dist');
const pkg = JSON.parse(await readFile(join(root, 'package.json')));
const notice = '/*! ' + (await readFile(join(root, 'LICENSE'), 'utf8')).trim() + ' */';
const runtime = '24.11.1';
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
const lock = digest(await readFile(join(root, '../pnpm-lock.yaml')));
const checksums = {};

/** Publish whole files only. The manifest is written last and its digest is passed directly to almapack. */
async function output(name, bytes) {
    const path = join(dist, name);
    await mkdir(dirname(path), { recursive: true });
    const temporary = path + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, bytes, { flag: 'wx' });
    await rename(temporary, path);
    return digest(bytes);
}

/** Each child can run outside the checkout, with only the bundled Node runtime. */
async function bundle(entryPoints, browser = false) {
    const result = await build({
        absWorkingDir: root,
        entryPoints,
        outdir: 'dist/lib',
        format: 'esm',
        platform: browser ? 'browser' : 'node',
        target: browser ? 'es2022' : 'node24.9',
        bundle: true,
        metafile: true,
        write: false,
        legalComments: 'inline',
        jsx: 'automatic',
        banner: {
            js: notice + (browser ? '' : "\nimport { createRequire as gatewayRequire } from 'node:module'; const require = gatewayRequire(import.meta.url);"),
        },
        define: browser
            ? { 'process.env.NODE_ENV': '"production"' }
            : {
                  'process.env.WS_NO_BUFFER_UTIL': 'true',
                  'process.env.WS_NO_UTF_8_VALIDATE': 'true',
              },
    });
    for (const file of Object.values(result.metafile.outputs)) {
        for (const item of file.imports) {
            if (!isBuiltin(item.path) || browser) throw new Error('Unbundled gateway dependency: ' + item.path);
        }
    }
    for (const file of result.outputFiles) {
        const name = relative(dist, file.path).split(sep).join('/');
        checksums[name] = await output(name, file.contents);
    }
}

await bundle({
    'alma-host': 'src/alma-host.ts',
    'zcode-acp': 'src/zcode-acp.ts',
    'timeline-cache-worker': 'src/timeline/timeline-cache-worker.ts',
});
await bundle({ 'panel/index': 'src/client-panel/index.tsx' }, true);
checksums['package.json'] = await output('package.json', JSON.stringify(pkg));
const manifest = {
    schema: 'alma-mobile-gateway/v1',
    host: 'alma',
    version: pkg.version,
    node: runtime,
    protocol: { major: 1, minor: WIRE_MINOR },
    revision,
    source,
    lock,
    checksums: await output('checksums.json', JSON.stringify(checksums, null, 2)),
};
const sha256 = await output('manifest.json', JSON.stringify(manifest, null, 2));
console.log(JSON.stringify({ dir: dist, version: pkg.version, sha256 }));
