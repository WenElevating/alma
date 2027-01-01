/** Wire contract for the optional authenticated Alma phone control endpoint. */
export interface CompactRequest {
    kind: 'compact';
    operationId: string;
    expectedSettingsRevision: number;
}

export interface CompactReceipt {
    kind: 'compact';
    operationId: string;
    state: 'accepted' | 'running' | 'succeeded' | 'failed' | 'unknown';
    seq: number;
    startedAt: number;
    updatedAt: number;
    code?: string;
    result?: {
        success: boolean;
        native?: boolean;
        compactedCount: number;
        code?: string;
        originalTokens?: number;
        compactedTokens?: number;
        savedTokens?: number;
    };
}
