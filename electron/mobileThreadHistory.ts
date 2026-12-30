import { clipSubagentText, subagentContentText, subagentToolCategory } from '../mobile-gateway/src/zcode-acp/subagents.ts';
import type { ChatMessage, ChatThreadWithMessages } from './database-schema';
import { parseThreadWindow, type ThreadWindowRequest } from './threadWindow';

const mobileView = 'mobile-v1';
const pageBytes = 128 * 1024;
type Page = Pick<ChatThreadWithMessages, 'id' | 'messages' | 'updatedAt' | 'isGenerating'> & { messagesOffset?: number; messagesTotal?: number };

/** The default route remains lossless. Old hosts ignore view/detail, so a
 * client also sends tail=1 and verifies the marker and ID before expanding. */
export function threadReadOptions(query: Record<string, unknown>, enabled: boolean): { mobile: boolean; window?: ThreadWindowRequest } | null {
    if (query.view === mobileView && query.detail !== undefined) {
        // Keep previously issued previews readable after a rollout is disabled.
        if (typeof query.detail !== 'string' || !query.detail) return null;
        return { mobile: true, window: { detail: query.detail } };
    }
    const mobile = enabled && query.view === mobileView;
    return { mobile, window: parseThreadWindow(query) ?? (mobile ? { tail: 100 } : undefined) };
}

export function mobileHistoryDetail(page: Page, detail: string) {
    const [row] = page.messages;
    if (page.messages.length !== 1 || row.id !== detail || row.threadId !== page.id) return null;
    return { id: page.id, mobileView, messages: [row] };
}

function needsFullOutput(name: string) {
    // These tools encode answers, user decisions or a child session's ID
    // inside the result itself. A string preview would break their semantics.
    return (
        ['plan', 'questions', 'subagents'].includes(subagentToolCategory(name)) || /plan|approval|permission|request_user_input|AttemptCompletion/i.test(name)
    );
}

function compactPart(part: ChatMessage['message']['parts'][number]) {
    if (!part || typeof part.type !== 'string') return part;
    if (part.type === 'reasoning' && part.state !== 'streaming' && typeof part.text === 'string' && Buffer.byteLength(part.text) > 1024) {
        return { ...part, text: clipSubagentText(part.text, 160), mobileDeferred: true };
    }
    if (part.type !== 'dynamic-tool' && !part.type.startsWith('tool-')) return part;
    if (!('output' in part) || !('state' in part) || !['output-available', 'done'].includes(part.state) || 'approval' in part) return part;
    if (part.type.startsWith('tool-') && needsFullOutput(part.type.slice(5))) return part;
    if ('toolName' in part && typeof part.toolName === 'string' && needsFullOutput(part.toolName)) return part;
    const text = typeof part.output === 'string' ? part.output : JSON.stringify(part.output);
    if (!text || Buffer.byteLength(text) <= 1024) return part;
    return { ...part, output: clipSubagentText(subagentContentText(part.output), 160) || '…', mobileDeferred: true };
}

/** Only this wire projection may carry previews. Never mutate a durable,
 * model-facing or live tracker object, or change the part indices of a row. */
function compactRow(row: ChatMessage) {
    if (row.message?.role !== 'assistant' || !Array.isArray(row.message.parts) || Object.hasOwn(row.metadata ?? {}, 'streamEpoch')) return row;
    const parts = row.message.parts.map(compactPart);
    if (parts.every((part, i) => part === row.message.parts[i])) return row;
    return { ...row, mobileDeferred: true, message: { ...row.message, parts } };
}

function startsTurn(row: ChatMessage) {
    return row.message?.role === 'user' && !row.metadata?.steering;
}

/** Build a contiguous suffix of whole turns. The newest turn is mandatory
 * even over budget: answers, live deltas and approvals must stay lossless.
 * Independent of thread length, the envelope omits activePath/savedTails.
 * Pagination uses the first returned storage ID, never the number omitted. */
export function mobileHistoryPage(page: Page) {
    const { id, updatedAt, isGenerating, messages: rows } = page;
    const base = page.messagesOffset ?? 0;
    const messagesTotal = page.messagesTotal ?? rows.length;
    const header = { id, updatedAt, isGenerating, messagesTotal, mobileView };
    const messages: ReturnType<typeof compactRow>[] = [];
    let bytes = Buffer.byteLength(JSON.stringify({ ...header, messagesOffset: messagesTotal, messages }));
    let end = rows.length;
    // Between persisting the assistant row and initializing the stream tracker
    // there may still be no watermark. Protect that row as well.
    const active = isGenerating && base + end === messagesTotal ? rows.findLastIndex(m => m.message?.role === 'assistant') : -1;
    while (end > 0) {
        let start = end - 1;
        while (start > 0 && !startsTurn(rows[start])) start--;
        if (start === 0 && base > 0 && messages.length && !startsTurn(rows[start])) break;
        const turn = rows.slice(start, end).map((row, i) => (start + i === active ? row : compactRow(row)));
        // The array brackets are in the envelope already. Each additional turn
        // also needs the comma joining it to the previously selected suffix.
        bytes += Buffer.byteLength(JSON.stringify(turn)) - 2 + (messages.length ? 1 : 0);
        if (messages.length && bytes > pageBytes) break;
        messages.unshift(...turn);
        end = start;
        if (bytes >= pageBytes) break;
    }
    return { ...header, messages, messagesOffset: base + end };
}
