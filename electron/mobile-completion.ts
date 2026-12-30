// A reply can share its kind with a room report or an assistant alert.
// Only an interactive turn that reached the success path carries a completion id.
export function interactiveCompletionId(source: string | undefined, turnId: string): string | undefined {
    return ['', 'app', 'desktop', 'mobile', 'web', 'user'].includes(source ?? '') ? turnId : undefined;
}

const incomplete = new Set([
    'error',
    'failed',
    'aborted',
    'cancelled',
    'canceled',
    'tool-calls',
    'tool_calls',
    'tool_use',
    'length',
    'max_tokens',
    'max_output_tokens',
    'content-filter',
    'content_filter',
    'refusal',
    'pause_turn',
]);

export function successfulReply(completed: boolean, reason?: string, raw?: string): boolean {
    return completed && !incomplete.has(reason?.toLowerCase() ?? '') && !incomplete.has(raw?.toLowerCase() ?? '');
}

export function allowCompletion(mode: unknown, atDesk: boolean): boolean {
    return !atDesk || mode === 'always';
}

export interface CompletionRoute {
    turnId: string;
    relay: boolean;
}
