/**
 * 交付物文件类型表：元数据富化与设备侧读取路由共用的唯一来源。
 *
 * 为什么单独一份：`deliverables/presented` 里的 `mime`、`kind=text` 路由的文本判定、
 * 手机的查看器分派都必须对"这是什么类型"给出同一答案。三处各写一张表，迟早出现
 * "卡片说是文本、路由却拒读"的漂移。
 *
 * 这里只做扩展名 → MIME 的静态映射，不读文件、不解析内容；真正的二进制判定
 * （NUL、UTF-8）由路由在读到字节后做。
 *
 * @module dsh-remote/deliverables/file-kinds
 */

/** 单次文本预览的字节上限；超限按行截断后返回。 */
export const MAX_TEXT_BYTES = 512 * 1024;

/** 扩展名 → MIME；键统一小写、带点。 */
const MIME_BY_EXTENSION = new Map<string, string>([
    // 文档
    ['.md', 'text/markdown'],
    ['.markdown', 'text/markdown'],
    ['.txt', 'text/plain'],
    ['.log', 'text/plain'],
    ['.csv', 'text/csv'],
    ['.tsv', 'text/tab-separated-values'],
    // 结构化数据
    ['.json', 'application/json'],
    ['.jsonc', 'application/json'],
    ['.json5', 'application/json'],
    ['.yaml', 'application/yaml'],
    ['.yml', 'application/yaml'],
    ['.toml', 'application/toml'],
    ['.xml', 'application/xml'],
    ['.ini', 'text/plain'],
    ['.cfg', 'text/plain'],
    ['.conf', 'text/plain'],
    // Web
    ['.html', 'text/html'],
    ['.htm', 'text/html'],
    ['.css', 'text/css'],
    ['.scss', 'text/plain'],
    ['.less', 'text/plain'],
    ['.svg', 'image/svg+xml'],
    // 脚本与源码
    ['.js', 'text/javascript'],
    ['.mjs', 'text/javascript'],
    ['.cjs', 'text/javascript'],
    ['.jsx', 'text/javascript'],
    ['.ts', 'text/plain'],
    ['.tsx', 'text/plain'],
    ['.dart', 'text/plain'],
    ['.kt', 'text/plain'],
    ['.java', 'text/plain'],
    ['.py', 'text/plain'],
    ['.go', 'text/plain'],
    ['.rs', 'text/plain'],
    ['.c', 'text/plain'],
    ['.h', 'text/plain'],
    ['.cpp', 'text/plain'],
    ['.hpp', 'text/plain'],
    ['.cs', 'text/plain'],
    ['.rb', 'text/plain'],
    ['.php', 'text/plain'],
    ['.swift', 'text/plain'],
    ['.sql', 'text/plain'],
    ['.sh', 'text/x-shellscript'],
    ['.ps1', 'text/plain'],
    ['.bat', 'text/plain'],
    ['.cmd', 'text/plain'],
    ['.patch', 'text/x-diff'],
    ['.diff', 'text/x-diff'],
    // 图片（元数据用；字节仍走 workspace-images 路由）
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.webp', 'image/webp'],
    ['.gif', 'image/gif'],
    // 归档与文档（只用于元数据；查看器按二进制处理）
    ['.zip', 'application/zip'],
    ['.tar', 'application/x-tar'],
    ['.gz', 'application/gzip'],
    ['.tgz', 'application/gzip'],
    ['.7z', 'application/x-7z-compressed'],
    ['.rar', 'application/vnd.rar'],
    ['.pdf', 'application/pdf'],
]);

/** 取路径的扩展名（小写、带点）；没有扩展名返回空串。 */
export function extensionOf(path: string): string {
    const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    const base = slash >= 0 ? path.slice(slash + 1) : path;
    const dot = base.lastIndexOf('.');
    return dot <= 0 ? '' : base.slice(dot).toLowerCase();
}

/** 路径 → MIME；未知类型返回 undefined。 */
export function mimeOfPath(path: string): string | undefined {
    return MIME_BY_EXTENSION.get(extensionOf(path));
}

/** 该 MIME 是否由文本查看器处理（含 HTML 与 SVG：渲染还是源码由客户端决定）。 */
export function isTextMime(mediaType: string | undefined): boolean {
    if (mediaType === undefined) return false;
    return (
        mediaType.startsWith('text/') ||
        mediaType === 'application/json' ||
        mediaType === 'application/yaml' ||
        mediaType === 'application/toml' ||
        mediaType === 'application/xml' ||
        // SVG 是文本格式；图片路由本来就不收它，文本预览按源码显示。
        mediaType === 'image/svg+xml'
    );
}

/** 路径是否可按文本读取；判断只依据扩展名。 */
export function isTextPath(path: string): boolean {
    return isTextMime(mimeOfPath(path));
}
