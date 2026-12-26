// 目录推送帧（wire minor 17）：把"工作区 + 会话状态"从轮询改成增量推送。
//
// 设计约束（这三条决定了它能一直长大）：
// 1. 首帧 `snapshot` 是**权威全量**，之后只有 `delta`；客户端永远可以用一条
//    snapshot 重建，不需要"猜"任何中间态；
// 2. `delta.upsert` 是**完整行**而不是补丁表达式：字段少（只够列表渲染），
//    加字段时老客户端忽略、不需要新能力位；
// 3. 客户端必须忽略未知 `type`：先发后支持是允许的。
import { ProtocolError } from './error.ts';

export type DirectoryRunState = 'idle' | 'running' | 'waiting_approval' | 'unknown';

/** 列表渲染需要的最小行；相对时间由客户端按 `updated_at` 自己算。 */
export interface DirectoryRow {
    session_id: string;
    workspace_id: string;
    title: string;
    updated_at: number;
    run_state: DirectoryRunState;
    pending_approvals?: number;
    blank?: boolean;
    /** 子智能体会话：列表不按工作区展开，客户端据此过滤。 */
    subagent?: boolean;
    /**
     * 最近一轮的结束事实（wire minor 18）。宿主只报事实，不解释"该不该提醒"；
     * 缺席表示宿主还没看见过该会话的结束（新会话、或老宿主）。
     */
    last_turn?: TurnOutcome;
}

/**
 * 一轮的结束事实。
 *
 * `seq` 是 `turn/end` 事件的序号：客户端用它做去重身份（同一轮只提醒一次，
 * 跨重启也有效）。`kind` 是白名单，新增取值要走一档 minor。
 */
export interface TurnOutcome {
    seq: number;
    kind: TurnOutcomeKind;
    at: number;
    /** `failed` 时的错误码（如 `TOOL_ACTIVATION_FAILED` / `UNKNOWN`）。 */
    code?: string;
    /** `failed` 时的一句话；宿主截断后下发，客户端只展示。 */
    message?: string;
}

export type TurnOutcomeKind = 'completed' | 'failed' | 'aborted' | 'blocked' | 'max_tokens' | 'interrupted';

export const TURN_OUTCOME_KINDS: readonly TurnOutcomeKind[] = ['completed', 'failed', 'aborted', 'blocked', 'max_tokens', 'interrupted'];

export interface DirectoryWorkspace {
    workspace_id: string;
    title: string;
    /** 工作区根目录绝对路径（wire 19）；老宿主缺省。 */
    path?: string;
}

/** 宿主实例标识：变了就说明宿主重启过，客户端必须重新要快照。 */
export interface DirectorySnapshot {
    type: 'directory.snapshot';
    v: 1;
    host_instance_id: string;
    seq: number;
    workspaces: DirectoryWorkspace[];
    sessions: DirectoryRow[];
}

export interface DirectoryDelta {
    type: 'directory.delta';
    v: 1;
    seq: number;
    upsert: DirectoryRow[];
    remove: string[];
    generation?: string;
}

export interface DirectoryHeartbeat {
    type: 'directory.heartbeat';
    v: 1;
    seq: number;
    at: number;
    generation?: string;
}

/** 宿主要求客户端丢弃本地状态重新开始（缓冲越界 / 变更超预算）。 */
export interface DirectoryResync {
    type: 'directory.resync';
    v: 1;
    reason: string;
    generation?: string;
}

/** A v2 scan has applied every projected change through this fixed waterline. */
export interface DirectoryCurrent {
    type: 'directory.current';
    v: 2;
    generation: string;
    seq: number;
}

/** A negotiated v2 snapshot is published only after its matching end frame. */
export interface DirectorySnapshotPart {
    type: 'directory.snapshot_begin' | 'directory.snapshot_chunk' | 'directory.snapshot_end';
    v: 2;
    generation: string;
    snapshot_id: string;
    seq: number;
    index: number;
    workspaces: DirectoryWorkspace[];
    sessions: DirectoryRow[];
}

export type DirectoryFrame = DirectorySnapshot | DirectoryDelta | DirectoryHeartbeat | DirectoryResync | DirectorySnapshotPart | DirectoryCurrent;

export interface DirectoryRequest {
    /** 断线重连时的续传点；缺省表示要一份新快照。 */
    since_seq?: number;
    /** Only negotiated clients may opt into atomic chunked snapshots. */
    v?: 2;
    generation?: string;
    cursor?: number;
    /** 客户端目录流实例；仅在 `stream-heartbeat` 能力下发送，用于心跳归属。 */
    stream_id?: string;
}

/** 帧大小上限：一条 delta 不该把手机端单帧解析预算撑爆。 */
export const MAX_DIRECTORY_FRAME_BYTES = 64 * 1024;
/** Sum of UTF-8 JSON bytes for begin/chunk/end, excluding transport wrappers/newlines. */
export const MAX_DIRECTORY_SNAPSHOT_BYTES = 8 * 1024 * 1024;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const failFrame = (reason: string): never => {
    throw new ProtocolError('INVALID_REQUEST', `directory frame: ${reason}`);
};

/** 断言是普通对象并返回它（TS 的窄化在跨语句时容易丢，这里收口成一次）。 */
function record(input: unknown, reason: string): Record<string, unknown> {
    if (!isObject(input)) return failFrame(reason);
    return input;
}

/** Only known row states have a stable cross-language directory meaning. */
function runState(value: unknown): DirectoryRunState {
    if (value === 'idle' || value === 'running' || value === 'waiting_approval' || value === 'unknown') {
        return value;
    }
    return failFrame('run_state');
}

/** JSON Schema string lengths count Unicode codepoints rather than UTF-16 code units. */
function text(value: unknown, max = 400): string {
    if (typeof value !== 'string' || Array.from(value).length > max) failFrame('directory row text');
    return value as string;
}

/** Timestamps use integer milliseconds that Dart and JavaScript can represent exactly. */
function stamp(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) failFrame('directory row updated_at');
    return value as number;
}

/** 解析一轮结束事实；拒绝坏值而不是猜（它是通知的去重身份）。 */
export function parseTurnOutcome(input: unknown): TurnOutcome {
    const value = record(input, 'turn outcome');
    const seq = value.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) failFrame('turn outcome seq');
    const kind = value.kind;
    if (typeof kind !== 'string' || !TURN_OUTCOME_KINDS.includes(kind as TurnOutcomeKind)) {
        failFrame('turn outcome kind');
    }
    const at = value.at;
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) failFrame('turn outcome at');
    const outcome: TurnOutcome = {
        seq: seq as number,
        kind: kind as TurnOutcomeKind,
        at: at as number,
    };
    const code = value.code;
    if (typeof code === 'string') outcome.code = text(code, 80);
    else if (code !== undefined) failFrame('turn outcome code');
    const message = value.message;
    if (typeof message === 'string') outcome.message = text(message, 160);
    else if (message !== undefined) failFrame('turn outcome message');
    return outcome;
}

export function parseDirectoryRow(input: unknown): DirectoryRow {
    const value = record(input, 'directory row');
    const row: DirectoryRow = {
        session_id: identity(value.session_id),
        workspace_id: identity(value.workspace_id),
        title: text(value.title),
        updated_at: stamp(value.updated_at),
        run_state: runState(value.run_state),
    };
    const pending = value.pending_approvals;
    if (typeof pending === 'number') {
        if (!Number.isSafeInteger(pending) || pending < 0) failFrame('directory row pending_approvals');
        row.pending_approvals = pending;
    } else if (pending !== undefined) {
        failFrame('directory row pending_approvals');
    }
    const blank = value.blank;
    if (typeof blank === 'boolean') row.blank = blank;
    else if (blank !== undefined) failFrame('directory row blank');
    const subagent = value.subagent;
    if (typeof subagent === 'boolean') row.subagent = subagent;
    else if (subagent !== undefined) failFrame('directory row subagent');
    const lastTurn = value.last_turn;
    if (lastTurn !== undefined) row.last_turn = parseTurnOutcome(lastTurn);
    return row;
}

export function parseDirectoryRequest(input: unknown): DirectoryRequest {
    const value = record(input, 'request');
    if (value.v !== undefined && value.v !== 1 && value.v !== 2) {
        failFrame('unsupported version');
    }
    const streamId = value.stream_id === undefined ? undefined : identity(value.stream_id);
    if (value.v === 2) {
        const result: DirectoryRequest = { v: 2 };
        if (streamId !== undefined) {
            result.stream_id = streamId;
        }
        if (value.generation !== undefined) {
            result.generation = text(value.generation, 200);
            if (result.generation.length === 0) {
                failFrame('generation');
            }
        }
        if (value.cursor !== undefined) {
            if (typeof value.cursor !== 'number' || !Number.isSafeInteger(value.cursor) || value.cursor < 0 || result.generation === undefined) {
                failFrame('cursor');
            }
            result.cursor = value.cursor as number;
        }
        if ((result.generation === undefined) !== (result.cursor === undefined)) {
            failFrame('generation/cursor pair');
        }
        return result;
    }
    if (value.generation !== undefined || value.cursor !== undefined) {
        failFrame('v2 cursor requires v2');
    }
    const since = value.since_seq;
    if (since === undefined) {
        return streamId === undefined ? {} : { stream_id: streamId };
    }
    if (typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0) failFrame('since_seq');
    return {
        since_seq: since as number,
        ...(streamId === undefined ? {} : { stream_id: streamId }),
    };
}

/** Serialized inner-frame bytes are the common TS/Dart resource-budget unit. */
export function directoryFrameBytes(frame: unknown): number {
    return new TextEncoder().encode(JSON.stringify(frame)).byteLength;
}

/** Require an exact safe, non-negative scan position or chunk index. */
function sequence(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        return failFrame('sequence');
    }
    return value;
}

/** Snapshot identifiers and generation tokens are non-empty bounded opaque strings. */
function identity(value: unknown): string {
    const result = text(value, 200);
    if (result.length === 0) {
        failFrame('empty identity');
    }
    return result;
}

/** Decode a complete list or reject it; dropping a bad row would corrupt its scan cursor. */
function entries<T>(value: unknown, parse: (entry: unknown) => T): T[] {
    if (!Array.isArray(value)) {
        return failFrame('array');
    }
    return value.map(parse);
}

/** Workspace projection is shared by v1 baseline and every v2 snapshot chunk. */
export function parseDirectoryWorkspace(input: unknown): DirectoryWorkspace {
    const value = record(input, 'workspace');
    const result: DirectoryWorkspace = { workspace_id: identity(value.workspace_id), title: text(value.title) };
    if (value.path !== undefined) {
        result.path = text(value.path, 32_768);
    }
    return result;
}

/** Validate known directory frames; unknown future frame types remain safely ignorable. */
export function parseDirectoryFrame(input: unknown): DirectoryFrame | undefined {
    const value = record(input, 'frame');
    const type = value.type;
    const known = [
        'directory.snapshot',
        'directory.delta',
        'directory.heartbeat',
        'directory.resync',
        'directory.current',
        'directory.snapshot_begin',
        'directory.snapshot_chunk',
        'directory.snapshot_end',
    ];
    if (!known.includes(type as string)) {
        return undefined;
    }
    if (directoryFrameBytes(input) > MAX_DIRECTORY_FRAME_BYTES) {
        throw new ProtocolError('SLOW_CONSUMER', 'directory frame too large');
    }
    if (type === 'directory.snapshot_begin' || type === 'directory.snapshot_chunk' || type === 'directory.snapshot_end') {
        if (value.v !== 2) {
            return failFrame('snapshot version');
        }
        const result: DirectorySnapshotPart = {
            type,
            v: 2,
            generation: identity(value.generation),
            snapshot_id: identity(value.snapshot_id),
            seq: sequence(value.seq),
            index: sequence(value.index),
            workspaces: entries(value.workspaces, parseDirectoryWorkspace),
            sessions: entries(value.sessions, parseDirectoryRow),
        };
        if (type !== 'directory.snapshot_chunk' && (result.workspaces.length !== 0 || result.sessions.length !== 0)) {
            return failFrame('snapshot boundary payload');
        }
        if (type === 'directory.snapshot_begin' && result.index !== 0) {
            return failFrame('snapshot begin index');
        }
        return result;
    }
    if (type === 'directory.current') {
        if (value.v !== 2) {
            return failFrame('current version');
        }
        return { type, v: 2, generation: identity(value.generation), seq: sequence(value.seq) };
    }
    if (value.v !== 1) {
        return failFrame('frame version');
    }
    if (type === 'directory.snapshot') {
        return {
            type,
            v: 1,
            host_instance_id: identity(value.host_instance_id),
            seq: sequence(value.seq),
            workspaces: entries(value.workspaces, parseDirectoryWorkspace),
            sessions: entries(value.sessions, parseDirectoryRow),
        };
    }
    const generation = value.generation === undefined ? {} : { generation: identity(value.generation) };
    if (type === 'directory.resync') {
        return { type, v: 1, ...generation, reason: identity(value.reason) };
    }
    if (type === 'directory.heartbeat') {
        return { type, v: 1, ...generation, seq: sequence(value.seq), at: sequence(value.at) };
    }
    return {
        type: 'directory.delta',
        v: 1,
        ...generation,
        seq: sequence(value.seq),
        upsert: entries(value.upsert, parseDirectoryRow),
        remove: entries(value.remove, identity),
    };
}

/** 宿主发出前的自检：保证我们不会把一条自己都解析不了的帧推出去。 */
export function assertDirectoryFrame(frame: DirectoryFrame): DirectoryFrame {
    parseDirectoryFrame(frame);
    return frame;
}
