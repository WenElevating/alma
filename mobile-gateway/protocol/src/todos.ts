/**
 * 任务清单（todo）的线上形状（wire minor 27）。
 *
 * 事实来源只有宿主会话里的 `todo/write`：每次写入是**整张表**覆盖，最后一条为准，
 * 所以这里没有 id、优先级或 activeForm，条目顺序就是作者顺序。客户端只读展示，
 * 不提供勾选或编辑；新增字段一律可选，老宿主不发这个字段时客户端整块不渲染。
 */

/** 一条任务的生命周期状态；宿主只认这三种。 */
export type TaskStatus = 'pending' | 'in_progress' | 'completed';

/** 快照里的一行：一句可读的任务描述 + 三态。 */
export interface TaskItem {
    /** 任务描述；宿主已折叠换行并截断，客户端不再二次加工。 */
    content: string;
    status: TaskStatus;
}

/** 一次整体快照：`todos` 为当前全表，超量截断时带 `truncated`。 */
export interface TodoSnapshot {
    todos: TaskItem[];
    /** 条目数超过上限被截断；客户端据此知道列表不完整。 */
    truncated?: true;
}

/** 单次快照最多接受多少条；超出的部分截断，不报错。 */
export const MAX_TODO_ITEMS = 100;

/** 单条最多保留多少字符（按 UTF-16 码元）；超出用省略号收尾。 */
export const MAX_TODO_CONTENT = 160;

const STATUSES: readonly TaskStatus[] = ['pending', 'in_progress', 'completed'];

/** 判断宿主给的状态是否在契约内；未知状态一律丢弃该条，不猜默认值。 */
function statusOf(value: unknown): TaskStatus | null {
    return typeof value === 'string' && (STATUSES as readonly string[]).includes(value) ? (value as TaskStatus) : null;
}

/**
 * 把宿主的一条记录折成可展示的一行。
 *
 * 内容里的换行与连续空白折叠成单个空格：桌面端就是这么排的，手机照抄排版即可，
 * 不必在渲染层再处理一遍。空内容或状态不合法时返回 null，由调用方丢弃。
 */
function itemOf(value: unknown): TaskItem | null {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const status = statusOf(record.status);
    if (status === null) return null;
    if (typeof record.content !== 'string') return null;
    const content = record.content.replace(/\s+/gu, ' ').trim();
    if (content === '') return null;
    return {
        // The protocol package cannot import host helpers; discard a high surrogate at the truncation boundary.
        content: content.length <= MAX_TODO_CONTENT ? content : `${content.slice(0, MAX_TODO_CONTENT - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`,
        status,
    };
}

/**
 * 解析一次整表快照。
 *
 * 容错边界：不是数组（字段缺失、投影还没算出来）返回 null，表示“这次没有信息”，
 * 客户端保留上一次的值；数组里个别条目坏掉只丢那一条，其余照常展示。
 */
export function parseTodos(value: unknown): TodoSnapshot | null {
    if (!Array.isArray(value)) return null;
    const todos: TaskItem[] = [];
    let truncated = false;
    for (const entry of value) {
        const item = itemOf(entry);
        if (item === null) continue;
        if (todos.length >= MAX_TODO_ITEMS) {
            truncated = true;
            break;
        }
        todos.push(item);
    }
    return truncated ? { todos, truncated: true } : { todos };
}
