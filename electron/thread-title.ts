import type { UIMessage } from 'ai';

/**
 * Whether a thread title is still the placeholder a new thread carries, not
 * a real name: Alma's own "New Chat" plus the localized placeholders some
 * clients send (the phone's 新对话, older mobile builds' 新会话).
 */
export function isUntitledThreadTitle(title: string | null | undefined): boolean {
    return title == null || title === '' || title === 'New Chat' || title === '新会话' || title === '新对话';
}

/** Deterministic last-resort title; no provider call and no permanent New Chat. */
export function deriveThreadTitleFallback(messages: UIMessage[], maxLength = 48): string | null {
    const firstUserText = messages
        .find(message => message.role === 'user')
        ?.parts?.filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
        .map(part => part.text.trim())
        .filter(Boolean)
        .join(' ');
    if (!firstUserText) return null;
    return firstUserText.length > maxLength ? `${firstUserText.slice(0, maxLength)}…` : firstUserText;
}
