import { Buffer } from 'node:buffer';
import { fail, id, object } from '../../protocol/src/index.ts';

/**
 * 目录分页的单页字节预算。
 *
 * 手机单次 RPC 响应只收 256 KiB + 8 KiB；会话摘要的标题长度宿主侧没有上限，
 * 只按条数切页时，长标题能把一页顶到上限之外，整轮目录读取会被手机拒收。
 * 预算给响应信封留了余量；单条再大也至少放进一条，分页不会卡死。
 */
export const DIRECTORY_PAGE_BYTE_BUDGET = 192 * 1024;

/** 分页链标识与游标之间的分隔符；`id()` 的字符集不含它，所以两者不会混淆。 */
const CHAIN_SEPARATOR = '~';
/** 分页链标识的形态：宿主生成的 UUID。 */
const CHAIN_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * 一次分页读取的游标。
 *
 * `chain` 是宿主为**同一次逻辑读取**铸造的标识：带着它回来的后续页可以复用
 * 首屏那份快照，不必每一页都把整份列表重算一遍。`null` 表示没有链——首屏、
 * 老客户端、链已过期，或宿主重启后 token 不再可解析，都走这条路。
 */
export interface PageCursor {
    /** 分页链标识；null 表示调用方没带链。 */
    readonly chain: string | null;
    /** 宿主排序键游标：上一次返回的最后一项标识。 */
    readonly cursor: string;
}

/**
 * 解析分页 token。
 *
 * token 对客户端始终不透明：新宿主发 `chain~cursor`，客户端原样回传即可。链段不是
 * UUID 时**整条 token 按游标**解释——老宿主发的裸游标、宿主重启后客户端手里的另一种
 * 形状，都退化成"按游标重新权威读并切片"，不报错把列表卡死。反过来，带 `~` 却连
 * 前缀都不合法、或游标为空的 token，任何宿主都不会铸出来，按 INVALID_REQUEST 拒绝。
 */
export function readPageCursor(request: unknown): PageCursor {
    const r = request === undefined ? {} : object(request);
    const raw = r.page_token;
    if (raw === undefined || raw === null) return { chain: null, cursor: '' };
    if (typeof raw !== 'string') return fail('INVALID_REQUEST');
    const separator = raw.indexOf(CHAIN_SEPARATOR);
    if (separator > 0) {
        const head = raw.slice(0, separator);
        if (CHAIN_PATTERN.test(head)) return { chain: head, cursor: id(raw.slice(separator + 1)) };
    }
    return { chain: null, cursor: id(raw) };
}

/**
 * 切一页已授权的值。
 *
 * `chain` 由调用方传入时，下一页 token 会带上它，让后续页回到同一份快照；
 * 省略时保持原来的纯游标 token（工作区等不承担全量重算的列表照旧）。
 *
 * `maxPageSize` 是这一处接受的 `page_size` 上限，省略时为 100。`byteBudget`
 * 给出时，本页所有行的 JSON 字节数超过它就提前切页（至少放一条）——条数上限
 * 调高之后必须有这一道，否则长标题能把一页顶到手机单次响应的上限之外。
 * @param items - 待切片的全部已授权行。
 * @param request - 请求里的 `page_size` 与 `page_token`。
 * @param identity - 行的稳定标识，同时作排序键与游标。
 * @param chain - 分页链标识；省略时下一页 token 不带链。
 * @param maxPageSize - 接受的 `page_size` 上限。
 * @param byteBudget - 本页的字节预算；省略时只按条数切。
 * @returns 本页的行与下一页 token。
 */
export function page<T>(items: readonly T[], request: unknown, identity: (item: T) => string, chain?: string, maxPageSize = 100, byteBudget?: number) {
    const r = request === undefined ? {} : object(request);
    const size = r.page_size ?? 50;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > maxPageSize) return fail('INVALID_REQUEST');
    const cursor = readPageCursor(request).cursor;
    const sorted = items.filter(item => identity(item) > cursor).sort((a, b) => (identity(a) < identity(b) ? -1 : identity(a) > identity(b) ? 1 : 0));
    const selected = byteBudget === undefined ? sorted.slice(0, size) : fitByteBudget(sorted, size, byteBudget);
    const next = sorted.length > selected.length ? identity(selected.at(-1)!) : null;
    if (next === null) return { items: selected, next_page_token: null };
    return { items: selected, next_page_token: chain === undefined ? next : `${chain}${CHAIN_SEPARATOR}${next}` };
}

/**
 * 按条数与序列化字节数双重上限取一页。
 *
 * 字节数按这一页在线上的样子计：每条 JSON 的 UTF-8 长度加分隔符，再加括号。
 * 第一条不受预算约束——单条再大也切不开，不放进去分页就永远停在原地。
 * @param sorted - 已按游标排好、且排在游标之后的行。
 * @param size - 条数上限。
 * @param byteBudget - 本页的字节预算。
 * @returns 本页的行，按顺序。
 */
function fitByteBudget<T>(sorted: readonly T[], size: number, byteBudget: number): T[] {
    const selected: T[] = [];
    // 2 是数组的一对括号；每条多算的一个字节是它前面的逗号（首条的逗号实为左括号，多算不少算）。
    let bytes = 2;
    for (const item of sorted) {
        if (selected.length >= size) {
            return selected;
        }
        const itemBytes = Buffer.byteLength(JSON.stringify(item)) + 1;
        if (selected.length > 0 && bytes + itemBytes > byteBudget) {
            return selected;
        }
        selected.push(item);
        bytes += itemBytes;
    }
    return selected;
}
