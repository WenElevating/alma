/**
 * 供应商管理的线上形状（wire minor 36）。
 *
 * 手机上的供应商页只做三件事：看目录、看用量、点进某一家看详情。目录本身与
 * 会话无关（不需要 `session_id`），所以这里走设备作用域；额度是另一条线，
 * 没有真实来源之前不宣告能力位、也不发请求。
 *
 * 口径约定：
 * - 用量只有「每个会话的累计 token」这一个来源（宿主 `tokenUsage` 投影），
 *   没有按天/按月的历史，所以这里只给**累计**与按供应商的占比，不给趋势；
 * - 任何一家读不到用量时 `complete: false`，客户端据此整块不显示，不拿残缺数据
 *   凑一个比例。
 *
 * @module mobile-protocol/providers
 */
import { id, object } from './validation.ts';

/** 宿主宣告"能列供应商目录"的能力位：`providers` RPC 存在。 */
export const PROVIDER_CATALOG_CAPABILITY = 'provider-catalog';

/** 宿主宣告"能给累计用量占比"的能力位：`usageOverview` RPC 存在。 */
export const USAGE_OVERVIEW_CAPABILITY = 'usage-overview';

/** 一家供应商当前能不能用；宿主只区分"目录列得出来 / 列不出来"。 */
export type ProviderAvailability = 'ready' | 'unavailable';

/** 目录里的一行。 */
export interface ProviderRow {
    /** 供应商标识，与会话设置里的 `provider` 同源。 */
    id: string;

    /** 展示名；宿主已本地化，客户端不再翻译。 */
    name: string;

    /** 目录里的模型数（用于概览与详情标题）。 */
    model_count: number;

    /** 是否可用；不可用时手机只在行尾写一个状态词。 */
    availability: ProviderAvailability;
}

/** `providers` 的返回值。 */
export interface ProvidersResult {
    /** 按展示名稳定排序，最多 `MAX_PROVIDERS` 行。 */
    providers: ProviderRow[];

    /** 宿主完成这次读取的时间（毫秒），用于客户端判断新鲜度。 */
    updated_at: number;
}

/** 单家供应商的模型行（详情页"模型"段）。 */
export interface ProviderModelRow {
    id: string;
    name: string;

    /** 思考强度档位；没有档位的模型不带这个字段。 */
    reasoning?: { efforts: { id: string; name: string }[]; default_effort?: string };
}

/** 一家供应商的累计用量；`sessions` 是贡献过用量的会话数。 */
export interface ProviderUsageTotals {
    input: number;
    output: number;
    sessions: number;
}

/** `providerDetail` 的返回值。 */
export interface ProviderDetailResult {
    provider: ProviderRow;
    models: ProviderModelRow[];

    /** 没有任何会话用过这家时缺省，界面不显示用量段。 */
    usage?: ProviderUsageTotals;

    /**
     * 额度（预留）：只有在宿主宣告 `provider-quota` 时才可能出现。
     *
     * 字段先占位，宿主尚未产出；手机解析时缺省即 `absent`，不画余额段。
     */
    quota?: QuotaFacet;
}

/** 用量占比的一段。 */
export interface UsageShareRow {
    id: string;

    /** 累计 token（输入三档 + 输出）。 */
    tokens: number;
}

/** `usageOverview` 的返回值。 */
export interface UsageOverviewResult {
    /** 所有会话的累计 token 合计；为 0 时客户端不画环。 */
    total: number;

    /** 按 token 降序；客户端取前四段，其余合并为"其他"。 */
    by_provider: UsageShareRow[];

    /** 认不出归属的 token（会话没记模型，或供应商已不在目录里）；已包含在 `total` 里。 */
    unattributed: number;

    /** 每一行的 token 数字是否都读全；只用于诊断，客户端不据此隐藏概览。 */
    complete: boolean;

    /** 宿主完成这次聚合的时间（毫秒）。 */
    updated_at: number;
}

/** 一次 `providers` 最多返回多少行；超出的目录按名称截断（本机不会有这么多）。 */
export const MAX_PROVIDERS = 200;

/**
 * 额度（余额）的**预留**能力位：名字先占住，当前任何宿主都不宣告。
 *
 * 为什么不直接挂进 minor 36 的能力阶梯：阶梯是按 minor 静态展开的，一旦写进去，
 * 所有声明 minor 36 的宿主（包括还没有余额来源的我们）都会"被宣告"支持余额，
 * 手机就会去画一个查不到的余额。等宿主真有一个 [QuotaSource] 产出真实数据，
 * 再单独把它加进阶梯（届时是 minor 37）。
 *
 * 留名字的收益：手机端与文档可以提前用同一个常量，不用等到那时才改名。
 */
export const PROVIDER_QUOTA_CAPABILITY = 'provider-quota';

/** 金额：整数最小单位 + 币种，避免浮点累加误差。 */
export interface Money {
    /** ISO 4217 币种代码，例如 `CNY`。 */
    currency: string;

    /** 最小单位（分）：`128.40` 元 → `12840`。 */
    minor: number;
}

/** 一次成功额度读数的快照；错误态里也用它保留上次成功值。 */
export interface QuotaOk {
    balance: Money;

    /** 本期已用；宿主不给就不画进度。 */
    used?: Money;

    /** 本期预算；缺省表示这家没有预算概念。 */
    limit?: Money;

    /** 下次重置时间（ISO 8601）；缺省表示宿主没说。 */
    reset_at?: string;

    /** 这次读数的时间（ISO 8601）。 */
    updated_at: string;

    /** 数据来自供应商接口还是本机会话统计；展示层据此措辞。 */
    source: 'provider' | 'session';
}

/**
 * 额度五态联合（wire 预留，minor 36 不宣告）。
 *
 * 不变量：额度**恒有值**，永不 nullable——没有数据时是 `absent`，查不到是
 * `unsupported`，失败是 `error` 且尽量带 `last_ok`。调用方只需处理这五种状态。
 */
export type QuotaFacet =
    | ({ state: 'ok' } & QuotaOk)
    | { state: 'loading'; started_at: string; previous?: QuotaOk }
    | { state: 'unsupported' }
    | { state: 'error'; message: string; last_ok?: QuotaOk }
    | { state: 'absent' };

/**
 * 校验 `providerDetail` 读取请求。
 *
 * @param value 未受信任的请求体。
 * @returns 规范化后的供应商标识。
 */
export function parseProviderDetailRequest(value: unknown): { provider_id: string } {
    const request = object(value);
    return { provider_id: id(request.provider_id) };
}
