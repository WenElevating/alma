import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isZcodeAcpThread, resolveZcodeCliEntry, runZcodeNativeCompact, ZCODE_NATIVE_COMPACT_TIMEOUT_MS } from './zcode-native-compact';

describe('runZcodeNativeCompact', () => {
    it.each(['node', 'go', 'temp'])('keeps a %s bridge timeout after dispatch uncertain', async source => {
        const failure = { ok: false, code: 'failed', error: 'session/compact timed out' };
        const out = await runZcodeNativeCompact({ threadId: 't1', zcodeSessionId: 's', cwd: '/tmp/ws' }, {
            nodeExt: async () => source === 'node' ? failure : undefined,
            goExt: async () => source === 'go' ? { found: true, result: failure } : undefined,
            resolveZcodeEntry: () => __filename,
            tempCompact: async () => ({ attempted: true, ok: false, code: failure.code, message: failure.error }),
        });
        expect(out).toMatchObject({ attempted: true, ok: false, code: 'outcome_unknown' });
    });

    it.each([{}, { found: true }, { found: true, result: {} }, { ok: true, state: 'failed' }])('does not repeat an ambiguous dispatch %j', async raw => {
        let retries = 0;
        const out = await runZcodeNativeCompact({ threadId: 't1' }, {
            nodeExt: async () => raw,
            goExt: async () => { retries++; return { ok: true }; },
        });
        expect(retries).toBe(0);
        expect(out).toMatchObject({ attempted: true, ok: false, code: 'outcome_unknown' });
    });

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

    it('never starts a temp bridge to steal a session already accepted by a live bridge (even on timeout/failure)', async () => {
        let tempCalled = false;
        const out = await runZcodeNativeCompact(
            { threadId: 't1', zcodeSessionId: 'sess_z', cwd: '/tmp/ws' },
            {
                goExt: async () => {
                    throw new Error('context deadline exceeded');
                },
                tempCompact: async () => {
                    tempCalled = true;
                    return { attempted: true, ok: true };
                },
            }
        );
        expect(out.ok).toBe(false);
        expect(out.attempted).toBe(true);
        expect(tempCalled).toBe(false);
    });

    it('unwraps Go ServeNode {found, result} envelope and passes sessionId when provided', async () => {
        const seen: Record<string, unknown>[] = [];
        const out = await runZcodeNativeCompact(
            { threadId: 't1', zcodeSessionId: 'sess_abc' },
            {
                goExt: async (_tid, _m, params) => {
                    seen.push(params);
                    return { found: true, result: { ok: true, state: 'compacted', preTokens: 200_000, postTokens: 25_000 } };
                },
            }
        );
        expect(out.ok).toBe(true);
        expect(out.postTokens).toBe(25_000);
        expect(seen[0]?.sessionId).toBe('sess_abc');
    });

    it('falls back to temp bridge when live bridges report found:false (no session held)', async () => {
        let tempEnv: Record<string, string> | undefined;
        const out = await runZcodeNativeCompact(
            { threadId: 't1', zcodeSessionId: 'sess_z', cwd: '/tmp/ws' },
            {
                goExt: async () => ({ found: false }),
                nodeExt: async () => undefined,
                resolveZcodeEntry: () => __filename,
                env: { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: '/tmp/cfg.json' },
                tempCompact: async opts => {
                    tempEnv = opts.env;
                    return { attempted: true, ok: true, state: 'compacted', preTokens: 100, postTokens: 50 };
                },
            }
        );
        expect(out.ok).toBe(true);
        expect(tempEnv?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE).toBe('/tmp/cfg.json');
    });
});

describe('a live bridge that never answers', () => {
    it('is given up on after the one compaction timeout, as a failure, without a second bridge on the same session', async () => {
        let tempCalled = false;
        const out = await runZcodeNativeCompact(
            { threadId: 't1', zcodeSessionId: 'sess_z', cwd: '/tmp/ws' },
            {
                nodeExt: () => new Promise(() => {}),
                goExt: () => new Promise(() => {}),
                tempCompact: async () => {
                    tempCalled = true;
                    return { attempted: true, ok: true };
                },
            },
            20
        );
        expect(out).toMatchObject({ attempted: true, ok: false, state: 'failed', code: 'timeout' });
        expect(tempCalled).toBe(false);
    });

    it('hands the temporary bridge the same timeout', async () => {
        let seen: number | undefined;
        await runZcodeNativeCompact(
            { threadId: 't1', zcodeSessionId: 'sess_z', cwd: '/tmp/ws' },
            {
                goExt: async () => ({ found: false }),
                resolveZcodeEntry: () => __filename,
                tempCompact: async opts => {
                    seen = opts.timeoutMs;
                    return { attempted: true, ok: true };
                },
            },
            1234
        );
        expect(seen).toBe(1234);
        expect(ZCODE_NATIVE_COMPACT_TIMEOUT_MS).toBe(10 * 60_000);
    });
});

describe('which threads compact in ZCode', () => {
    it('is decided by the model or by the binding the thread saved', () => {
        expect(isZcodeAcpThread({ model: 'zcode-acp:official-bigmodel-coding-plan:GLM-5.4' })).toBe(true);
        expect(isZcodeAcpThread({ model: 'openai:gpt-5', metadata: { agentBinding: { providerId: 'zcode-acp' } } })).toBe(true);
        expect(isZcodeAcpThread({ model: 'openai:gpt-5', metadata: { agentBinding: { providerId: 'claude-code-acp' } } })).toBe(false);
        expect(isZcodeAcpThread({ model: null })).toBe(false);
        expect(isZcodeAcpThread(undefined)).toBe(false);
    });
});

describe('the ZCode CLI entry', () => {
    it("is the provider's ZCODE_BIN, else the standard install, never a developer's own path", () => {
        const empty = mkdtempSync(path.join(os.tmpdir(), 'alma-zcode-entry-'));
        expect(resolveZcodeCliEntry({ ZCODE_BIN: __filename })).toBe(__filename);
        expect(resolveZcodeCliEntry({ LOCALAPPDATA: empty })).toBeUndefined();
        expect(resolveZcodeCliEntry({ ZCODE_BIN: path.join(empty, 'missing.cjs'), LOCALAPPDATA: empty })).toBeUndefined();
    });
});
function assert(cond: boolean): void {
    if (!cond) throw new Error('assertion failed');
}
