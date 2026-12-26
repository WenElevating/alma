import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DENIED_KEYS, isDeniedKey, placeholder, redactError, redactMap, redactText } from '../src/diagnostics/redact.ts';

test('键名黑名单整值替换，保留键名形状', () => {
    const prompt = '帮我把这个仓库的许可证换成 MIT';
    const result = redactMap({
        authorization: 'Bearer abc.def',
        refresh_secret: 's3cr3t',
        prompt,
        token_count: 12,
        method: 'settings',
    });
    assert.equal(result.authorization, '«redacted:14»');
    assert.equal(result.refresh_secret, '«redacted:6»');
    assert.equal(result.prompt, `«redacted:${prompt.length}»`);
    assert.equal(result.method, 'settings');
    assert.equal(result.token_count, 12, '名字带 token 但值是计数，不该被吞');
});

test('键名匹配大小写不敏感，黑名单与 dart 侧同名', () => {
    const result = redactMap({ Authorization: 'x', API_KEY: 'y' });
    assert.equal(result.Authorization, '«redacted:1»');
    assert.equal(result.API_KEY, '«redacted:1»');
    for (const key of ['authorization', 'refresh_secret', 'challenge', 'prompt', 'text', 'content', 'body', 'message', 'credential']) {
        assert.equal(DENIED_KEYS.has(key), true, `${key} 应该在黑名单里`);
        assert.equal(isDeniedKey(key.toUpperCase()), true);
    }
});

test('值模式拦 Bearer、sk- 与超长 base64', () => {
    assert.match(redactText('header Bearer eyJhbGciOi.eyJzdWIi.sig'), /«redacted»/);
    assert.match(redactText('provider sk-abcdefgh12345678'), /«redacted»/);
    assert.match(redactText('x' + 'A'.repeat(80)), /«redacted»/);
    assert.equal(redactText('普通日志 200ms'), '普通日志 200ms');
});

test('嵌套结构与循环引用：递归脱敏且有深度上限', () => {
    const result = redactMap({ items: [{ token: 'abc' }, { deep: { secret: 'x' } }] });
    assert.equal((result.items as Array<Record<string, unknown>>)[0].token, '«redacted:3»');
    assert.equal(((result.items as Array<Record<string, unknown>>)[1].deep as Record<string, unknown>).secret, '«redacted:1»');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.match(JSON.stringify(redactMap(cyclic)), /«depth»/);
});

test('异常快照：类型、脱敏描述、错误码与截断堆栈', () => {
    const failure = redactError(Object.assign(new Error('failed with Bearer abc.def'), { code: 'INVALID_REQUEST' }), 64);
    assert.equal(failure.name, 'Error');
    assert.equal(failure.code, 'INVALID_REQUEST');
    assert.equal(failure.message.includes('abc.def'), false);
    const deep = redactError(new Error('x'), 64);
    assert.equal(deep.stack === undefined || deep.stack.length <= 64, true);
    assert.equal(redactError('plain string', 64).message, 'plain string');
});

test('占位符形状与 dart 侧一致', () => {
    assert.equal(placeholder('abcdef'), '«redacted:6»');
    assert.equal(placeholder(42), '«redacted»');
    assert.equal(placeholder({ a: 1 }), '«redacted»');
});
