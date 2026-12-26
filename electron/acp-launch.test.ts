import { afterEach, expect, it, vi } from 'vitest';
import { resolveZcodeAcpScript, resolveAcpLaunch } from './acp-launch';

afterEach(() => vi.unstubAllEnvs());

it('keeps development ACP overrides out of a native bundle', () => {
    vi.stubEnv('ALMA_ZCODE_ACP', process.execPath);
    vi.stubEnv('ALMA_NATIVE_BUNDLE', '0');
    expect(resolveZcodeAcpScript()).toBe(process.execPath);
    vi.stubEnv('ALMA_NATIVE_BUNDLE', '1');
    expect(resolveZcodeAcpScript()).not.toBe(process.execPath);
    if (!resolveZcodeAcpScript()) {
        expect(() => resolveAcpLaunch('zcode-acp')).toThrow(/Bundled ZCode ACP/);
    }
});
