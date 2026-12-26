import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ATTACHMENT_IMAGE_CAPABILITY, SESSION_ATTACHMENT_IMAGE_CAPABILITY, WIRE_MINOR, capabilities, capabilitiesFor, negotiate } from '../src/index.ts';

/** 验证所有仍能协商的旧档位都不会宣告已停用的无会话归属图片能力。 */
test('legacy attachment capability is retired at every supported minor', () => {
    for (let minor = 0; minor <= 21; minor += 1) {
        assert.equal(capabilitiesFor(minor).includes(ATTACHMENT_IMAGE_CAPABILITY), false, `minor ${minor}`);
    }
    assert.equal(new Set<string>(capabilities).has(ATTACHMENT_IMAGE_CAPABILITY), false);
});

/** 验证会话图片能力只在 minor 21 引入，旧客户端不会误用新的授权路由。 */
test('session attachment images require minor 21', () => {
    for (let minor = 0; minor < 21; minor += 1) {
        assert.equal(capabilitiesFor(minor).includes(SESSION_ATTACHMENT_IMAGE_CAPABILITY), false, `minor ${minor}`);
    }
    assert.deepEqual([...capabilitiesFor(21)], [...capabilitiesFor(20), SESSION_ATTACHMENT_IMAGE_CAPABILITY]);
    assert.deepEqual([...capabilities], [...capabilitiesFor(WIRE_MINOR)]);
    assert.deepEqual(negotiate([{ major: 1, minor: 20 }]), { major: 1, minor: 20 });
    assert.deepEqual(negotiate([{ major: 1, minor: 21 }]), { major: 1, minor: 21 });
    assert.deepEqual(negotiate([{ major: 1, minor: 99 }]), { major: 1, minor: 37 });
});

/** 验证 Dart 使用的共享 hello 向量与 TypeScript 的实际能力清单一致。 */
test('shared Dart hello fixture matches the negotiated minor 21 contract', () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/remote-contract.json', import.meta.url), 'utf8'));
    const hello = fixture.hello.negotiated_minor21;
    assert.deepEqual(negotiate([{ major: hello.major, minor: hello.minor }]), { major: 1, minor: 21 });
    assert.deepEqual(hello.capabilities, [...capabilitiesFor(21)]);
});
