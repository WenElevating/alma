/**
 * ZCode 官方供应商合并：桌面已启用的官方 Coding Plan 能进入 ACP 使用的个人配置，
 * 不改用户原文件、不重复添加、读不到配置时原样退回。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareOfficialProviderConfig } from '../src/integrations/zcode/provider-config.ts';

function fixture(t: test.TestContext): { dir: string; personal: string; builtin: string } {
    const dir = mkdtempSync(join(tmpdir(), 'alma-zcode-provider-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const personal = join(dir, 'provider_config.json');
    const builtin = join(dir, 'zcode-builtin.json');
    writeFileSync(
        personal,
        JSON.stringify({
            schemaVersion: 1,
            config: {
                providerOrder: ['existing'],
                providerConfigRules: {
                    providerRules: [
                        {
                            providerId: 'existing',
                            providerName: 'Existing',
                            config: { access: { type: 'api-key', apiKey: 'sk-existing' }, personalModelIds: ['m1'], modelOrder: ['m1'] },
                        },
                    ],
                },
                modelConfigRules: {
                    providerModelRules: [{ providerId: 'existing', modelId: 'm1', config: { enabled: true } }],
                },
            },
        })
    );
    writeFileSync(
        builtin,
        JSON.stringify({
            schemaVersion: 1,
            config: {
                providerConfigRules: {
                    templateRules: [
                        {
                            templateId: 'bigmodel-api',
                            templateNameMap: { 'zh-CN': 'BigModel Coding Plan' },
                            config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash'] },
                        },
                    ],
                },
            },
        })
    );
    writeFileSync(
        join(dir, 'config.json'),
        JSON.stringify({
            provider: {
                'builtin:bigmodel-coding-plan': {
                    name: 'BigModel - Coding Plan',
                    enabled: true,
                    kind: 'anthropic',
                    options: { apiKey: 'sk-official', baseURL: 'https://open.bigmodel.cn/api/anthropic' },
                    models: { 'GLM-5.3': {} },
                },
                'builtin:zai-coding-plan': {
                    name: 'Z.ai - Coding Plan',
                    enabled: false,
                    kind: 'anthropic',
                    options: { apiKey: 'sk-disabled' },
                },
            },
        })
    );
    return { dir, personal, builtin };
}

test('桌面已启用的官方供应商并入个人配置，供 ZCode ACP 列出官方模型', t => {
    const { dir, personal, builtin } = fixture(t);
    const original = readFileSync(personal, 'utf8');
    const output = prepareOfficialProviderConfig(personal, builtin);
    assert.equal(output, join(dir, '.alma-acp', 'provider_config.json'));
    const merged = JSON.parse(readFileSync(output, 'utf8')) as {
        config: {
            providerOrder: string[];
            providerConfigRules: { providerRules: { providerId: string; templateId?: string; config: Record<string, unknown> }[] };
            modelConfigRules: { providerModelRules: { providerId: string; modelId: string; config: { enabled: boolean } }[] };
        };
    };
    const rules = merged.config.providerConfigRules.providerRules;
    assert.equal(rules[0].providerId, 'existing');
    const official = rules.find(rule => rule.providerId === 'official-bigmodel-coding-plan');
    assert.ok(official);
    assert.equal(official.templateId, 'bigmodel-api');
    assert.deepEqual(official.config.access as { type: string; apiKey: string }, {
        type: 'zhipu-coding-plan-api-key',
        apiKey: 'sk-official',
    });
    assert.deepEqual(official.config.personalModelIds, ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash']);
    assert.deepEqual(official.config.api, { type: 'anthropic-messages', baseUrl: 'https://open.bigmodel.cn/api/anthropic' });
    assert.deepEqual(merged.config.providerOrder, ['official-bigmodel-coding-plan', 'existing']);
    assert.ok(
        merged.config.modelConfigRules.providerModelRules.some(
            rule => rule.providerId === 'official-bigmodel-coding-plan' && rule.modelId === 'GLM-5.4' && rule.config.enabled === true
        )
    );
    assert.ok(!rules.some(rule => rule.providerId.includes('zai')), '未启用的官方供应商不能加入');
    assert.equal(readFileSync(personal, 'utf8'), original, '不能修改用户原个人配置');
});

test('重复准备不重复添加官方供应商，已存在的 Key 也不重复添加', t => {
    const { dir, personal, builtin } = fixture(t);
    const output = prepareOfficialProviderConfig(personal, builtin);
    const first = readFileSync(output, 'utf8');
    assert.equal(prepareOfficialProviderConfig(personal, builtin), output);
    assert.equal(readFileSync(output, 'utf8'), first);
    const merged = JSON.parse(first) as { config: { providerConfigRules: { providerRules: { providerId: string }[] } } };
    assert.equal(merged.config.providerConfigRules.providerRules.filter(rule => rule.providerId === 'official-bigmodel-coding-plan').length, 1);

    const personalWithKey = JSON.parse(readFileSync(personal, 'utf8')) as {
        config: { providerConfigRules: { providerRules: { config: { access?: { apiKey?: string } } }[] } };
    };
    const personalPath = join(dir, 'with-key', 'provider_config.json');
    mkdirSync(join(dir, 'with-key'), { recursive: true });
    personalWithKey.config.providerConfigRules.providerRules[0].config.access = { apiKey: 'sk-official' };
    writeFileSync(personalPath, JSON.stringify(personalWithKey));
    writeFileSync(join(dir, 'with-key', 'config.json'), readFileSync(join(dir, 'config.json')));
    assert.equal(prepareOfficialProviderConfig(personalPath, builtin), personalPath);
});

test('没有旧桌面配置或没有启用的官方 API Key 时保持原个人配置', t => {
    const { dir, personal, builtin } = fixture(t);
    rmSync(join(dir, 'config.json'));
    assert.equal(prepareOfficialProviderConfig(personal, builtin), personal);

    writeFileSync(
        join(dir, 'config.json'),
        JSON.stringify({
            provider: {
                'builtin:bigmodel-coding-plan': { enabled: true, options: { apiKey: '' } },
                'builtin:bigmodel': { enabled: true, options: {} },
            },
        })
    );
    assert.equal(prepareOfficialProviderConfig(personal, builtin), personal);
});

test('个人配置损坏或不存在时原样返回，不影响桥接启动', t => {
    const dir = mkdtempSync(join(tmpdir(), 'alma-zcode-provider-bad-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const missing = join(dir, 'missing.json');
    assert.equal(prepareOfficialProviderConfig(missing), missing);
    writeFileSync(missing, '{bad json');
    assert.equal(prepareOfficialProviderConfig(missing), missing);
});
