import type { CommandReceipt, CommandState } from '../../protocol/src/index.ts';
export interface StoredCommand extends CommandReceipt {
    device_id: string;
    kind: string;
    payload_hash: string;
    session_id: string | null;
    workspace_id: string | null;
}
export interface CommandRepository {
    claim(input: { device_id: string; command_id: string; kind: string; payload_hash: string; session_id: string | null; workspace_id?: string | null }): {
        fresh: boolean;
        record: StoredCommand;
    };
    get(deviceId: string, commandId: string): StoredCommand | null;
    finish(deviceId: string, commandId: string, state: CommandState, result: Record<string, unknown> | null, error: string | null): StoredCommand;
    interrupted(): StoredCommand[];
}
