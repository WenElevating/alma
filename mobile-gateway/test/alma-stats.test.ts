/**
 * Alma 上下文用量 → 手机统计块的纯映射测试。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { toWireStats } from '../src/integrations/alma/mapping/session.ts';

test('用量百分比缺失但总数非零时按 used/window 推导', () => {
    assert.deepEqual(
        toWireStats({
            usagePercent: 0,
            totalTokens: 139440,
            contextWindow: 475000,
            lastUsage: {
                inputTokens: 122257,
                outputTokens: 17183,
                cachedInputTokens: 118623,
                tokensPerSecond: 28.37,
                timeToFirstTokenMs: 6132,
                streamingDurationMs: 605755,
            },
        }),
        {
            context: { used: 139440, window: 475000, percent: 29.4 },
            speed: { tok_per_second: 28, decode_ms: 605755, decode_tokens: 17183 },
            tokens: { uncached_input: 3634, cache_read: 118623, cache_write: 0, output: 17183 },
            time: { llm_ms: 605755, ttft_ms: 6132, ttft_steps: 1 },
        }
    );
});

test('没有最近一轮用量时仍输出上下文，不编造速度与 token', () => {
    assert.deepEqual(toWireStats({ usagePercent: 12.5, totalTokens: 16000, contextWindow: 128000 }), {
        context: { used: 16000, window: 128000, percent: 12.5 },
    });
});

test('窗口无效且没有最近一轮用量时整块省略', () => {
    assert.equal(toWireStats({ usagePercent: 0, totalTokens: 0, contextWindow: 0 }), undefined);
});
