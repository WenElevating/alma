/**
 * Alma 子智能体网关适配器（mobile.v1 端口 → Alma `/api/threads/:id/subagent-runs`）。
 *
 * 只负责把宿主 HTTP 响应映射成 `mobile.v1` 的 `SubagentTree` / `SubagentRunDetail` 形状，
 * 不复制任何 ZCode / Claude / 内置 Task 的判断逻辑——那都在 Alma 后端的 SubagentService 里。
 */
import { fail, type SubagentNode, type SubagentRunDetail, type SubagentTree } from '../../../../protocol/src/index.ts';
import type { SubagentGateway } from '../../../subagents/ports.ts';
import type { AlmaRuntime } from './runtime.ts';

/** 判断节点字段是否符合基本协议契约（不强改缺省）。 */
function normalizeNode(raw: unknown): SubagentNode | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const sessionId = typeof r.session_id === 'string' ? r.session_id : '';
    const parentSessionId = typeof r.parent_session_id === 'string' ? r.parent_session_id : '';
    if (!sessionId || !parentSessionId) return null;
    const mode: SubagentNode['mode'] = r.mode === 'one-shot' || r.mode === 'continuable' || r.mode === 'external' || r.mode === 'unknown' ? r.mode : 'one-shot';
    const outcome: SubagentNode['outcome'] =
        r.outcome === 'running' || r.outcome === 'success' || r.outcome === 'failed' || r.outcome === 'cancelled' || r.outcome === 'lost'
            ? r.outcome
            : undefined;
    return {
        session_id: sessionId,
        parent_session_id: parentSessionId,
        ...(typeof r.name === 'string' && r.name ? { name: r.name.slice(0, 200) } : {}),
        ...(typeof r.label === 'string' && r.label ? { label: r.label.slice(0, 200) } : {}),
        mode,
        ...(typeof r.agent_type === 'string' && r.agent_type ? { agent_type: r.agent_type.slice(0, 64) } : {}),
        running: r.running === true,
        ...(typeof r.settled === 'boolean' ? { settled: r.settled } : {}),
        created_at: typeof r.created_at === 'number' && Number.isFinite(r.created_at) ? r.created_at : 0,
        ...(typeof r.settled_ms === 'number' && Number.isFinite(r.settled_ms) ? { settled_ms: r.settled_ms } : {}),
        ...(typeof r.active_since === 'number' && Number.isFinite(r.active_since) ? { active_since: r.active_since } : {}),
        ...(typeof r.tokens === 'number' && Number.isFinite(r.tokens) ? { tokens: r.tokens } : {}),
        has_children: r.has_children === true,
        depth: typeof r.depth === 'number' && Number.isFinite(r.depth) ? r.depth : 1,
        ...(outcome !== undefined ? { outcome } : {}),
        ...(typeof r.tool_call_id === 'string' && r.tool_call_id ? { tool_call_id: r.tool_call_id.slice(0, 200) } : {}),
        ...(typeof r.can_prompt === 'boolean' ? { can_prompt: r.can_prompt } : {}),
        ...(typeof r.can_interrupt === 'boolean' ? { can_interrupt: r.can_interrupt } : {}),
        ...(typeof r.prompt_summary === 'string' && r.prompt_summary ? { prompt_summary: r.prompt_summary.slice(0, 8000) } : {}),
        ...(typeof r.result_summary === 'string' && r.result_summary ? { result_summary: r.result_summary.slice(0, 2000) } : {}),
        ...(typeof r.subagent_type === 'string' && r.subagent_type ? { subagent_type: r.subagent_type.slice(0, 64) } : {}),
        ...(typeof r.agent_id === 'string' && r.agent_id ? { agent_id: r.agent_id.slice(0, 128) } : {}),
    };
}

export interface AlmaSubagentGatewayDeps {
    /** HTTP 请求函数（注入便于单测；默认取 runtime.http.request）。 */
    request?: (method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal) => Promise<unknown>;
}

export class AlmaSubagentGateway implements SubagentGateway {
    readonly #request: NonNullable<AlmaSubagentGatewayDeps['request']>;

    constructor(runtime: AlmaRuntime, deps?: AlmaSubagentGatewayDeps) {
        this.#request = deps?.request ?? ((method, path, body, signal) => runtime.http.request(method, path, body, signal));
    }

    async tree(rootSessionId: string, signal: AbortSignal): Promise<SubagentTree> {
        let raw: unknown;
        try {
            raw = await this.#request('GET', `/api/threads/${encodeURIComponent(rootSessionId)}/subagent-runs`, undefined, signal);
        } catch (error) {
            // 404 表示老桌面没有这个接口：如实报 counted:false，手机隐藏角标而不是显示 0。
            const status = (error as { status?: number })?.status;
            if (status === 404 || /HTTP 404|status 404/i.test(String((error as Error)?.message ?? error))) {
                return { root_session_id: rootSessionId, nodes: [], counted: false, read_at: Date.now() };
            }
            return fail('UPSTREAM_UNAVAILABLE');
        }
        const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
        if (!o || typeof o.counted !== 'boolean' || !Array.isArray(o.nodes)) {
            return { root_session_id: rootSessionId, nodes: [], counted: false, read_at: Date.now() };
        }
        const nodes: SubagentNode[] = [];
        for (const item of o.nodes) {
            const node = normalizeNode(item);
            if (node) nodes.push(node);
        }
        return {
            root_session_id: rootSessionId,
            nodes,
            counted: o.counted,
            ...(o.truncated === true ? { truncated: true } : {}),
            read_at: typeof o.read_at === 'number' ? o.read_at : Date.now(),
        };
    }

    async detail(rootSessionId: string, subagentId: string, signal: AbortSignal): Promise<SubagentRunDetail> {
        const raw = await this.#request(
            'GET',
            `/api/threads/${encodeURIComponent(rootSessionId)}/subagent-runs/${encodeURIComponent(subagentId)}`,
            undefined,
            signal
        );
        if (!raw || typeof raw !== 'object' || !Array.isArray((raw as Record<string, unknown>).steps)) {
            fail('INTERNAL_ERROR');
        }
        const r = raw as Record<string, unknown>;
        return {
            node: r.node && typeof r.node === 'object' ? (r.node as Record<string, unknown>) : {},
            prompt: typeof r.prompt === 'string' ? r.prompt : '',
            result: typeof r.result === 'string' ? r.result : '',
            ...(typeof r.error === 'string' && r.error ? { error: r.error } : {}),
            steps: r.steps as SubagentRunDetail['steps'],
            truncated: r.truncated === true,
            revision: typeof r.revision === 'number' ? r.revision : 0,
            read_at: typeof r.read_at === 'number' ? r.read_at : Date.now(),
        };
    }

    async prompt(
        request: { parent_session_id: string; session_id: string; text: string; mode: 'queue' | 'steer'; request_id: string },
        signal: AbortSignal
    ): Promise<{ accepted: true }> {
        try {
            const res = await this.#request(
                'POST',
                `/api/threads/${encodeURIComponent(request.parent_session_id)}/subagent-runs/${encodeURIComponent(request.session_id)}/prompt`,
                { text: request.text, mode: request.mode },
                signal
            );
            if (res && typeof res === 'object' && (res as Record<string, unknown>).accepted === true) return { accepted: true };
            fail('UNSUPPORTED_OPERATION');
        } catch (error) {
            const status = (error as { status?: number })?.status;
            if (status === 409) return fail('UNSUPPORTED_OPERATION');
            throw error;
        }
        return fail('INTERNAL_ERROR');
    }

    async interrupt(request: { parent_session_id: string; session_id: string }, signal: AbortSignal): Promise<{ accepted: true }> {
        try {
            const res = await this.#request(
                'POST',
                `/api/threads/${encodeURIComponent(request.parent_session_id)}/subagent-runs/${encodeURIComponent(request.session_id)}/interrupt`,
                {},
                signal
            );
            if (res && typeof res === 'object' && (res as Record<string, unknown>).accepted === true) return { accepted: true };
            fail('UNSUPPORTED_OPERATION');
        } catch (error) {
            const status = (error as { status?: number })?.status;
            if (status === 409) return fail('UNSUPPORTED_OPERATION');
            throw error;
        }
        return fail('INTERNAL_ERROR');
    }
}
