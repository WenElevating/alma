import { createHash } from 'node:crypto';
import { clipSubagentText, subagentContentText, subagentToolCategory, subagentToolDetail } from '../mobile-gateway/src/zcode-acp/subagents.ts';
import type { ChatMessage, ChatThreadWithMessages } from './database-schema';
import { parseThreadWindow, type ThreadWindowRequest } from './threadWindow';
import { isAcpRegistrationError } from './toolPartSettlement';

const mobileView = 'mobile-v1';
const pageBytes = 128 * 1024;
type Page = Pick<ChatThreadWithMessages, 'id' | 'messages' | 'updatedAt' | 'isGenerating'> & { messagesOffset?: number; messagesTotal?: number };

/** The default route remains lossless. Old hosts ignore view/detail, so a
 * client also sends tail=1 and verifies the marker and ID before expanding. */
export function threadReadOptions(
    query: Record<string, unknown>,
    enabled: boolean
): { mobile: boolean; toolPreview?: boolean; window?: ThreadWindowRequest } | null {
    if (query.view === mobileView && query.detail !== undefined) {
        // Keep previously issued previews readable after a rollout is disabled.
        if (typeof query.detail !== 'string' || !query.detail) return null;
        return { mobile: true, window: { detail: query.detail } };
    }
    const mobile = enabled && query.view === mobileView;
    return {
        mobile,
        ...(mobile && query.toolPreview === '1' && { toolPreview: true }),
        window: parseThreadWindow(query) ?? (mobile ? { tail: 100 } : undefined),
    };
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

/** Only known ordinary operations may lose arguments in the wire projection.
 * A new tool can carry a decision or an agent ID until its semantics are known. */
function ordinaryTool(name: string) {
    return (
        ['read', 'readImage', 'search', 'write', 'edit', 'commands', 'webSearch', 'webFetch'].includes(subagentToolCategory(name)) ||
        ['exec_command', 'write_stdin', 'run_code'].includes(name.toLowerCase())
    );
}

/** Older ACP bridges wrap failures in a JSON string even on output-available. */
function failedOutput(output: unknown): boolean {
    if (typeof output === 'string' && output.trimStart().startsWith('{')) {
        try {
            output = JSON.parse(output);
        } catch {
            return false;
        }
    }
    if (!output || typeof output !== 'object') return false;
    return (
        ('success' in output && output.success === false) ||
        ('isError' in output && output.isError === true) ||
        ('error' in output && Boolean(output.error)) ||
        ('status' in output && ['error', 'failed', 'denied', 'rejected'].includes(String(output.status)))
    );
}

/** Preserve independent flags so clients can distinguish incomplete arguments
 * from a short but complete result. Never put a command fragment in command/cmd. */
function compactPart(part: ChatMessage['message']['parts'][number], toolPreview: boolean) {
    if (!part || typeof part.type !== 'string') return part;
    if (part.type === 'reasoning' && part.state !== 'streaming' && typeof part.text === 'string' && Buffer.byteLength(part.text) > 1024) {
        return { ...part, text: clipSubagentText(part.text, 160), mobileDeferred: true };
    }
    if (part.type !== 'dynamic-tool' && !part.type.startsWith('tool-')) return part;
    if (!('output' in part) || !('state' in part) || !['output-available', 'done'].includes(part.state) || 'approval' in part) return part;
    if (part.type.startsWith('tool-') && needsFullOutput(part.type.slice(5))) return part;
    if ('toolName' in part && typeof part.toolName === 'string' && needsFullOutput(part.toolName)) return part;
    if (toolPreview) {
        const name = 'toolName' in part && typeof part.toolName === 'string' ? part.toolName : part.type.slice(5);
        if (
            !ordinaryTool(name) ||
            'approvalDecision' in part ||
            ('parentToolCallId' in part && part.parentToolCallId) ||
            ('errorText' in part && part.errorText && !isAcpRegistrationError(part.errorText)) ||
            part.output == null ||
            failedOutput(part.output)
        )
            return part;
        const input = 'input' in part ? part.input : undefined;
        const deferInput = input != null && Buffer.byteLength(JSON.stringify(input)) > 128;
        const deferOutput = Buffer.byteLength(typeof part.output === 'string' ? part.output : JSON.stringify(part.output)) > 128;
        if (!deferInput && !deferOutput) return part;
        return {
            ...part,
            ...(deferInput && { input: clipSubagentText(subagentToolDetail(input), 80) || '…', mobileInputDeferred: true }),
            ...(deferOutput && { output: clipSubagentText(subagentContentText(part.output), 64) || '…', mobileOutputDeferred: true }),
            mobileDeferred: true,
        };
    }
    const text = typeof part.output === 'string' ? part.output : JSON.stringify(part.output);
    if (!text || Buffer.byteLength(text) <= 1024) return part;
    return { ...part, output: clipSubagentText(subagentContentText(part.output), 160) || '…', mobileDeferred: true };
}

/** Only this wire projection may carry previews. Never mutate a durable,
 * model-facing or live tracker object, or change the part indices of a row. */
function compactRow(row: ChatMessage, toolPreview: boolean) {
    if (
        row.message?.role !== 'assistant' ||
        !Array.isArray(row.message.parts) ||
        Object.hasOwn(row.metadata ?? {}, 'streamEpoch') ||
        (toolPreview && row.parentToolCallId)
    )
        return row;
    const parts = row.message.parts.map(part => compactPart(part, toolPreview));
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
export function mobileHistoryPage(page: Page, toolPreview = false) {
    const { id, updatedAt, isGenerating, messages: rows } = page;
    const base = page.messagesOffset ?? 0;
    const messagesTotal = page.messagesTotal ?? rows.length;
    const header = { id, updatedAt, isGenerating, messagesTotal, mobileView, ...(toolPreview && { toolPreview: true }) };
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
        const turn = rows.slice(start, end).map((row, i) => (start + i === active ? row : compactRow(row, toolPreview)));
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

type MobilePage = ReturnType<typeof mobileHistoryPage>;
type ResumePage = MobilePage & { mobileResume?: { version: string; base?: string; keep?: number } };

/** Stateless validation over the authorized projection. The last row may still be streaming.
 * Require the same row ID before replacing it. Any other prefix or window shift gets a full page. */
export function mobileHistoryResume(page: MobilePage, base?: string): ResumePage | null {
    if (!base || base.length > 100 || (base !== 'v1' && !base.startsWith('v1.'))) return page;
    const { messages, id, messagesOffset, toolPreview } = page;
    const count = messages.length;
    if (count > 100 || messagesOffset + count !== page.messagesTotal) return page;
    const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 22);
    const prefix = (n: number, replaceLast = false) =>
        digest([id, messagesOffset, toolPreview, messages.slice(0, replaceLast ? n - 1 : n), replaceLast ? messages[n - 1]?.id : null]);
    const version = ['v1', count, digest(page), prefix(count), count ? prefix(count, true) : '-'].join('.');
    if (base === version) return null;
    const [, size, , rows, tail] = base.split('.');
    const n = Number(size);
    if (Number.isInteger(n) && n > 0 && n <= count) {
        const keep = rows === prefix(n) ? n : tail === prefix(n, true) ? n - 1 : 0;
        if (keep > 0) return { ...page, messages: messages.slice(keep), mobileResume: { version, base, keep } };
    }
    return { ...page, mobileResume: { version } };
}
