import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import test from 'node:test';
import { AlmaHttpClient } from '../src/integrations/alma/client/http.ts';
import { AlmaWorkspaces } from '../src/integrations/alma/gateway/workspaces.ts';

test('local drives, breadcrumbs, hidden names and directory registration preserve the selected folder', async t => {
    const root = await mkdtemp(join(tmpdir(), 'alma-目录 '));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const project = join(root, '中文 项目');
    const link = join(root, 'link');
    const hidden = join(root, '.cache');
    await mkdir(hidden);
    await symlink(hidden, link, 'junction');
    await writeFile(join(root, 'file'), '');
    let registrations = 0;
    const client = new AlmaHttpClient({
        baseUrl: 'http://localhost',
        fetchImpl: async (input, init) => {
            const url = new URL(String(input));
            const body = JSON.parse(String(init?.body ?? '{}'));
            if (url.pathname === '/api/fs/browse') {
                assert.equal(url.searchParams.get('path'), root);
                assert.equal(url.searchParams.get('showHidden'), 'true');
                return Response.json({
                    path: root,
                    home: homedir(),
                    entries: [
                        { name: '.cache', path: hidden },
                        { name: 'link', path: link },
                        { name: 'escape', path: tmpdir() },
                    ],
                    truncated: true,
                });
            }
            if (url.pathname === '/api/fs/mkdir') {
                assert.deepEqual(body, { parent: root, name: '中文 项目' });
                await mkdir(project);
                return Response.json({ path: project }, { status: 201 });
            }
            assert.equal(url.pathname, '/api/workspaces');
            assert.equal(body.path, project);
            const row = { id: 'workspace-id', name: '中文 项目', path: project };
            return ++registrations === 1 ? Response.json(row, { status: 201 }) : Response.json({ workspace: row }, { status: 409 });
        },
    });
    const ws = new AlmaWorkspaces(client);
    const roots = await ws.roots();
    assert.ok(roots.roots.some(r => r.path === parse(root).root));
    assert.ok(roots.roots.every(r => !r.path.startsWith('//')));
    const view = await ws.list(root, true);
    assert.equal(view.crumbs.at(-1)?.path, root);
    assert.equal(view.crumbs[0]?.path, parse(root).root);
    assert.equal(view.truncated, true);
    assert.deepEqual(view.entries, [{ name: '.cache', path: hidden }]);
    assert.equal((await ws.mkdir(root, '中文 项目')).path, project);
    assert.deepEqual(await ws.adoptPath(project), { workspace_id: 'workspace-id', path: project, title: '中文 项目', created: true });
    assert.equal((await ws.adoptPath(project)).created, false);
    for (const path of [link, join(root, 'file'), root + '/../', 'relative', '//host/share', '\\\\wsl$\\Linux', 'This PC']) {
        await assert.rejects(ws.adoptPath(path));
        await assert.rejects(ws.list(path, false));
    }
    assert.equal(registrations, 2);
});

test('restricted deployments keep root, breadcrumbs and direct registration inside the home directory', async () => {
    const client = new AlmaHttpClient({
        baseUrl: 'http://localhost',
        fetchImpl: async () => Response.json({ path: homedir(), home: homedir(), entries: [] }),
    });
    const ws = new AlmaWorkspaces(client, { workspaceBrowseScope: 'home' });
    assert.deepEqual(
        (await ws.roots()).roots.map(r => r.path),
        [homedir()]
    );
    assert.deepEqual(
        (await ws.list(homedir(), false)).crumbs.map(c => c.path),
        [homedir()]
    );
    await assert.rejects(ws.adoptPath(parse(homedir()).root), { code: 'WORKSPACE_PATH_FORBIDDEN' });
    await assert.rejects(ws.mkdir(parse(homedir()).root, 'test'), { code: 'WORKSPACE_PATH_FORBIDDEN' });
});
