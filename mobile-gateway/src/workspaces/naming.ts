// 工作区目录名的单段校验：宿主不接收路径，只接收一个名字。
import { fail } from '../../protocol/src/index.ts';

/** 名字里不允许出现的字符：路径分隔符与 Windows 通配符/驱动器冒号。 */
const FORBIDDEN = /[/\\:*?"<>|]/;

/** 单段目录名上限：与宿主文件系统常见的 255 字节预算留余量。 */
export const MAX_WORKSPACE_NAME = 64;

/** 是否含控制字符（换行、NUL 等）；不用正则字面量，避免 linter 的 no-control-regex。 */
function hasControlCharacter(value: string): boolean {
    for (const character of value) {
        const code = character.codePointAt(0) ?? 0;
        if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
}

/**
 * 校验并返回可用的目录名。
 *
 * - 前后空白、`.`、`..` 直接拒绝（避免隐藏目录与路径穿越）；
 * - 分隔符、通配符、控制字符拒绝；
 * - Windows 保留名（CON/NUL 等）交由宿主 `mkdir` 失败后映射为同一错误码。
 * @param value - 未信任的入参。
 * @returns 原样（已做空白校验）的目录名。
 */
export function validateWorkspaceName(value: unknown): string {
    if (typeof value !== 'string') return fail('WORKSPACE_NAME_INVALID');
    const name = value;
    if (name.length === 0 || name.length > MAX_WORKSPACE_NAME) return fail('WORKSPACE_NAME_INVALID');
    if (name !== name.trim()) return fail('WORKSPACE_NAME_INVALID');
    if (name === '.' || name === '..') return fail('WORKSPACE_NAME_INVALID');
    if (FORBIDDEN.test(name) || hasControlCharacter(name)) return fail('WORKSPACE_NAME_INVALID');
    return name;
}
