/** Plain text only. Keep the desktop preview and the phone's local fallback in sync. */
export function mobileTitle(text: string): string {
    const chars = Array.from(text.trim().replace(/\s+/gu, ' '));
    return chars.length > 48 ? chars.slice(0, 47).join('') + '…' : chars.join('');
}
