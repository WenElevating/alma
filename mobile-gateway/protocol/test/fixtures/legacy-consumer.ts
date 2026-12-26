/** Independent consumer fixture: deliberately imports no current protocol definitions. */
export function readReceipt(value: unknown): { id: string; accepted: boolean } {
    if (!value || typeof value !== 'object') throw new Error('invalid receipt');
    const data = value as Record<string, unknown>;
    if (typeof data.command_id !== 'string' || typeof data.state !== 'string') throw new Error('invalid receipt');
    return { id: data.command_id, accepted: data.state === 'accepted' || data.state === 'applied' };
}
