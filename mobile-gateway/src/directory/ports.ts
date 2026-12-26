// 目录推送的宿主侧端口：把"变更从哪来"和"数据从哪读"都挡在状态机外面。
//
// 为什么是三条端口：
// - `DirectoryChangeSource`：DSH 用 cordis 事件（`session/*`、`agent/*`）打脏；
//   zcode 或其它宿主可以换成自己的进程事件，状态机一行都不用改。
// - `DirectoryReader.all()`：**权威全量**。冷启动、对账、工作区重建都靠它，
//   所以它不能返回"过期后后台刷新"的旧快照——那会让状态机把读前的快照铸成更"新"的序号。
// - `DirectoryReader.some()`：定向读，热路径（每次 flush 一次）。必须逐会话回答
//   "读到了 / 确认不存在 / 读取失败"，否则半截成功数组会被误当成"会话被删除"。
import type { DirectoryRow, DirectoryWorkspace } from '../../protocol/src/index.ts';

/**
 * 变更原因：决定这次要读多重的数据，也用于日志与测试断言。
 *
 * - `turn`：运行态相关（turn/start、turn/end、流式输出、工具事件、`agent/status`）。
 *   只影响 `run_state`/`updated_at`，读「状态档」即可，不必重算标题与展示投影。
 * - `approval`：审批数变化，同样落在状态档。
 * - `created` / `disposed` / `workspace`：成员可用性变化，必须整行重读。
 *   `agent/created`、`agent/disposed` 也走这两档：Agent 销毁不等于 Session 删除，
 *   只有整行读确认"宿主列表里也没有它"才算成员消失。
 * - `display`：标题/计划/任务清单/队列等展示字段变化，整行重读。
 * - `session-event`：未分类的遗留值（外部适配器）。按最保守的整行重读处理。
 */
export type ChangeReason = 'turn' | 'approval' | 'display' | 'created' | 'disposed' | 'workspace' | 'session-event';

/**
 * 定向读的档位。
 *
 * `state` 只保证 `run_state` / `pending_approvals` / `updated_at` 是新的，
 * 其余字段由状态机沿用缓存里的上一行——宿主因此不必为一次流式输出重算投影。
 */
export type DirectoryRowTier = 'state' | 'display';

/**
 * 一次定向读的逐会话结果。
 *
 * 三个集合互斥且含义固定，调用方按它们决定提交还是重试：
 * - `rows`：读成功、可以提交的完整行（状态档允许只带易变字段）。
 * - `missing`：宿主**确认**这条会话已不存在，可以删除成员。
 * - `failed`：这次读失败（含"宿主根本没回答这条 id"）。必须保留旧行等待重试，
 *   绝不能当成缺失——把读取失败写成删除，列表上就是会话凭空消失。
 *
 * 请求了却既不在 `rows` 也不在 `missing` 的 id 由状态机按 `failed` 处理；
 * 实现方应尽量显式列出，便于日志定位。
 */
export interface DirectoryRowsResult {
    readonly rows: readonly DirectoryRow[];
    readonly missing?: readonly string[];
    readonly failed?: readonly string[];
}

/**
 * 目录数据健康度（宿主读取是否还在产出）。
 *
 * 只描述"读取"，不描述运输：心跳/连接存活由传输层回答。推送层用它决定
 * 还要不要继续发心跳——宿主读不出来的时候继续发，等于宣称数据是新鲜的。
 */
export interface DirectoryHealth {
    /** 最近一次成功读（全量或定向）完成的时刻；从未成功过为 null。 */
    readonly lastSuccessAt: number | null;
    /** 连续失败次数；任何一次成功读都会清零。 */
    readonly consecutiveFailures: number;
}

export interface DirectoryChangeSource {
    /**
     * 注册打脏回调；`sessionId === null` 表示"工作区级/全量级"变更。
     * 返回取消订阅函数。实现方**不得**在这里做任何 I/O。
     */
    onDirty(cb: (sessionId: string | null, reason: ChangeReason, at?: number) => void): () => void;
}

export interface DirectoryReader {
    /** 工作区列表；只随工作区增删改名变化。 */
    workspaces(): Promise<DirectoryWorkspace[]>;
    /**
     * 权威全量行读取（冷启动、对账、工作区重建）。
     *
     * 契约：
     * - 必须是**本次宿主计算**的结果，不得返回 SWR/缓存旧值；
     * - 行必须已含 `run_state` 与 `pending_approvals`（审批优先于 running）；
     * - 读不出来**抛错**。调用方据此保留旧快照并发起退避重试，绝不发半截增量。
     */
    all(): Promise<DirectoryRow[]>;
    /**
     * 定向读：只读这几条，逐会话给出结果。
     *
     * @param ids 要读的会话 id；不会为空（空集合由调用方短路）。
     * @param touchedAt 变更源带来的事件时间，定向读拿不到准确 `updated_at` 时用它兜底；
     *   状态机会取 `max(行里的 updated_at, touchedAt)`，不会让时间倒流。
     * @param tier `state` 时允许只填易变字段（`run_state`/`pending_approvals`/`updated_at`），
     *   展示字段可留空；状态机会用缓存里的上一行补齐。`display` 必须给完整行。
     */
    some(ids: readonly string[], touchedAt: ReadonlyMap<string, number>, tier: DirectoryRowTier): Promise<DirectoryRowsResult>;
    /**
     * 丢弃宿主侧的会话列表缓存（可选）。
     *
     * 工作区刚注册时，之前"无工作区归属"的会话要能被重新归属；宿主列表常带
     * 秒级 TTL，不主动失效就会让新工作区的行晚一拍才出现。没有缓存可以不实现。
     */
    invalidate?(): void;
}
