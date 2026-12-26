/**
 * 请求作用域：把「这一次设备请求」的关联标识放进 AsyncLocalStorage。
 *
 * `device-carrier` 在调用 gateway 前用 `runInRequestScope` 包住整段，
 * 日志 exporter 随后从 `currentRequestScope()` 读出 trace/span/rpc/device，
 * 给这段期间产生的**每一条**宿主日志盖上同样的标识 —— 跨插件的 trace 就靠它。
 *
 * @module dsh-remote/diagnostics/request-scope
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingHttpHeaders } from 'node:http';

/** 一次请求的关联标识。 */
export interface LogRequestScope {
    trace_id?: string;
    span_id?: string;
    parent_span_id?: string;
    rpc_id?: string;
    method?: string;
    device_id?: string;
    session_id?: string;
    command_id?: string;
}

/** 请求头名：手机端每次 RPC 带上当前 trace/span。 */
export const TRACE_HEADER = 'x-dsh-trace';
export const SPAN_HEADER = 'x-dsh-span';

/** 允许出现在关联字段里的字符集与长度；不合法一律忽略，不报错。 */
const TOKEN = /^[A-Za-z0-9._:-]{1,64}$/;

const storage = new AsyncLocalStorage<LogRequestScope>();

/** 当前异步上下文里的请求作用域。 */
export function currentRequestScope(): LogRequestScope | undefined {
    return storage.getStore();
}

/** 在请求作用域里执行。 */
export function runInRequestScope<T>(scope: LogRequestScope, run: () => T): T {
    return storage.run(scope, run);
}

/**
 * 把一个头值收敛成合法标识；非法返回 undefined。
 * @param value - 原始头值（可能是数组）。
 */
export function headerToken(value: string | string[] | undefined): string | undefined {
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw !== 'string') return undefined;
    return TOKEN.test(raw) ? raw : undefined;
}

/**
 * 从 HTTP 头解析 trace/span。
 * @param headers - 设备请求头。
 */
export function traceOfHeaders(headers: IncomingHttpHeaders): { trace_id?: string; span_id?: string } {
    const trace_id = headerToken(headers[TRACE_HEADER]);
    const span_id = headerToken(headers[SPAN_HEADER]);
    return { ...(trace_id === undefined ? {} : { trace_id }), ...(span_id === undefined ? {} : { span_id }) };
}

/**
 * 从 mux 的 open 帧解析 trace/span（WebSocket 帧里没有 HTTP 头）。
 * @param message - 已解析的帧。
 */
export function traceOfFrame(message: Record<string, unknown>): { trace_id?: string; span_id?: string } {
    const trace = headerToken(typeof message.trace === 'string' ? message.trace : undefined);
    const span = headerToken(typeof message.span === 'string' ? message.span : undefined);
    return { ...(trace === undefined ? {} : { trace_id: trace }), ...(span === undefined ? {} : { span_id: span }) };
}
