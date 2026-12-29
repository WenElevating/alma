/**
 * 通用 ACP（Claude Code、agy 等）子代理适配器。
 *
 * ACP 子代理的过程在 Alma 数据库主助手消息的 `parts` 中（`part.parentToolCallId` 指向父 `Agent`/`Task`
 * 工具的 `toolCallId`）；Claude Code 后台子代理回合结束后的完整过程在 `~/.claude/...` transcript
 * （复用现有 `readSubagentRun`）。
 */
import { readSubagentRun } from '../acp-subagent-transcript';
import { extractSubagentResultText, isSubagentLaunchReceipt, subagentToolCategory } from '../../mobile-gateway/src/zcode-acp/subagents.ts';
import { foldInlineChildren } from './zcodeSource';
import type { SubagentOutcome, SubagentListResult, SubagentNodeInfo, SubagentRunDetail, SubagentSourceAdapter, SubagentSourceContext } from './types';

function mapAgentType(profile: string): string {
    const lower = profile.toLowerCase();
    if (/explor|scout|search/.test(lower)) return 'explore';
    if (/review|audit|inspect/.test(lower)) return 'reviewer';
    if (/executor|general|implement|coder|build|fix|test|developer/.test(lower)) return 'executor';
    return 'generic';
}

export class AcpSubagentSource implements SubagentSourceAdapter {
    readonly kind = 'acp' as const;

    matches(ctx: { providerId: string; model: string }): boolean {
        const p = (ctx.providerId || '').toLowerCase();
        const m = (ctx.model || '').toLowerCase();
        // 排除 ZCode（由 ZcodeSubagentSource 接管）；其余带 agentBinding 的 ACP provider 适用。
        if (p.includes('zcode') || m.includes('zcode')) return false;
        return ctx.providerId !== '' || ctx.model !== '';
    }

    async list(ctx: SubagentSourceContext): Promise<SubagentListResult> {
        const nodes = ctx.toolCalls.map(part => {
            const outputText = extractSubagentResultText(part.output);
            const asyncLaunch =
                part.asyncLaunched ||
                (typeof part.output === 'string' && isSubagentLaunchReceipt(part.output)) ||
                (part.state === 'output-available' && this.#hasLaunchReceiptText(part.output));
            const partRunning = part.state === 'input-streaming' || part.state === 'input-available';
            const failed = part.state === 'output-error' || part.state === 'permission-denied';
            const running =
                !failed &&
                (partRunning ||
                    (asyncLaunch && ctx.isGenerating) ||
                    (ctx.isGenerating && part.inlineChildren.some(c => c.state === 'input-available' || c.state === 'input-streaming')));
            const outcome: SubagentOutcome = failed ? 'failed' : running ? 'running' : 'success';
            const created = part.createdAt || Date.now();
            const label = part.label || 'Subagent';
            return {
                id: part.toolCallId,
                toolCallId: part.toolCallId,
                parentSessionId: ctx.threadId,
                label,
                ...(part.prompt ? { prompt: part.prompt } : {}),
                ...(outputText ? { summary: outputText.slice(0, 2000) } : {}),
                agentType: mapAgentType(part.subagentType || 'subagent'),
                profileName: part.subagentType || 'subagent',
                outcome,
                running,
                canPrompt: false,
                canInterrupt: false,
                createdAt: created,
                ...(running ? { activeSince: created } : {}),
                hasChildren: part.inlineChildren.length > 0,
                depth: 1,
                kind: 'acp' as const,
            };
        });
        return { counted: true, nodes };
    }

    #hasLaunchReceiptText(output: unknown): boolean {
        if (typeof output === 'string') return isSubagentLaunchReceipt(output);
        if (Array.isArray(output)) return output.some(item => this.#hasLaunchReceiptText(item));
        if (output && typeof output === 'object') {
            const o = output as Record<string, unknown>;
            if (typeof o.text === 'string' && isSubagentLaunchReceipt(o.text)) return true;
            if (o.content !== undefined) return this.#hasLaunchReceiptText(o.content);
        }
        return false;
    }

    async detail(_ctx: SubagentSourceContext, node: SubagentNodeInfo): Promise<SubagentRunDetail> {
        const part = _ctx.toolCalls.find(p => p.toolCallId === (node.toolCallId || node.id));
        let steps: SubagentRunDetail['steps'] = [];
        let result = '';
        let finished = !node.running;

        // 1. Claude Code transcript（后台异步在回合结束后仍然可读）
        if (part) {
            try {
                const run = readSubagentRun(node.toolCallId || node.id, part.createdAt);
                if (run.found) {
                    steps = run.parts.map((p, i): SubagentRunDetail['steps'][number] => {
                        if (p.type === 'text' || p.type === 'reasoning') {
                            return { id: `run-${i}`, kind: p.type, text: p.text };
                        }
                        const toolPart = p as { toolCallId: string; toolName: string; state: string; input: unknown; output?: unknown; errorText?: string };
                        const state: 'done' | 'failed' | 'running' =
                            toolPart.state === 'output-error' ? 'failed' : toolPart.state === 'output-available' ? 'done' : 'running';
                        const outStr = typeof toolPart.output === 'string' ? toolPart.output : '';
                        return {
                            id: toolPart.toolCallId,
                            kind: 'tool',
                            toolCallId: toolPart.toolCallId,
                            name: toolPart.toolName,
                            category: subagentToolCategory(toolPart.toolName),
                            detail: subagentDetail(toolPart.input),
                            state,
                            ...(outStr ? { outputText: outStr.slice(0, 4000), truncated: outStr.length > 4000 } : {}),
                            ...(state === 'failed' && toolPart.errorText ? { outputText: toolPart.errorText.slice(0, 4000) } : {}),
                        };
                    });
                    finished = run.finished;
                    const lastText = [...steps].reverse().find(s => s.kind === 'text')?.text;
                    if (lastText) result = lastText;
                }
            } catch {
                /* transcript 不存在时退回内联子 parts */
            }
        }
        // 2. 内联 parts
        if (steps.length === 0 && part) {
            steps = foldInlineChildren(part.inlineChildren).steps;
        }
        if (result === '' && part) result = extractSubagentResultText(part.output);
        const failed = part?.state === 'output-error' || part?.state === 'permission-denied';
        const running = !failed && !finished;
        const now = Date.now();
        const updatedNode: SubagentNodeInfo = {
            ...node,
            outcome: failed ? 'failed' : running ? 'running' : 'success',
            running,
            canPrompt: false,
            canInterrupt: false,
            ...(result ? { summary: result.slice(0, 2000) } : {}),
        };
        return {
            node: updatedNode,
            prompt: part?.prompt ?? node.prompt ?? '',
            result,
            ...(failed && part?.errorText ? { error: part.errorText.slice(0, 2000) } : {}),
            steps,
            truncated: false,
            revision: now,
            readAt: now,
        };
    }

    getChildSessionId(node: SubagentNodeInfo): string {
        return node.childSessionId || node.id;
    }
}

function subagentDetail(input: unknown): string {
    if (!input || typeof input !== 'object') return '';
    const o = input as Record<string, unknown>;
    for (const k of ['description', 'file_path', 'command', 'pattern', 'prompt', 'query', 'url']) {
        if (typeof o[k] === 'string' && o[k].trim()) return (o[k] as string).replace(/\s+/g, ' ').slice(0, 160);
    }
    return '';
}
