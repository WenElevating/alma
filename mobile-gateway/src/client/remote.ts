/**
 * OwnerRemote adapter: turns the mounted Typert namespace into the typed face
 * the store consumes.
 *
 * Two boundaries live here and nowhere else:
 * 1. wire shape — every call is a named-argument object (`{ request }`) matching
 *    the Host method parameter names, and results are validated with the
 *    contract guards before they reach the store;
 * 2. failure shape — transport errors are normalized to a
 *    {@link PairingFailureCode} so the view never prints a raw stack.
 *
 * The transport itself is injected as a {@link PairingGateway}: mounting the
 * Typert contribution, waiting for the `remote.mobile.v1` service and disposing
 * it stay in `client/index.ts`. That keeps this module testable in `node --test`
 * without a browser or a Host.
 *
 * @module dsh-remote/client/remote
 */

import {
    failureCodeOf,
    isDiagnostics,
    isLogEntry,
    isPairedDevice,
    isPairingDescriptor,
    isPendingPairing,
    isStageUpdateResult,
    isTunnelProbe,
    isTunnelSaveResult,
    isTunnelState,
    isUpdateSourceState,
    type TunnelInput,
    type Items,
    type LogEntry,
    type OwnerLogsInput,
    type OwnerMethod,
    type OwnerRemote,
    type OwnerWorkspace,
    type PairedDevice,
    type PairingDescriptor,
    type PendingPairing,
    type PermissionPresetId,
    type StageUpdateInput,
    type WorkspaceScope,
} from '../ui/contract.ts';

/**
 * One namespace call. `args` is the named-parameter object the Host declares;
 * methods without parameters pass `{}`.
 */
export interface PairingGateway {
    invoke(method: OwnerMethod, args: Record<string, unknown>): Promise<unknown>;
}

/** The mounted `remote.mobile.v1` namespace as the gateway calls it. */
export type OwnerNamespace = Record<string, (...args: unknown[]) => Promise<unknown>>;

/**
 * Call one owner method with the arity its descriptor declares.
 *
 * Typert passes arguments **positionally** (`invoke(request)`), not as a named
 * bag. Sending `{ request: value }` as the single argument therefore delivered
 * `{ request: {...} }` to the Host, which read `preset`/`endpoint` off the wrong
 * level and answered `INVALID_REQUEST` — the "操作失败 · approve · UNKNOWN" report.
 * Zero-parameter methods must be called with no argument at all.
 * @param namespace - mounted owner namespace.
 * @param method - method name.
 * @param args - named arguments, in descriptor order (`{}` for nullary methods).
 */
export async function invokeOwner(namespace: OwnerNamespace, method: string, args: Record<string, unknown>): Promise<unknown> {
    const call = namespace[method];
    const positional = Object.values(args);
    return positional.length === 0 ? call() : call(...positional);
}

/** Error raised when a Host response does not match the contract. */
export class PairingProtocolError extends Error {
    readonly method: OwnerMethod;
    constructor(method: OwnerMethod, message: string) {
        super(`dsh-remote ${method}: ${message}`);
        this.name = 'PairingProtocolError';
        this.method = method;
    }
}

const asItems = <T>(method: OwnerMethod, value: unknown, guard: (item: unknown) => item is T): Items<T> => {
    const items = (value as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) throw new PairingProtocolError(method, 'missing items array');
    const accepted = items.filter(guard);
    if (accepted.length !== items.length) throw new PairingProtocolError(method, 'item shape mismatch');
    return { items: accepted };
};

/**
 * Build the owner face over a transport.
 * @param gateway - injected namespace invoker (mounted Typert contribution in the app).
 */
export function createOwnerRemote(gateway: PairingGateway): OwnerRemote {
    return {
        async openPairing(input) {
            const value = await gateway.invoke('openPairing', input === undefined ? {} : { request: input });
            if (!isPairingDescriptor(value)) throw new PairingProtocolError('openPairing', 'descriptor shape mismatch');
            return value as PairingDescriptor;
        },
        async pendingPairings() {
            const value = await gateway.invoke('pendingPairings', {});
            return asItems('pendingPairings', value, isPendingPairing) as Items<PendingPairing>;
        },
        async approvePairing(input: { request_id: string; preset: PermissionPresetId; workspace_scope?: WorkspaceScope }) {
            const value = await gateway.invoke('approvePairing', {
                request: {
                    request_id: input.request_id,
                    preset: input.preset,
                    ...(input.workspace_scope === undefined ? {} : { workspace_scope: input.workspace_scope }),
                },
            });
            if ((value as { approved?: unknown } | null)?.approved !== true) throw new PairingProtocolError('approvePairing', 'not approved');
            return { approved: true };
        },
        async rejectPairing(input: { request_id: string }) {
            const value = await gateway.invoke('rejectPairing', { request: { request_id: input.request_id } });
            if ((value as { rejected?: unknown } | null)?.rejected !== true) throw new PairingProtocolError('rejectPairing', 'not rejected');
            return { rejected: true };
        },
        async devices() {
            const value = await gateway.invoke('devices', {});
            return asItems('devices', value, isPairedDevice) as Items<PairedDevice>;
        },
        async updateDeviceGrants(input: { device_id: string; preset: PermissionPresetId; workspace_scope?: WorkspaceScope }) {
            const value = await gateway.invoke('updateDeviceGrants', {
                request: {
                    device_id: input.device_id,
                    preset: input.preset,
                    ...(input.workspace_scope === undefined ? {} : { workspace_scope: input.workspace_scope }),
                },
            });
            if ((value as { updated?: unknown } | null)?.updated !== true) throw new PairingProtocolError('updateDeviceGrants', 'not updated');
            return { updated: true };
        },
        async revokeDevice(input: { device_id: string }) {
            const value = await gateway.invoke('revokeDevice', { request: { device_id: input.device_id } });
            if ((value as { revoked?: unknown } | null)?.revoked !== true) throw new PairingProtocolError('revokeDevice', 'not revoked');
            return { revoked: true };
        },
        async ownerWorkspaces() {
            const value = await gateway.invoke('ownerWorkspaces', {});
            return asItems(
                'ownerWorkspaces',
                value,
                (item): item is OwnerWorkspace => typeof (item as { workspace_id?: unknown } | null)?.workspace_id === 'string'
            );
        },
        async diagnostics() {
            const value = await gateway.invoke('diagnostics', {});
            if (!isDiagnostics(value)) throw new PairingProtocolError('diagnostics', 'diagnostics shape mismatch');
            return value;
        },
        async ownerLogs(input?: OwnerLogsInput) {
            // 过滤条件是宿主 `logTail` 的同名入参；省略即不额外过滤。
            const value = await gateway.invoke('ownerLogs', input === undefined ? {} : { request: input });
            return asItems('ownerLogs', value, isLogEntry) as Items<LogEntry>;
        },
        async updateSource() {
            const value = await gateway.invoke('updateSource', {});
            if (!isUpdateSourceState(value)) throw new PairingProtocolError('updateSource', 'source shape mismatch');
            return value;
        },
        async stageUpdate(input: StageUpdateInput) {
            const value = await gateway.invoke('stageUpdate', { request: input });
            if (!isStageUpdateResult(value)) throw new PairingProtocolError('stageUpdate', 'result shape mismatch');
            return value;
        },
        async ownerTunnel() {
            const value = await gateway.invoke('ownerTunnel', {});
            const tunnel = (value as { tunnel?: unknown } | null)?.tunnel;
            if (!isTunnelState(tunnel)) throw new PairingProtocolError('ownerTunnel', 'tunnel shape mismatch');
            return { tunnel };
        },
        async ownerSetTunnel(input: TunnelInput) {
            const value = await gateway.invoke('ownerSetTunnel', { request: input });
            if (!isTunnelSaveResult(value)) throw new PairingProtocolError('ownerSetTunnel', 'result shape mismatch');
            return value;
        },
        async ownerProbeTunnel(input: { force?: boolean }) {
            const value = await gateway.invoke('ownerProbeTunnel', { request: input });
            const probe = (value as { probe?: unknown } | null)?.probe;
            if (!isTunnelProbe(probe)) throw new PairingProtocolError('ownerProbeTunnel', 'probe shape mismatch');
            return { probe };
        },
    };
}

/** Re-export so call sites need one import for the adapter and its error mapping. */
export { failureCodeOf };
