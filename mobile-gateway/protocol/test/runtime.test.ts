import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { capabilitiesFor, negotiate } from '../src/index.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/runtime-v37.json', import.meta.url), 'utf8'));
const definitions = JSON.parse(readFileSync(new URL('../schema/mobile.v1.schema.json', import.meta.url), 'utf8')).$defs;

/** 旧客户端协商结果不变，37 才可以协商三个独立的状态能力。 */
test('minor 37 adds the optional gateway capabilities without changing 36', () => {
    assert.deepEqual(negotiate([{ major: 1, minor: 37 }]), { major: 1, minor: 37 });
    assert.deepEqual(capabilitiesFor(37), [...capabilitiesFor(36), ...fixture.hello.capabilities]);
    for (const capability of fixture.hello.capabilities) {
        assert.equal(capabilitiesFor(36).includes(capability), false);
    }
});

/** Flutter 和 TypeScript 读取同一组真实 JSON 值，防止字段和枚举漂移。 */
test('runtime fixtures match the declared protocol schema', () => {
    assert.ok(definitions.hostRuntimeStatus.enum.includes(fixture.hello.host_runtime_status));
    assert.ok(definitions.approvalPolicyState.properties.source.enum.includes(fixture.settings.approval_policy_state.source));
    assert.deepEqual(
        definitions.promptDelivery.enum,
        fixture.receipts.map(
            /** 取出各个投递阶段，保留测试夹具顺序。 */
            (receipt: { result: { delivery: string } }) => receipt.result.delivery
        )
    );
});
