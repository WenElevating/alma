/**
 * `/api/threads/:threadId/subagent-runs*` 的 Express handler（纯委托给 SubagentService）。
 */
import type express from 'express';
import { SubagentServiceError } from './types';
import type { SubagentService } from './subagentService';

function sendError(res: express.Response, err: unknown): void {
    if (err instanceof SubagentServiceError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
    }
    console.error('[Subagents] request failed:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Subagent request failed', code: 'INTERNAL_ERROR' });
}

export function subagentRunHandlers(service: SubagentService) {
    return {
        list: async (req: express.Request, res: express.Response): Promise<void> => {
            try {
                const result = await service.listTree(req.params.threadId, req.query.refresh === '1');
                res.json({ ...result, root_session_id: req.params.threadId });
            } catch (err) {
                sendError(res, err);
            }
        },
        detail: async (req: express.Request, res: express.Response): Promise<void> => {
            try {
                res.json(await service.getDetail(req.params.threadId, req.params.subagentId));
            } catch (err) {
                sendError(res, err);
            }
        },
        prompt: async (req: express.Request, res: express.Response): Promise<void> => {
            try {
                const body = (req.body ?? {}) as Record<string, unknown>;
                const text = typeof body.text === 'string' ? body.text : '';
                const mode = typeof body.mode === 'string' ? body.mode : 'steer';
                res.json(await service.prompt(req.params.threadId, req.params.subagentId, text, mode));
            } catch (err) {
                sendError(res, err);
            }
        },
        interrupt: async (req: express.Request, res: express.Response): Promise<void> => {
            try {
                res.json(await service.interrupt(req.params.threadId, req.params.subagentId));
            } catch (err) {
                sendError(res, err);
            }
        },
    };
}
