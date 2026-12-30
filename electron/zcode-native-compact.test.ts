import { describe, expect, it } from 'vitest';
import { runZcodeNativeCompact } from './zcode-native-compact';

describe('runZcodeNativeCompact', () => {
    it('uses the Go live bridge when available and unwraps ok result with tokens', async () => {
        const calls: string[] = [];
        const out = await runZcodeNativeCompact(
            { threadId: 't1', zcodeSessionId: 'sess_z' },
            {
                goExt: async (_tid, method) => {
                    calls.push(method);
                    return { ok: true, state: 'compacted', preTokens: 535_000, postTokens: 150_000, summary: '摘要正文' };
                },
            }
        );
        assert(calls[0] === '_alma/zcode/compact');
        expect(out.ok).toBe(true);
        expect(out.preTokens).toBe(535_000);
        expect(out.postTokens).toBe(150_000);
        expect(out.summary).toBe('摘要正文');
    });

    it('falls back to temp bridge with original ZCode sessionId when no live bridge holds it', async () => {
        let tempCalled = false;
        const out = await runZcodeNativeCompact(
            { threadId: 't1', zcodeSessionId: 'sess_z', cwd: '/tmp/ws' },
            {
                goExt: async () => undefined,
                nodeExt: async () => undefined,
                resolveZcodeEntry: () => __filename,
                tempCompact: async opts => {
                    tempCalled = true;
                    expect(opts.sessionId).toBe('sess_z');
                    return { attempted: true, ok: true, state: 'compacted', preTokens: 400_000, postTokens: 90_000 };
                },
            }
        );
        expect(tempCalled).toBe(true);
        expect(out.ok).toBe(true);
        expect(out.postTokens).toBe(90_000);
    });

    it('passes through busy / skipped outcomes without starting a second compact', async () => {
        let tempCalled = false;
        const out = await runZcodeNativeCompact(
            { threadId: 't1', zcodeSessionId: 'sess_z', cwd: '/tmp/ws' },
            {
                goExt: async () => ({ ok: false, code: 'busy' }),
                tempCompact: async () => {
                    tempCalled = true;
                    return { attempted: true, ok: true };
                },
            }
        );
        expect(out.ok).toBe(false);
        expect(out.code).toBe('busy');
        expect(tempCalled).toBe(false);

        const skipped = await runZcodeNativeCompact(
            { threadId: 't1' },
            {
                nodeExt: async () => ({ ok: true, state: 'skipped' }),
            }
        );
        expect(skipped.ok).toBe(true);
        expect(skipped.state).toBe('skipped');
    });

    it('returns attempted:false when no bridge is available so caller can fall back', async () => {
        const out = await runZcodeNativeCompact({ threadId: 't1' }, {});
        expect(out.attempted).toBe(false);
        expect(out.ok).toBe(false);
    });
});

function assert(cond: boolean): void {
    if (!cond) throw new Error('assertion failed');
}
