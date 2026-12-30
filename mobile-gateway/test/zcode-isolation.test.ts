import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareZcodeIsolation, resolveZcodeSessionDatabase, ZCODE_ISOLATED_PLUGINS } from '../src/integrations/zcode/isolation.ts';

function writeFile(path: string, text: string): void {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text, 'utf8');
}

function makeRealHome(root: string): string {
    const realHome = join(root, 'real-home');
    writeFile(
        join(realHome, '.zcode/cli/config.json'),
        JSON.stringify({
            mcp: { servers: { demo: { type: 'stdio', command: 'demo' } } },
            ui: { locale: 'zh-CN' },
            storage: { sessionDbPath: '~/custom/db.sqlite' },
            plugins: {
                enabledPlugins: {
                    'android-emulator@zcode-plugins-official': true,
                    'custom@market': true,
                },
                suppressedBuiltins: ['keep-me@market'],
            },
        })
    );
    writeFile(join(realHome, '.zcode/cli/agents/sess_1/agent_1/metadata.json'), '{"agentId":"agent_1"}');
    writeFile(join(realHome, '.zcode/cli/plugins/cache/zcode-plugins-official/documents/0.2.10/.zcode-plugin/plugin.json'), '{"name":"documents"}');
    writeFile(join(realHome, '.zcode/skills/my-skill/SKILL.md'), '# skill');
    writeFile(join(realHome, '.agents/skills/global-skill/SKILL.md'), '# global');
    writeFile(join(realHome, '.zcode/v2/provider_config.json'), '{"providers":[]}');
    return realHome;
}

test('offline checks resolve the same database without preparing or writing an isolated home', t => {
    const root = mkdtempSync(join(tmpdir(), 'alma-zcode-read-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const realHome = makeRealHome(root);
    const homeDir = join(root, 'should-not-exist');
    const env = { ZCODE_SESSION_DB_PATH: join(root, 'override.sqlite') };
    assert.equal(resolveZcodeSessionDatabase({ env, realHome, homeDir }), join(realHome, 'custom', 'db.sqlite'));
    assert.equal(resolveZcodeSessionDatabase({ env: { ...env, ALMA_ZCODE_ISOLATE: '0' }, realHome }), env.ZCODE_SESSION_DB_PATH);
    const config = join(realHome, '.zcode/cli/config.json');
    writeFile(config, JSON.stringify({ storage: { dir: 'project' } }));
    assert.equal(resolveZcodeSessionDatabase({ env, realHome, cwd: root }), join(root, 'project/cli/db/db.sqlite'));
    writeFile(config, 'broken');
    assert.equal(resolveZcodeSessionDatabase({ env, realHome, homeDir }), undefined);
    assert.equal(existsSync(homeDir), false);
    assert.equal(readFileSync(config, 'utf8'), 'broken');
});

test('isolation home keeps user config, suppresses heavy plugins and shares session data', () => {
    const root = mkdtempSync(join(tmpdir(), 'alma-zcode-iso-'));
    try {
        const realHome = makeRealHome(root);
        const isoHome = join(root, 'iso-home');
        const realConfigBefore = readFileSync(join(realHome, '.zcode/cli/config.json'), 'utf8');
        const iso = prepareZcodeIsolation({ realHome, homeDir: isoHome, env: {}, platform: process.platform });
        assert.ok(iso !== null);
        assert.equal(iso.home, isoHome);
        assert.equal(iso.env.USERPROFILE, isoHome);
        assert.equal(iso.env.HOME, isoHome);
        assert.equal(iso.env.ZCODE_DATA_BASE_DIR, realHome);
        assert.equal(iso.env.ZCODE_STORAGE_DIR, join(isoHome, '.zcode'));
        assert.equal(iso.env.ZCODE_SESSION_DB_PATH, join(realHome, 'custom', 'db.sqlite'));

        const config = JSON.parse(readFileSync(iso.configPath, 'utf8')) as {
            storage: { dir: string; sessionDbPath: string };
            mcp: unknown;
            ui: { locale: string };
            plugins: { suppressedBuiltins: string[]; enabledPlugins: Record<string, boolean> };
        };
        const slash = (value: string) => value.replace(/\\/g, '/');
        assert.equal(config.storage.dir, slash(join(isoHome, '.zcode')));
        assert.equal(config.storage.sessionDbPath, slash(join(realHome, 'custom', 'db.sqlite')));
        assert.deepEqual(config.mcp, { servers: { demo: { type: 'stdio', command: 'demo' } } });
        assert.equal(config.ui.locale, 'zh-CN');
        for (const id of ZCODE_ISOLATED_PLUGINS) {
            assert.ok(config.plugins.suppressedBuiltins.includes(id), `suppressed ${id}`);
            assert.equal(config.plugins.enabledPlugins[id], false);
        }
        assert.ok(config.plugins.suppressedBuiltins.includes('keep-me@market'));
        assert.equal(config.plugins.enabledPlugins['custom@market'], true);

        // 真实配置不被改写。
        assert.equal(readFileSync(join(realHome, '.zcode/cli/config.json'), 'utf8'), realConfigBefore);

        // 共享目录是链接，插件缓存不链接。
        for (const [link, target] of [
            [join(isoHome, '.zcode/cli/agents'), join(realHome, '.zcode/cli/agents')],
            [join(isoHome, '.zcode/skills'), join(realHome, '.zcode/skills')],
            [join(isoHome, '.agents'), join(realHome, '.agents')],
            [join(isoHome, '.zcode/v2'), join(realHome, '.zcode/v2')],
        ] as const) {
            assert.equal(lstatSync(link).isSymbolicLink(), true, `link ${link}`);
            assert.ok(existsSync(target));
        }
        assert.equal(readFileSync(join(isoHome, '.zcode/cli/agents/sess_1/agent_1/metadata.json'), 'utf8'), '{"agentId":"agent_1"}');
        assert.equal(existsSync(join(isoHome, '.zcode/cli/plugins')), false);

        // 幂等：重复准备不改配置内容，也不破坏链接。
        const before = readFileSync(iso.configPath, 'utf8');
        const again = prepareZcodeIsolation({ realHome, homeDir: isoHome, env: {}, platform: process.platform });
        assert.ok(again !== null);
        assert.equal(readFileSync(iso.configPath, 'utf8'), before);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('isolation can be disabled with ALMA_ZCODE_ISOLATE=0', () => {
    const root = mkdtempSync(join(tmpdir(), 'alma-zcode-iso-'));
    try {
        const realHome = makeRealHome(root);
        const isoHome = join(root, 'iso-home');
        const iso = prepareZcodeIsolation({
            realHome,
            homeDir: isoHome,
            env: { ALMA_ZCODE_ISOLATE: '0' },
            platform: process.platform,
        });
        assert.equal(iso, null);
        assert.equal(existsSync(isoHome), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('existing real directory in the isolated home is never clobbered', () => {
    const root = mkdtempSync(join(tmpdir(), 'alma-zcode-iso-'));
    try {
        const realHome = makeRealHome(root);
        const isoHome = join(root, 'iso-home');
        writeFile(join(isoHome, '.zcode/cli/agents/local/keep.txt'), 'keep');
        const iso = prepareZcodeIsolation({ realHome, homeDir: isoHome, env: {}, platform: process.platform });
        assert.ok(iso !== null);
        assert.equal(lstatSync(join(isoHome, '.zcode/cli/agents')).isSymbolicLink(), false);
        assert.equal(readFileSync(join(isoHome, '.zcode/cli/agents/local/keep.txt'), 'utf8'), 'keep');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
