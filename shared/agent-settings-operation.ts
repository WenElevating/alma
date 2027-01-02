/** Wire contract for durable settings operations (agent-settings PUT with an operationId). */
export type AgentSettingsOperationState = 'accepted' | 'applying' | 'applied' | 'rejected' | 'unknown';

/** The public settings the user chose; no paths, commands, bindings or extensions. */
export interface AgentSettingsTarget {
    model?: string;
    reasoningEffort?: string | null;
    permissionPreset?: string;
    agentContextMode?: 'native' | 'alma';
    fastMode?: boolean;
}

/** Execution conditions that change the adjudication outcome and belong to the fingerprint. */
export interface AgentSettingsOperationConditions {
    confirmCurrent?: boolean;
    expectedPermissionRevision?: number;
    /** Explicit null means the client observed an unbound thread. */
    expectedAgentBinding?: Record<string, unknown> | null;
}

export interface AgentSettingsOperationRequest {
    operationId: string;
    expectedSettingsRevision: number;
    target: AgentSettingsTarget;
    conditions?: AgentSettingsOperationConditions;
}

export interface AgentSettingsOperationReceipt {
    operationId: string;
    kind: 'agent-settings';
    state: AgentSettingsOperationState;
    seq: number;
    code?: string;
    settingsRevision?: number;
    target?: AgentSettingsTarget;
    updatedAt: number;
}
