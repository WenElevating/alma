/**
 * ZCode 桌面官方供应商 → CLI 个人 provider 配置的合并。
 *
 * ZCode 的 ACP app-server 只读取个人配置（`provider_config.json` + 内置模板），
 * 桌面端登录后的官方账号供应商（如 BigModel Coding Plan）只存在于桌面的
 * `config.json` 并通过 Host 账号快照下发；独立启动的 app-server 拿不到它。
 * 这里把桌面已启用、带 API Key 的官方供应商转成等价的普通个人供应商，写进
 * 个人配置同目录下的 `.alma-acp/provider_config.json`，让 ACP 也能列出和调用
 * 官方模型。ZCode 要求个人配置位于它的数据目录内，所以生成文件放在原配置旁。
 *
 * 不修改用户的 `provider_config.json`；找不到可合并的官方供应商时原样返回。
 *
 * @module dsh-remote/zcode/provider-config
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

type JsonObject = Record<string, unknown>;

interface OfficialMapping {
    templateId: string;
    accessType: 'zhipu-coding-plan-api-key' | 'api-key';
}

/** ZCode 桌面旧配置中官方供应商到内置模板的映射。 */
function officialMapping(providerId: string): OfficialMapping | undefined {
    if (/^builtin:(bigmodel|zai)-(?:coding-plan|start-plan)$/u.test(providerId)) {
        const family = providerId.startsWith('builtin:bigmodel') ? 'bigmodel' : 'zai';
        return { templateId: `${family}-api`, accessType: 'zhipu-coding-plan-api-key' };
    }
    const base = /^builtin:(bigmodel|zai)$/u.exec(providerId);
    if (base !== null) return { templateId: `${base[1]}-standard-api`, accessType: 'api-key' };
    return undefined;
}

function asObject(value: unknown): JsonObject | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function asArray(value: unknown): unknown[] | undefined {
    return Array.isArray(value) ? value : undefined;
}

function readJson(path: string): unknown {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function templateModels(builtin: unknown, templateId: string): string[] {
    const config = asObject(asObject(builtin)?.config);
    const rules = asObject(config?.providerConfigRules);
    const templates = asArray(rules?.templateRules);
    const rule = templates?.map(asObject).find(item => item?.templateId === templateId);
    const ids = asArray(asObject(asObject(rule)?.config)?.builtinModelIds);
    return (ids ?? []).filter((item): item is string => typeof item === 'string' && item !== '');
}

function legacyModels(legacy: unknown): string[] {
    const models = asObject(legacy);
    return Object.keys(models ?? {}).filter(key => key !== '');
}

function legacyBaseUrl(legacy: unknown): string | undefined {
    const options = asObject(asObject(legacy)?.options);
    const baseURL = options?.baseURL;
    return typeof baseURL === 'string' && baseURL.trim() !== '' ? baseURL.trim() : undefined;
}

function slug(providerId: string): string {
    return providerId
        .replace(/^builtin:/u, '')
        .replace(/[^A-Za-z0-9]+/gu, '-')
        .replace(/^-+|-+$/gu, '')
        .toLowerCase();
}

function writeAtomically(path: string, text: string): void {
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, text, 'utf8');
    renameSync(temp, path);
}

/**
 * 合并桌面已启用的官方供应商，返回应交给 ZCode CLI 的个人配置路径。
 *
 * @param personalPath - ZCode 个人 `provider_config.json` 路径。
 * @param builtinPath - ZCode 内置模板配置路径（可选，用它的模型目录）。
 * @returns 合并后的配置路径；没有可合并项或读不到配置时返回原路径。
 */
export function prepareOfficialProviderConfig(personalPath: string, builtinPath?: string): string {
    let personal: JsonObject;
    try {
        personal = asObject(readJson(personalPath)) ?? {};
    } catch {
        return personalPath;
    }
    const legacyPath = join(dirname(personalPath), 'config.json');
    if (!existsSync(legacyPath)) return personalPath;

    let legacy: JsonObject;
    try {
        legacy = asObject(readJson(legacyPath)) ?? {};
    } catch {
        return personalPath;
    }
    const legacyProviders = asObject(legacy.provider);
    if (legacyProviders === undefined) return personalPath;

    let builtin: unknown;
    if (builtinPath !== undefined && existsSync(builtinPath)) {
        try {
            builtin = readJson(builtinPath);
        } catch {
            builtin = undefined;
        }
    }

    const merged = JSON.parse(JSON.stringify(personal)) as JsonObject;
    const config = (asObject(merged.config) ?? (merged.config = {})) as JsonObject;
    const providerConfigRules = (asObject(config.providerConfigRules) ?? (config.providerConfigRules = {})) as JsonObject;
    const providerRules = (asArray(providerConfigRules.providerRules) ?? (providerConfigRules.providerRules = [])) as unknown[];
    const providerOrder = asArray(config.providerOrder);

    const existingIds = new Set(
        providerRules
            .map(asObject)
            .map(rule => rule?.providerId)
            .filter((id): id is string => typeof id === 'string' && id !== '')
    );
    const existingKeys = new Set(
        providerRules
            .map(asObject)
            .map(rule => asObject(asObject(asObject(rule)?.config)?.access)?.apiKey)
            .filter((key): key is string => typeof key === 'string' && key !== '')
    );

    const added: { providerId: string; models: string[]; rule: JsonObject }[] = [];
    for (const [legacyId, raw] of Object.entries(legacyProviders)) {
        const entry = asObject(raw);
        if (entry?.enabled !== true) continue;
        const mapping = officialMapping(legacyId);
        if (mapping === undefined) continue;
        const apiKey = asObject(entry.options)?.apiKey;
        if (typeof apiKey !== 'string' || apiKey.trim() === '') continue;
        if (existingKeys.has(apiKey)) continue;

        const providerId = `official-${slug(legacyId)}`;
        if (existingIds.has(providerId) || existingIds.has(legacyId)) continue;
        const models = templateModels(builtin, mapping.templateId);
        const fallback = legacyModels(entry.models);
        const modelIds = models.length > 0 ? models : fallback;
        const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : providerId;
        const baseURL = legacyBaseUrl(entry);

        added.push({
            providerId,
            models: modelIds,
            rule: {
                providerId,
                templateId: mapping.templateId,
                providerName: name,
                config: {
                    group: 'standard-personal',
                    access: { type: mapping.accessType, apiKey: apiKey.trim() },
                    ...(baseURL === undefined ? {} : { api: { type: 'anthropic-messages', baseUrl: baseURL } }),
                    personalModelIds: modelIds,
                    modelOrder: modelIds,
                },
            },
        });
        existingIds.add(providerId);
        existingKeys.add(apiKey);
    }

    if (added.length === 0) return personalPath;
    for (const item of added) providerRules.push(item.rule);
    if (providerOrder !== undefined) {
        // 官方供应商排在最前：ZCode 用 providerOrder 选默认 current 模型，
        // 否则会停在个人列表第一个（可能是余额不足或临时中转的 Key）。
        const leading = added.map(item => item.providerId).filter(providerId => !providerOrder.includes(providerId));
        if (leading.length > 0) providerOrder.unshift(...leading);
    }
    const modelConfigRules = (asObject(config.modelConfigRules) ?? (config.modelConfigRules = {})) as JsonObject;
    const providerModelRules = (asArray(modelConfigRules.providerModelRules) ?? (modelConfigRules.providerModelRules = [])) as unknown[];
    for (const item of added) {
        for (const modelId of item.models) {
            const exists = providerModelRules.map(asObject).some(rule => rule?.providerId === item.providerId && rule?.modelId === modelId);
            if (!exists) providerModelRules.push({ modelId, config: { enabled: true }, providerId: item.providerId });
        }
    }

    const output = join(dirname(personalPath), '.alma-acp', 'provider_config.json');
    try {
        const text = JSON.stringify(merged, null, 2);
        if (!existsSync(output) || readFileSync(output, 'utf8') !== text) {
            mkdirSync(dirname(output), { recursive: true });
            writeAtomically(output, text);
        }
    } catch {
        return personalPath;
    }
    return output;
}
