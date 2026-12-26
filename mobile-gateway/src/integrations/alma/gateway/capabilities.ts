/**
 * Alma 宿主的能力位缺口声明。
 *
 * 核心会根据端口/配置自动摘除一部分能力（目录流、子智能体、团队、目标、附件图片
 * 等）；这里只补 Alma 适配器在 M1 明确不实现、且核心无法从端口推导的语义缺口。
 * 手机端按 hello 的能力位隐藏入口，不会发注定失败的请求。
 *
 * 随着 M3 补齐队列/压缩/统计/变更/Provider 等能力，逐项从本列表移除并补测试。
 *
 * @module dsh-remote/integrations/alma/capabilities
 */

/** M1 明确不宣告的 `mobile.v1` 能力位。 */
export const ALMA_UNAVAILABLE_CAPABILITIES: readonly string[] = [
    // 附件与图片：M1 不代理图片上传/下载，也不提供工作区图片根目录。
    'attachment-images',
    'prompt-attachments',
    'session-attachment-images',
    'workspace-images',
    'workspace-relative-images',
    // 目录推送：没有 directory 端口，手机回退到列表轮询。
    'session-directory-stream',
    'session-directory-v2',
    // 工作区管理：M1 只读工作区列表，不提供浏览/创建/桌面选择器。
    'workspace-browse',
    'workspace-create',
    'workspace-pick',
    // 计划模式暂不可用。权限预设按会话从 ACP 读取。
    'plan-mode',
    'plan-mode-write',
    // 供应商目录与用量：M3 再映射，先隐藏。
    'provider-catalog',
    'usage-overview',
    // 变更审阅：M3 再映射 git diff。
    'workspace-changes',
    // 交付物与文本文件预览：M1 不提供。
    'deliverable-meta',
    'workspace-text-files',
    // 时间线、团队、目标、子智能体、轮次结局：Alma 无对应端口/语义。
    'session-timeline-v1',
    'session-team-mode',
    'session-goal',
    'subagent-tree',
    'subagent-control',
    'session-turn-outcome',
];
