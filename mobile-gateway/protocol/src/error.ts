/** Public recovery metadata contains only enumerated reasons, never request data or internal messages. */
export interface ProtocolErrorDetails {
    readonly reason: 'timeline_view_expired' | 'timeline_view_stale';
}

/** A stable protocol code with optional, explicitly safe recovery metadata. */
export class ProtocolError extends Error {
    readonly code: string;
    readonly details: ProtocolErrorDetails | undefined;

    /** Preserve existing code/message callers while attaching optional recovery information. */
    constructor(code: string, message = code, details?: ProtocolErrorDetails) {
        super(message);
        this.name = 'ProtocolError';
        this.code = code;
        this.details = details;
    }
}

/** Reject an operation without turning ordinary invalid parameters into a retry instruction. */
export const fail = (code: string, details?: ProtocolErrorDetails): never => {
    throw new ProtocolError(code, code, details);
};
