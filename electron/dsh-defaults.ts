import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { disposeAcpProvider } from './acp-dispose';
import { buildAcpEnv } from './acp-launch';
import type { ACPSessionConfig } from './acp-session-manager';
import { permissionIds } from './agent-context';

type Launch = Pick<ACPSessionConfig, 'command' | 'args' | 'cwd' | 'apiProviderEnv' | 'agent'>;
type Profile = { model: string; permissionPreset: string; options: string[] };
type Agent = { providerId: string; model: string; dsh: boolean };

/** A desktop selection can override the profile route only when it is enabled on this DSH provider. */
export function selectDshDefault(agents: Agent[], preferred: string | undefined, profile: Profile | null) {
    const providerId = agents.find(agent => agent.dsh)?.providerId;
    if (!providerId || !profile) return null;
    const available = agents.filter(agent => agent.dsh && agent.providerId === providerId);
    const selected = available.find(agent => providerId + ':' + agent.model === preferred) ?? available.find(agent => agent.model === profile.model);
    return selected ? { providerId, model: selected.model, permissionPreset: profile.permissionPreset, options: profile.options } : null;
}

/** Read only identifiers. Provider configuration, environment, and stderr never cross the API. */
function parseProfile(line: string): Profile | null {
    try {
        const { model, permissionPreset, options } = JSON.parse(line);
        if (typeof model !== 'string' || !model || typeof permissionPreset !== 'string' || !Array.isArray(options)) return null;
        const ids = permissionIds(options);
        return ids.includes(permissionPreset) ? { model, permissionPreset, options: ids } : null;
    } catch {
        return null;
    }
}

/** A bounded, single-flight read of the same installed ACP profile used by the desktop. */
export class DshDefaults {
    private cached?: { key: string; expires: number; result: Promise<Profile | null> };
    private cancel?: () => void;

    /** Invalidate changes to the launch, including edits to a configured profile patch. */
    read(config: Launch): Promise<Profile | null> {
        const args = config.agent?.args ?? [];
        const patches = args.filter((_, i) => args[i - 1] === '--patch').map(file => statSync(file, { throwIfNoEntry: false })?.mtimeMs);
        const key = createHash('sha256')
            .update(JSON.stringify([config.command, config.args, config.cwd, config.apiProviderEnv, patches]))
            .digest('hex');
        const cached = this.cached;
        if (cached?.key === key && cached.expires > Date.now()) return cached.result;
        this.close();
        const result = this.probe(config).catch(() => null);
        const entry = { key, result, expires: Date.now() + 60_000 };
        this.cached = entry;
        void result.then(value => {
            if (!value) entry.expires = Date.now() + 2_000;
        });
        return result;
    }

    /** Release the entire launcher tree on shutdown or when a different provider takes over. */
    close() {
        this.cached = undefined;
        this.cancel?.();
    }

    /** The DSH CLI exits on stdin EOF. Bound both the read and the shutdown of a broken launcher. */
    private probe(config: Launch): Promise<Profile | null> {
        return new Promise(resolve => {
            const child = spawn(config.command, config.args, {
                cwd: config.cwd,
                windowsHide: true,
                stdio: ['pipe', 'pipe', 'ignore'],
                env: { ...process.env, ...buildAcpEnv(config.command, config.apiProviderEnv, config.args), ALMA_DSH_DEFAULTS_ONLY: '1' },
            });
            let output = '';
            let done = false;
            const abort = () => {
                if (done) return;
                child.stdin.end();
                child.stdout.destroy();
                if (child.exitCode === null && child.signalCode === null && child.pid) {
                    disposeAcpProvider({ agentProcess: child }, { immediate: true });
                }
                finish(null);
            };
            const timer = setTimeout(abort, 8_000);
            const finish = (profile: Profile | null) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                if (this.cancel === abort) this.cancel = undefined;
                resolve(profile);
            };
            this.cancel = abort;
            child.stdin.on('error', () => {});
            child.stdout.once('error', abort);
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (chunk: string) => {
                output += chunk;
                if (output.length > 16384) return abort();
                if (output.includes('\n') && !child.stdin.writableEnded) child.stdin.end();
            });
            child.once('error', () => finish(null));
            child.once('close', code => finish(code === 0 ? parseProfile(output) : null));
        });
    }
}
