/**
 * Alma 错误 → `mobile.v1` 协议错误。
 *
 * 只暴露稳定的协议码，不把 Alma 的响应正文、路径或内部错误信息带给手机。
 * 调用方按场景传入 404 的语义（会话不存在用 `SESSION_NOT_FOUND`，其他用
 * `NOT_FOUND`）。非 Alma 错误按 `UNAVAILABLE`/`INTERNAL_ERROR` 收敛。
 *
 * @module dsh-remote/integrations/alma/errors
 */
import { ProtocolError, fail } from '../../../../protocol/src/index.ts';
import { AlmaHttpError } from '../client/http.ts';

/** 404 的语义选择。 */
export type AlmaNotFoundCode = 'SESSION_NOT_FOUND' | 'NOT_FOUND' | 'WORKSPACE_NOT_FOUND' | 'APPROVAL_NOT_FOUND' | 'QUESTION_NOT_FOUND';

/**
 * 把 Alma 调用错误映射为协议错误并抛出。
 *
 * @param error - 捕获到的异常。
 * @param notFound - 404 时使用的协议码，默认 `NOT_FOUND`。
 * @returns 不返回（总是抛出）。
 */
export function throwAlmaError(error: unknown, notFound: AlmaNotFoundCode = 'NOT_FOUND'): never {
    if (error instanceof ProtocolError) throw error;
    if (error instanceof AlmaHttpError) {
        switch (error.status) {
            case 400:
                return fail('INVALID_REQUEST');
            case 401:
                return fail('UNAUTHORIZED');
            case 403:
                return fail('FORBIDDEN');
            case 404:
                return fail(notFound);
            case 409:
                return fail('UNAVAILABLE');
            case 413:
                return fail('PAYLOAD_TOO_LARGE');
            case 429:
                return fail('RATE_LIMITED');
            default:
                if (error.code === 'ABORTED') return fail('UNAVAILABLE');
                if (error.code === 'TIMEOUT') return fail('UNAVAILABLE');
                return fail('UNAVAILABLE');
        }
    }
    return fail('UNAVAILABLE');
}
