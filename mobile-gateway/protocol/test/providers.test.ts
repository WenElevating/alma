import assert from 'node:assert/strict';
import test from 'node:test';
import {
    MAX_PROVIDERS,
    PROVIDER_QUOTA_CAPABILITY,
    PROVIDER_CATALOG_CAPABILITY,
    USAGE_OVERVIEW_CAPABILITY,
    WIRE_MINOR,
    capabilities,
    capabilitiesFor,
    negotiate,
    parseProviderDetailRequest,
} from '../src/index.ts';

test('provider capabilities are advertised from minor 36 only', () => {
    assert.equal(WIRE_MINOR, 37);
    // 35 及更老的宿主看不到这两位：手机据此退回旧列表，也不画概览卡。
    assert.equal(capabilitiesFor(35).includes(PROVIDER_CATALOG_CAPABILITY), false);
    assert.equal(capabilitiesFor(35).includes(USAGE_OVERVIEW_CAPABILITY), false);
    assert.equal(capabilitiesFor(36).includes(PROVIDER_CATALOG_CAPABILITY), true);
    assert.equal(capabilitiesFor(36).includes(USAGE_OVERVIEW_CAPABILITY), true);
    assert.equal(capabilities.includes(PROVIDER_CATALOG_CAPABILITY), true);
    // 目录与用量是两条独立的线：只拿到目录的宿主不该被迫宣告用量。
    assert.notEqual(PROVIDER_CATALOG_CAPABILITY, USAGE_OVERVIEW_CAPABILITY);
});

test('negotiation caps at minor 37 for both peers', () => {
    assert.deepEqual(negotiate([{ major: 1, minor: 99 }]), { major: 1, minor: 37 });
    assert.deepEqual(negotiate([{ major: 1, minor: 35 }]), { major: 1, minor: 35 });
});

test('providerDetail request only accepts a well-formed provider id', () => {
    assert.deepEqual(parseProviderDetailRequest({ provider_id: 'shaikey', extra: 1 }), {
        provider_id: 'shaikey',
    });
    assert.throws(() => parseProviderDetailRequest({}), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseProviderDetailRequest({ provider_id: '' }), { code: 'INVALID_REQUEST' });
    assert.throws(() => parseProviderDetailRequest({ provider_id: '../etc/passwd' }), {
        code: 'INVALID_REQUEST',
    });
    assert.throws(() => parseProviderDetailRequest(null), { code: 'INVALID_REQUEST' });
});

test('provider list bound is documented and positive', () => {
    assert.equal(MAX_PROVIDERS, 200);
});

test('额度能力位只占用名字，不在任何协商档位里宣告', () => {
    assert.equal(PROVIDER_QUOTA_CAPABILITY, 'provider-quota');
    // 预留给将来有真实余额来源的宿主；现在宣告它会让手机去画一个查不到的余额。
    assert.equal(new Set<string>(capabilities).has(PROVIDER_QUOTA_CAPABILITY), false);
    assert.equal(capabilitiesFor(36).includes(PROVIDER_QUOTA_CAPABILITY), false);
});
