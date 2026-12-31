import { expect, it, vi } from 'vitest';
import { fatalProviderError } from './retry-classify';
import { toPublicGenerationError, isTokenLimitError } from './generation-error';

it('turns the nested ZCode 1308 into the existing timed usage-limit event without compacting', () => {
    vi.useFakeTimers();
    try {
        vi.setSystemTime(new Date('2026-12-30T15:56:22Z'));
        const message = '[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-31 02:22:46 重置。][id]';
        for (const error of [{ code: -32603, message }, new Error(JSON.stringify({ code: -32603, message }))]) {
            expect(fatalProviderError(error)).toBe('usage-limit');
            expect(isTokenLimitError(error)).toBe(false);
            expect(toPublicGenerationError(error)).toMatchObject({
                type: 'usage_limit',
                code: 'quota_exceeded',
                retryable: false,
                resetAt: '2026-12-30T18:22:46.000Z',
            });
        }
        expect(toPublicGenerationError(new Error(message.replace('12-31', '02-31'))).resetAt).toBeUndefined();
        expect(toPublicGenerationError(new Error(message.replace('12-31', '12-29'))).resetAt).toBeUndefined();
        expect(toPublicGenerationError(new Error('[1308] tool failed')).type).toBeUndefined();
    } finally {
        vi.useRealTimers();
    }
});
