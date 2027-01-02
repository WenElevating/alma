/** Wire contract for turn-submit-v1: one desktop decision per sent message. */
export type TurnIntent = 'nextTurn' | 'steer';

/** The settings condition frozen when the user tapped send. Exactly one mode applies. */
export interface TurnSubmissionSettings {
    /** Thread settings revision the client has confirmed; 0 is valid and compared for equality only. */
    expectedSettingsRevision?: number;
    /** No user-selected value was ever obtained for this plain message; the desktop checks its own current settings. */
    useDesktopCurrent?: true;
    /** A settings write that has not necessarily reached the desktop yet (see settings operations). */
    settingsOperationId?: string;
}

/** A text part as sent by the mobile composer. */
export interface TurnSubmissionTextPart {
    type: 'text';
    text: string;
}

/** An image already uploaded to this desktop's gallery cache (no inline bytes). */
export interface TurnSubmissionFilePart {
    type: 'file';
    filename: string;
    mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
    /** `http://localhost:<port>/api/gallery/cache/<name>` or the relative gallery-cache path. */
    url: string;
    /** `sha256:<64 hex>` of the uploaded bytes. */
    attachmentId: string;
    bytes: number;
    width: number;
    height: number;
}

export type TurnSubmissionPart = TurnSubmissionTextPart | TurnSubmissionFilePart;

export interface TurnSubmissionRequest {
    /** The existing optimisticId of this logical message. */
    commandId: string;
    /** Must equal the thread id in the URL. */
    threadId: string;
    parts: TurnSubmissionPart[];
    intent: TurnIntent;
    settings?: TurnSubmissionSettings;
}

/** The one-time credential that may advance a deferred command. */
export interface TurnSubmissionResume {
    receiptSeq: number;
    token: string;
}

/** POST to the existing resume endpoint before editing, deleting or steering a queued message. */
export interface TurnSubmissionCancel {
    action: 'cancel';
    resume: TurnSubmissionResume;
}

export type TurnSubmissionState = 'processing' | 'committed' | 'rejected' | 'deferred' | 'unknown';

/** How a committed message was taken in: as its own turn, or folded into the running turn. */
export type TurnSubmissionDisposition = 'executed' | 'steered';

export interface TurnSubmissionReceipt {
    commandId: string;
    state: TurnSubmissionState;
    seq: number;
    code?: string;
    messageId?: string;
    settingsRevision?: number;
    disposition?: TurnSubmissionDisposition;
    updatedAt: number;
}

/**
 * A receipt plus, when this response created a deferral (first decision, a
 * resume that was deferred again, or an explicit credential recovery), the
 * one-time continuation credential. Ordinary repeats of the same request never
 * rotate the credential or extend its expiry; after a lost response the client
 * asks for an explicit credential recovery instead of silently re-posting.
 */
export interface TurnSubmissionReply extends TurnSubmissionReceipt {
    resume?: TurnSubmissionResume & { expiresAt: number };
}
