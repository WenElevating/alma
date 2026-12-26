// 宿主身份（「这是哪台电脑」）：一个安装级稳定 ID 加一个人类可读的名字。
//
// 为什么单独成模块：hello、诊断面板和未来的改名入口都要读同一份事实，而它们都不该
// 知道名字从哪来（OS 主机名 / 配置 / 面板改名）。这里只做纯计算，不碰数据库与网络，
// 由 `application.ts` 注入来源，测试可以直接构造。
import { hostname as osHostname } from 'node:os';
import type { HostIdentity } from '../../protocol/src/index.ts';

/**
 * 名字上限（Unicode 码位）。
 *
 * 按码位而不是 UTF-16 单元截断：中文/emoji 主机名被截一半会变成替换符，
 * 手机上显示成乱码比显示短名字更糟。
 */
export const HOST_NAME_MAX = 64;

/**
 * 需要剔除的码位：C0/C1 控制符、零宽与 bidi 覆盖符、BOM。
 *
 * 用码位判断而不是正则：这些字符会出现在展示文本与语义标签里，控制符会让排版
 * 错乱，bidi 覆盖符还能伪装成别的名字；正则字面量反过来会被 lint 拦下。
 * @param codePoint - 单个码位。
 * @returns 是否应替换成空格。
 */
function isUnsafeCodePoint(codePoint: number): boolean {
    return (
        codePoint < 0x20 ||
        (codePoint >= 0x7f && codePoint <= 0x9f) ||
        (codePoint >= 0x200b && codePoint <= 0x200f) ||
        (codePoint >= 0x202a && codePoint <= 0x202e) ||
        (codePoint >= 0x2060 && codePoint <= 0x206f) ||
        codePoint === 0xfeff
    );
}

/**
 * 清洗一个候选名字。
 *
 * 规则：非字符串→空串；控制/格式符→空格；连续空白→一个空格；去首尾空白；
 * 按码位截断到 {@link HOST_NAME_MAX}。
 * @param raw - 任意来源的候选值（配置、数据库、OS）。
 * @returns 可直接下发的展示名；没有可用字符时返回空串。
 */
export function sanitizeHostName(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    let replaced = '';
    for (const character of raw) {
        const codePoint = character.codePointAt(0) ?? 0;
        replaced += isUnsafeCodePoint(codePoint) ? ' ' : character;
    }
    const cleaned = replaced.replace(/\s+/gu, ' ').trim();
    if (cleaned === '') return '';
    return [...cleaned].slice(0, HOST_NAME_MAX).join('').trim();
}

/**
 * 读取 OS 主机名。
 *
 * `os.hostname()` 在极端环境（被裁剪的容器、异常权限）可能抛错；宿主身份只是展示
 * 信息，读不到就退化成空串，绝不能让插件启动失败。
 * @returns 原始主机名；读取失败为空串。
 */
export function readOsHostname(): string {
    try {
        return osHostname();
    } catch {
        return '';
    }
}

/** 构造宿主身份所需的来源；全部由调用方提供，便于测试与替换。 */
export interface HostIdentitySource {
    /** 安装级稳定 ID（桌面库 `metadata.desktop_id`）。 */
    id: string;
    /** 宿主平台标记；缺省 `process.platform`。 */
    platform?: string;
    /** 部署配置里的覆盖名（`desktopName`）。 */
    configuredName?: string;
    /** 面板改名后落库的名字（`metadata.desktop_name`）。 */
    storedName?: string;
    /** OS 主机名。 */
    osName?: string;
}

/** 身份句柄：读快照与改名。 */
export interface HostIdentityHandle {
    snapshot(): HostIdentity;
    /** 写入一个展示名；空串表示清除存储名、回落到配置/OS。 */
    rename(raw: unknown): HostIdentity;
}

/**
 * 创建宿主身份句柄。
 *
 * 优先级：面板存储名 > 配置覆盖名 > OS 主机名 > 空串。面板改名是最新的人工意图，
 * 因此放在最前；配置名用于无人值守部署；OS 名是默认值。
 * @param source - 身份来源。
 * @returns 可反复读取的句柄；`rename` 只改内存，落库由调用方负责。
 */
export function createHostIdentity(source: HostIdentitySource): HostIdentityHandle {
    const platform = source.platform ?? process.platform;
    const fallback = sanitizeHostName(source.configuredName) || sanitizeHostName(source.osName);
    let stored = sanitizeHostName(source.storedName);
    const name = (): string => stored || fallback;
    return {
        snapshot: () => ({ id: source.id, name: name(), platform }),
        rename(raw: unknown) {
            stored = sanitizeHostName(raw);
            return { id: source.id, name: name(), platform };
        },
    };
}
