/**
 * Pairing panel UI: the page a sidebar panel row opens.
 *
 * Presentational only. Every decision (open/poll/approve/reject/expire) lives in
 * `store.ts`; this module converts a snapshot into DOM and forwards clicks. That
 * split is what keeps the page replaceable and the store testable.
 *
 * Layout follows the approved reference (`.execution` copy: 远程页（整页版）):
 * a centered 840px page, a status row under the title, then one card split into a
 * tinted left panel (QR / device identity / success mark) and a right column with
 * the copy and actions, closed by a bordered paired-device list.
 *
 * Styling is a single injected `<style>` block scoped by class prefix `dshr-`,
 * because the browser bundle has no CSS pipeline of its own.
 *
 * @module dsh-remote/client/view
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { encodeQr } from './qr-code.mjs';
import { pairingCountdown } from './countdown.ts';
import type { PairingSnapshot, PairingStore } from './store.ts';
import {
    PERMISSION_PRESETS,
    presetForScopes,
    type LogEntry,
    type PairingDescriptor,
    type PermissionPresetId,
    type PairingFailureCode,
    type WorkspaceScope,
} from '../ui/contract.ts';
import { pairingUri } from '../ui/pairing-uri.ts';
import { DEFAULT_TUNNEL_LOCAL_PORT } from '../connectivity/tunnel-config.ts';

const ZH: Record<string, string> = {
    title: '远程',
    serviceOn: '服务已开启',
    serviceOff: '服务已关闭，新设备暂时无法配对',
    localOnly: '仅本机（手机连不到，改用 USB）',
    addressPending: '地址准备中…',
    zoom: '放大二维码',
    zoomHint: '点任意处关闭 · 手机对准整屏扫码',
    copyCombined: '复制 地址|配对码',
    allow: '允许新设备配对',
    openService: '开启服务',
    scanTitle: '用手机扫码连接',
    step1: '在手机上打开 dsh，点「扫码配对」',
    step2: '对准左侧二维码，这里会出现连接请求',
    step3: '核对两端数字一致，再点「批准」',
    code: '核对码',
    manual: '无法扫码？改用配对码',
    copy: '复制',
    expires: '后失效',
    refresh: '刷新',
    qrExpired: '二维码已过期',
    regenerate: '重新生成',
    pendingTitle: '请求连接 · 等待批准',
    fingerprint: '指纹',
    confirmHint: '确认手机上显示的数字与下面一致',
    grant: '授予权限',
    approve: '批准并连接',
    reject: '拒绝',
    workspaceScopeAll: '新工作区自动授权',
    workspaceScopeAllHint: '桌面以后新建的工作区也会对这台手机可见',
    workspaceScopeSelected: '只保留当前工作区',
    workspaceScopeSelectedHint: '以后新建的工作区需要重新授权才可见',
    workspaceScopeAllBadge: '全部（含以后新建）',
    workspaceScopeSelectedBadge: '仅当前',
    connected: '已连接',
    connectedHint: '现在可以在手机上继续这个会话。',
    finish: '完成',
    again: '再添加一台',
    devices: '已配对设备',
    deviceCount: '台',
    revoke: '撤销',
    revoking: '撤销中…',
    revoked: '已撤销',
    empty: '还没有设备配对',
    pairedAt: '配对于',
    lastSeen: '上次活跃',
    neverSeen: '从未连接',
    legacyTag: '旧客户端',
    legacyHint: '旧客户端每次配对都会新增一条记录，升级手机应用后即按安装去重',
    debug: '调试模式',
    errorForbidden: '需要在本机操作',
    errorInvalid: '配对窗口已失效',
    errorNoWorkspace: '桌面还没有工作区：先在桌面新建一个会话，再回来批准',
    errorUnavailable: '桌面服务暂时不可用，请稍后重试',
    errorInvalidRequest: '这次授权无效，确认桌面有可用工作区后重试',
    errorUnknown: '操作失败，请重试',
    errorDeviceLimit: '设备数已达上限：先撤销一台旧设备再配对',
    logsTitle: '诊断日志',
    logsCount: '条',
    logsRefresh: '刷新',
    logsLoading: '读取中',
    logsEmpty: '本次运行还没有日志',
    logsFilteredEmpty: '没有符合筛选条件的日志',
    logsFilter: '按事件码 / trace / scope 过滤',
    logsLevelInfo: '信息',
    logsLevelWarn: '警告',
    logsLevelError: '错误',
    logsError: '日志读取失败',
    logsHint: '点一行展开完整 JSON',
    updateTitle: '更新分发',
    updateChannel: '频道',
    updateDisabled: '分发已关闭',
    updateLoading: '读取中…',
    updateEmpty: '还没有暂存版本',
    updateStaged: '已暂存',
    updateApkPath: 'APK 路径（本机）',
    updateVersionCode: '版本号（versionCode）',
    updateVersionName: '版本名',
    updateNotes: '更新说明（可选）',
    updateNotesHint: '这次更新包含什么',
    updateRefresh: '刷新',
    updateStage: '暂存到桌面',
    tunnelTitle: '高级设置 · 公网中继',
    tunnelHint: '用 frp（tcp 透传）把本机入口暴露到一个域名端口上：手机在别的网络也能连，TLS 在桌面终止，云端只转发密文。',
    tunnelEnable: '启用中继',
    tunnelHost: '服务器域名',
    tunnelHostHint: 'relay.example.com',
    tunnelFrpsPort: '服务器端口（bindPort）',
    tunnelRemotePort: '远程端口（公网）',
    tunnelLocalPort: '本机端口（frpc localPort）',
    tunnelLocalPortHint: `默认 ${DEFAULT_TUNNEL_LOCAL_PORT}；被占用就换一个`,
    tunnelProxy: '出站代理（frpc 与测试都走它，可空）',
    tunnelProxyHint: 'http://127.0.0.1:7890 或 socks5://127.0.0.1:1080',
    tunnelProxyAuth: '已保存代理账号密码（只在 frpc.toml 里）：改地址时把 user:password@ 一起填上，留空表示清除代理。',
    tunnelToken: '认证 token（可空）',
    tunnelTokenSet: '已设置；留空表示保持不变',
    tunnelTokenEmpty: '未设置',
    tunnelSave: '保存',
    tunnelRetry: '重试',
    tunnelRelay: '公网地址（候选）',
    tunnelStatus: '中继状态',
    tunnelProbe: '测试',
    tunnelProbing: '测试中…',
    tunnelProbeNever: '尚未探测',
    tunnelProbeOk: '可用',
    tunnelProbeBad: '不可用',
    tunnelConfigPath: 'frpc 配置',
    tunnelToml: 'frpc.toml',
    tunnelCopy: '复制 frpc.toml',
    tunnelCopied: '已复制',
    tunnelRelayOff: '中继已关闭',
    tunnelProbeOff: '中继已关闭：打开上面的开关并保存后，测试才会真的走一遍公网入口。',
    tunnelRestart: 'frpc 只在启动时读配置：保存后要重启它（token、端口、代理的改动都一样），否则测试会一直说「没人监听」。',
    tunnelNeedHost: '启用前先填服务器域名',
    qrFailed: '二维码生成失败，请用下方配对码',
};

/** English copy; selected by the document language at module load. */
const EN: Record<string, string> = {
    title: 'Remote',
    serviceOn: 'Service on',
    serviceOff: 'Service off — new devices cannot pair right now',
    localOnly: 'loopback only',
    addressPending: 'preparing address…',
    zoom: 'Enlarge QR',
    zoomHint: 'Tap anywhere to close',
    copyCombined: 'Copy address|code',
    allow: 'Allow new devices',
    openService: 'Turn on',
    scanTitle: 'Scan to connect',
    step1: 'Open dsh on your phone and tap “Scan to pair”',
    step2: 'Point the camera at the QR code on the left',
    step3: 'Check that both codes match, then approve',
    code: 'Confirm code',
    manual: 'Cannot scan? Use the pairing code',
    copy: 'Copy',
    expires: 'until expiry',
    refresh: 'Refresh',
    qrExpired: 'QR code expired',
    regenerate: 'Regenerate',
    pendingTitle: 'wants to connect · waiting for approval',
    fingerprint: 'Fingerprint',
    confirmHint: 'Check that the phone shows the same code',
    grant: 'Grant',
    approve: 'Approve & connect',
    reject: 'Reject',
    workspaceScopeAll: 'Auto-grant new workspaces',
    workspaceScopeAllHint: 'Workspaces created later on the desktop stay visible to this phone',
    workspaceScopeSelected: 'Keep current workspaces only',
    workspaceScopeSelectedHint: 'Workspaces created later need a new grant to become visible',
    workspaceScopeAllBadge: 'all (incl. new)',
    workspaceScopeSelectedBadge: 'current only',
    connected: 'connected',
    connectedHint: 'You can continue this session on your phone.',
    finish: 'Done',
    again: 'Add another',
    devices: 'Paired devices',
    deviceCount: '',
    revoke: 'Revoke',
    revoking: 'Revoking…',
    revoked: 'Revoked',
    empty: 'No devices paired yet',
    pairedAt: 'Paired',
    lastSeen: 'Last active',
    neverSeen: 'Never connected',
    legacyTag: 'Legacy client',
    legacyHint: 'Legacy clients add a row per pairing; upgrade the phone app to dedupe by install',
    debug: 'Debug mode',
    errorForbidden: 'Do this on the desktop',
    errorInvalid: 'This pairing window has expired',
    errorNoWorkspace: 'No workspace on the desktop yet — create one, then approve again',
    errorUnavailable: 'The desktop service is unavailable, try again later',
    errorInvalidRequest: 'That grant was rejected; check the desktop has a workspace',
    errorUnknown: 'Something went wrong, try again',
    errorDeviceLimit: 'Device limit reached. Revoke an old device before pairing.',
    logsTitle: 'Diagnostic log',
    logsCount: 'entries',
    logsRefresh: 'Refresh',
    logsLoading: 'loading',
    logsEmpty: 'No log entries yet in this run',
    logsFilteredEmpty: 'No entries match the filter',
    logsFilter: 'Filter by code / trace / scope',
    logsLevelInfo: 'Info',
    logsLevelWarn: 'Warn',
    logsLevelError: 'Error',
    logsError: 'Could not read the log',
    logsHint: 'Click a row to expand its JSON',
    updateTitle: 'Update distribution',
    updateChannel: 'channel',
    updateDisabled: 'feed off',
    updateLoading: 'loading…',
    updateEmpty: 'Nothing staged yet',
    updateStaged: 'Staged',
    updateApkPath: 'APK path (this computer)',
    updateVersionCode: 'versionCode',
    updateVersionName: 'version name',
    updateNotes: 'Notes (optional)',
    updateNotesHint: 'What changed in this build',
    updateRefresh: 'Refresh',
    updateStage: 'Stage to desktop',
    tunnelTitle: 'Advanced · public relay',
    tunnelHint:
        'Expose this machine through frp (tcp passthrough): the phone reaches it from any network, TLS still terminates here, and the cloud only forwards ciphertext.',
    tunnelEnable: 'Enable relay',
    tunnelHost: 'Server domain',
    tunnelHostHint: 'relay.example.com',
    tunnelFrpsPort: 'Server port (bindPort)',
    tunnelRemotePort: 'Remote port (public)',
    tunnelLocalPort: 'Local port (frpc localPort)',
    tunnelLocalPortHint: `default ${DEFAULT_TUNNEL_LOCAL_PORT}; change it if taken`,
    tunnelProxy: 'Outbound proxy (frpc and the test both use it, optional)',
    tunnelProxyHint: 'http://127.0.0.1:7890 or socks5://127.0.0.1:1080',
    tunnelProxyAuth: 'Proxy credentials are saved in frpc.toml only: include user:password@ when you change the address; leaving it empty clears the proxy.',
    tunnelToken: 'Auth token (optional)',
    tunnelTokenSet: 'Already set; leave empty to keep it',
    tunnelTokenEmpty: 'Not set',
    tunnelSave: 'Save',
    tunnelRetry: 'Retry',
    tunnelRelay: 'Relay address (candidate)',
    tunnelStatus: 'Relay status',
    tunnelProbe: 'Test',
    tunnelProbing: 'Testing…',
    tunnelProbeNever: 'Not tested yet',
    tunnelProbeOk: 'Reachable',
    tunnelProbeBad: 'Unreachable',
    tunnelConfigPath: 'frpc config',
    tunnelToml: 'frpc.toml',
    tunnelCopy: 'Copy frpc.toml',
    tunnelCopied: 'Copied',
    tunnelRelayOff: 'Relay off',
    tunnelProbeOff: 'Relay is off: turn it on above and save before the test can actually go out through the relay.',
    tunnelRestart:
        'frpc reads its config only at startup: restart it after every save (token, ports, proxy), or the test will keep saying "nothing is listening".',
    tunnelNeedHost: 'Fill the server domain before enabling',
    qrFailed: 'Could not build the QR code; use the manual pairing code below',
};

/** Active dictionary: zh unless the document language is clearly not Chinese. */
const COPY: Record<string, string> = (() => {
    const lang = typeof navigator === 'undefined' ? 'zh' : navigator.language || 'zh';
    return lang.toLowerCase().startsWith('zh') ? ZH : EN;
})();

/** Map a failure code to one short line the page can show. */
function errorCopy(code: PairingFailureCode): string {
    if (code === 'FORBIDDEN' || code === 'UNAUTHORIZED') return COPY.errorForbidden;
    if (code === 'PAIRING_INVALID' || code === 'PAIRING_PENDING') return COPY.errorInvalid;
    if (code === 'NO_WORKSPACE') return COPY.errorNoWorkspace;
    if (code === 'DEVICE_LIMIT') return COPY.errorDeviceLimit;
    if (code === 'UNAVAILABLE') return COPY.errorUnavailable;
    if (code === 'INVALID_REQUEST') return COPY.errorInvalidRequest;
    return COPY.errorUnknown;
}

const STYLE_ID = 'dsh-remote-pairing-style';
const CSS = `
/* Page: centered column, generous gutters, no card shadows (borders only).
   The host main panel is a flex column with NO overflow of its own (its ancestor
   clips), so this root must own the scrolling: definite height + overflow-y.
   The scrollbar itself is hidden — the panel keeps the scrolling behaviour but the
   rail would otherwise paint a second chrome bar next to the host's own frame. */
.dshr-page{box-sizing:border-box;width:100%;max-width:840px;margin:0 auto;height:100%;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:none;-ms-overflow-style:none;padding:calc(var(--dsh-frame-top-clearance,0px) + 36px) 32px 96px;font-size:14px;line-height:1.6;color:var(--dsw-alias-label-primary)}
.dshr-page::-webkit-scrollbar{width:0;height:0;display:none}
/* 日志区内部滚动同样不要滚动条。 */
.dshr-lgl::-webkit-scrollbar{width:0;height:0;display:none}
/* 调试模式：默认关闭，只控制维护者区块的可见性（不是权限边界）。 */
.dshr-dev{display:flex;align-items:center;justify-content:flex-end;gap:10px;margin:18px 2px 0;font-size:11.5px;color:var(--dsw-alias-label-caption)}
.dshr-top{display:flex;align-items:flex-start;gap:16px}
.dshr-top h1{margin:0;font-size:22px;line-height:30px;font-weight:600}
/* Status row: dot + text + address, with the service switch pushed right. */
.dshr-status{display:flex;align-items:center;gap:8px;margin:0 0 16px;min-height:28px;font-size:13px;color:var(--dsw-alias-label-tertiary);flex-wrap:wrap}
.dshr-status code{font:12.5px ui-monospace,Consolas,monospace}
.dshr-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-caption);flex:none}
.dshr-dot.ok{background:#2EC65E}
.dshr-sw{margin-left:auto;display:flex;align-items:center;gap:10px;font-size:13px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dshr-switch{width:38px;height:22px;border:0;padding:0;border-radius:99px;background:var(--dsw-alias-border-l3);position:relative;cursor:pointer;transition:background .18s}
.dshr-switch i{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgb(0 0 0 / 25%);transition:left .18s}
.dshr-switch.on{background:var(--dsw-alias-label-primary)}
.dshr-switch.on i{left:19px;background:var(--dsw-alias-bg-layer-2)}

/* One card: tinted left panel + right column. */
.dshr-pc{display:grid;grid-template-columns:304px minmax(0,1fr);border:1px solid var(--dsw-alias-border-l3);border-radius:16px;overflow:hidden;background:var(--dsw-alias-bg-layer-2)}
.dshr-pl{padding:28px 24px;display:grid;justify-items:center;align-content:center;gap:10px;text-align:center}
.dshr-pr{padding:24px 32px 24px 8px;display:grid;gap:16px;align-content:center}
.dshr-pr h2{margin:0;font-size:16px;font-weight:600}
.dshr-pr p{margin:0;font-size:13px;color:var(--dsw-alias-label-tertiary)}

/* QR: white tile with an inset code and a ring only. */
.dshr-qr{position:relative;width:208px;height:208px;box-sizing:border-box;padding:14px;border-radius:14px;background:#fff;box-shadow:0 0 0 1px var(--dsw-alias-border-l2);display:grid;place-items:center}
.dshr-qr > svg{width:100%;height:100%;display:block;transition:opacity .2s,filter .2s}
.dshr-qb{position:absolute;inset:0;margin:auto;width:34px;height:34px;border-radius:9px;background:#fff;display:grid;place-items:center;box-shadow:0 0 0 4px #fff}
.dshr-qb img{width:28px;height:28px;border-radius:8px;display:block}
.dshr-qr.dim > svg{opacity:.1;filter:blur(2px)}
.dshr-qrerr{font-size:12.5px;color:#111;text-align:center;padding:0 12px;line-height:1.5}
.dshr-qr .ov{position:absolute;inset:0;border-radius:14px;display:grid;place-content:center;justify-items:center;gap:10px;font-size:13px;color:#111}
.dshr-life{width:208px;height:3px;border-radius:2px;background:var(--dsw-alias-border-l3);overflow:hidden}
/* 远距离/反光时的兜底：整屏放大二维码，点任意处关闭。 */
.dshr-zoom{position:fixed;inset:0;z-index:900;display:grid;place-items:center;align-content:center;gap:14px;background:rgb(0 0 0 / 58%);cursor:zoom-out}
.dshr-zoom .dshr-qr{width:min(520px,86vw);height:min(520px,86vw);padding:26px;box-shadow:0 24px 60px rgb(0 0 0 / 35%)}
.dshr-zoom p{margin:0;font-size:12.5px;color:#fff}.dshr-life i{display:block;height:100%;background:var(--dsw-alias-link);transition:width 1s linear}
.dshr-cd{font-size:12.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dshr-link{border:0;background:none;color:var(--dsw-alias-link);font:inherit;font-size:12.5px;cursor:pointer;padding:0}
.dshr-link:hover{text-decoration:underline}

/* Numbered steps. */
.dshr-steps{list-style:none;display:grid;gap:9px;margin:0;padding:0;font-size:13px;color:var(--dsw-alias-label-secondary)}
.dshr-steps li{display:flex;gap:10px}
.dshr-steps i{width:20px;height:20px;border-radius:50%;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font:600 12px/20px system-ui;text-align:center;font-style:normal;flex:none;margin-top:1px}

/* Confirm code: 3 + 3 tiles with a wider gap in the middle. */
.dshr-ck{display:flex;align-items:center;gap:12px}
.dshr-lbl{font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.dshr-digits{display:flex;gap:6px}
.dshr-digits b{width:34px;height:42px;border-radius:9px;background:var(--dsw-alias-bg-overlay);display:grid;place-items:center;font:600 19px/1 ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums}
.dshr-digits b:nth-child(4){margin-left:8px}
.dshr-digits.lg b{width:46px;height:58px;font-size:28px;border-radius:12px}

/* Manual pairing code behind a disclosure. */
.dshr-details{font-size:13px;color:var(--dsw-alias-label-tertiary)}
.dshr-details summary{cursor:pointer;list-style:none;display:inline-flex;align-items:center;gap:6px;border-radius:6px}
.dshr-details summary::-webkit-details-marker{display:none}
.dshr-details summary svg{width:12px;height:12px;transition:transform .15s}
.dshr-details[open] summary svg{transform:rotate(180deg)}
.dshr-manual{display:flex;align-items:center;gap:10px;margin-top:10px;padding:7px 8px 7px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l3)}
.dshr-manual code{flex:1;min-width:0;overflow-wrap:anywhere;font:12.5px ui-monospace,Consolas,monospace;color:var(--dsw-alias-label-primary)}

/* Device identity tile (left panel of the pending card, rows of the list). */
.dshr-devi{width:56px;height:56px;border-radius:16px;background:var(--dsw-alias-bg-overlay);display:grid;place-items:center;color:var(--dsw-alias-label-secondary)}
.dshr-devi svg{width:26px;height:26px}
.dshr-pl b{font-size:15px;font-weight:600;line-height:1.4}
.dshr-pl small{display:block;font-size:12.5px;color:var(--dsw-alias-label-tertiary)}
.dshr-tag{font-size:12px;color:#a66b18;background:rgb(245 158 11 / 16%);padding:2px 10px;border-radius:99px}

/* Permission presets as radio cards. */
.dshr-seg{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.dshr-seg button{display:block;text-align:left;padding:9px 12px;border-radius:12px;border:1px solid var(--dsw-alias-border-l3);background:transparent;cursor:pointer;font:inherit;color:inherit}
.dshr-seg button:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dshr-seg button.on{border-color:var(--dsw-alias-link);background:color-mix(in srgb, var(--dsw-alias-link) 10%, transparent);box-shadow:0 0 0 1px var(--dsw-alias-link)}
.dshr-seg b{display:block;font-size:13.5px;font-weight:500}
.dshr-seg small{display:block;font-size:12px;line-height:1.45;margin-top:1px;color:var(--dsw-alias-label-tertiary)}

/* Buttons. */
.dshr-acts{display:flex;gap:10px;justify-content:flex-end}
.dshr-btn{height:34px;padding:0 16px;border-radius:10px;border:1px solid var(--dsw-alias-border-l3);background:transparent;color:inherit;font:inherit;font-size:13.5px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap}
.dshr-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dshr-btn.pri{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);border-color:transparent;font-weight:500}
.dshr-btn.pri:hover{opacity:.88}
.dshr-btn.sm{height:28px;padding:0 12px;border-radius:8px;font-size:12.5px}
.dshr-btn:disabled{opacity:.55;cursor:default}
.dshr-ok{width:56px;height:56px;border-radius:50%;background:rgb(34 197 94 / 14%);color:#2EC65E;display:grid;place-items:center}
.dshr-ok svg{width:26px;height:26px;stroke-width:2}

/* Paired-device list. */
.dshr-dl{margin-top:14px;border:1px solid var(--dsw-alias-border-l3);border-radius:14px}
.dshr-dh{display:flex;align-items:baseline;justify-content:space-between;padding:16px 20px 12px}
.dshr-dh h3{margin:0;font-size:14px;font-weight:600}
.dshr-dh span{font-size:13px;color:var(--dsw-alias-label-tertiary)}
.dshr-dl .dshr-empty{padding:10px 20px 24px}
.dshr-row{display:flex;align-items:center;gap:12px;padding:12px 20px}
.dshr-row + .dshr-row{border-top:1px solid var(--dsw-alias-border-l2)}
.dshr-row .dshr-devi{width:36px;height:36px;border-radius:10px}
.dshr-row .dshr-devi svg{width:18px;height:18px}
.dshr-w{flex:1;min-width:0}
.dshr-w b{display:block;font-size:14px;font-weight:500;line-height:1.4}
/* 旧客户端标记：没有安装级 identity，每次配对都会多一行。 */
.dshr-w b .dshr-legacy{margin-left:8px;padding:1px 6px;border-radius:6px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-tertiary);font-size:10.5px;font-style:normal;font-weight:500;vertical-align:1px}
.dshr-w small{display:block;font-size:12.5px;color:var(--dsw-alias-label-tertiary)}
.dshr-sel{height:30px;padding:0 8px;border:0;border-radius:8px;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-2);color:inherit;font:inherit;font-size:13px}
.dshr-rev{border:0;background:none;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:13px;padding:4px 8px;border-radius:8px;cursor:pointer}
.dshr-rev:hover{color:#ec1313;background:var(--dsw-alias-interactive-bg-hover)}

/* Shared inline bits. */
.dshr-empty{display:flex;align-items:center;justify-content:center;gap:10px;padding:22px;font-size:13px;color:var(--dsw-alias-label-tertiary)}
.dshr-empty svg{width:18px;height:18px}
.dshr-error{margin:10px 0 0;font-size:12.5px;color:#ec1313}
.dshr-errcode{color:var(--dsw-alias-label-tertiary);font-size:11.5px}
.dshr-foot{margin:14px 2px 0;font-size:11.5px;color:var(--dsw-alias-label-caption)}
/* Update distribution card: same border language as the log section. */
.dshr-upb{display:grid;gap:12px;padding:0 20px 18px}
.dshr-upn{margin:0;font-size:13px;color:var(--dsw-alias-label-secondary)}
.dshr-ups{margin:0;font-size:11.5px;color:var(--dsw-alias-label-tertiary);word-break:break-all}
/* 表单行：标签可能折成两行（"服务器端口（bindPort）"），输入框按底边对齐，
   否则同一行里的输入框会高低不齐——这本身就会被读成"面板坏了"。 */
.dshr-upf{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr) minmax(0,1fr);gap:12px;align-items:end}
/* 本机端口 + token：窄的一格放端口，宽的一格放秘密。 */
.dshr-upf.two{grid-template-columns:minmax(0,1fr) minmax(0,2fr)}
/* 中继表单：两列栅格，.wide 占整行；每格自带 6px 标签间距，底边对齐。 */
.dshr-upg{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 16px;align-items:end}
.dshr-upg label{display:grid;gap:6px;min-width:0}
.dshr-upg label.wide{grid-column:1 / -1}
.dshr-upact{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap}
.dshr-upact .dshr-btn{min-width:96px}
/* 状态键值表：标签窄列、值宽列，长 URL 自己在值里折行。 */
.dshr-upkv{display:grid;gap:7px;margin:0;padding-top:13px;border-top:1px solid var(--dsw-alias-border-l2)}
.dshr-upkv>div{display:grid;grid-template-columns:92px minmax(0,1fr);gap:12px;align-items:baseline}
.dshr-upkv dt{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dshr-upkv dd{margin:0;font-size:12.5px;color:var(--dsw-alias-label-secondary);word-break:break-all}
/* frpc.toml 折叠起来：配置文本很长，默认展开会把整块面板拖成一条长页。 */
.dshr-updet{padding-top:11px;border-top:1px solid var(--dsw-alias-border-l2)}
.dshr-updet summary{cursor:pointer;font-size:12.5px;color:var(--dsw-alias-label-tertiary);list-style:none;display:inline-flex;align-items:center;gap:6px}
.dshr-updet summary::-webkit-details-marker{display:none}
.dshr-updet summary::before{content:'▸';font-size:10px}
.dshr-updet[open] summary::before{content:'▾'}
.dshr-updet pre{margin:9px 0 0;max-height:220px;overflow:auto;white-space:pre-wrap;font:12px/1.6 ui-monospace,Consolas,monospace;color:var(--dsw-alias-label-tertiary)}
.dshr-upf label,.dshr-upb>label{display:grid;gap:6px}
.dshr-upi{height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3);background:transparent;color:inherit;font:inherit;font-size:13px;min-width:0}
.dshr-upa{display:flex;gap:10px;justify-content:flex-end}
.dshr-upok{margin:0;font-size:12.5px;color:#2EC65E}

/* 诊断日志区：沿用设备列表那套卡片语言（边框、同一组别名变量）。 */
.dshr-lg{margin-top:14px;border:1px solid var(--dsw-alias-border-l3);border-radius:14px;overflow:hidden}
.dshr-lgh{display:flex;align-items:baseline;justify-content:space-between;padding:16px 20px 12px}
.dshr-lgh h3{margin:0;font-size:14px;font-weight:600}
.dshr-lgh span{font-size:13px;color:var(--dsw-alias-label-tertiary)}
.dshr-lgf{display:flex;align-items:center;gap:8px;padding:0 20px 12px;flex-wrap:wrap}
.dshr-chip{height:26px;padding:0 12px;border-radius:99px;border:1px solid var(--dsw-alias-border-l3);background:transparent;color:inherit;font:inherit;font-size:12.5px;cursor:pointer}
.dshr-chip:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dshr-chip.on{border-color:var(--dsw-alias-link);background:color-mix(in srgb, var(--dsw-alias-link) 10%, transparent);box-shadow:0 0 0 1px var(--dsw-alias-link)}
.dshr-lgq{flex:1;min-width:150px;height:28px;padding:0 10px;border:0;border-radius:8px;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-2);color:inherit;font:inherit;font-size:12.5px}
.dshr-lgl{max-height:320px;overflow:auto;border-top:1px solid var(--dsw-alias-border-l2)}
.dshr-log{border-bottom:1px solid var(--dsw-alias-border-l2)}
.dshr-log:last-child{border-bottom:0}
.dshr-log > summary{display:flex;align-items:baseline;gap:10px;padding:8px 20px;cursor:pointer;list-style:none;font-size:12.5px}
.dshr-log > summary::-webkit-details-marker{display:none}
.dshr-log > summary:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dshr-lv{width:7px;height:7px;border-radius:50%;flex:none;align-self:center;background:var(--dsw-alias-label-caption)}
.dshr-lv.info{background:#2EC65E}
.dshr-lv.warn{background:#F5A524}
.dshr-lv.error,.dshr-lv.fatal{background:#ec1313}
.dshr-ts{font:11.5px ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary);flex:none}
.dshr-lgc{font:12px ui-monospace,Consolas,monospace;color:var(--dsw-alias-label-primary);flex:none}
.dshr-sc{font-size:11.5px;color:var(--dsw-alias-label-caption);flex:none}
.dshr-msg{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.dshr-json{margin:0;padding:0 20px 10px 37px;font:11.5px/1.6 ui-monospace,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary)}
@media (max-width:820px){.dshr-pc{grid-template-columns:1fr}.dshr-pl{padding-bottom:8px}.dshr-pr{padding:8px 24px 24px}.dshr-seg{grid-template-columns:1fr}}
@media (prefers-reduced-motion: reduce){.dshr-switch{transition:none}.dshr-switch i{transition:none}.dshr-qr > svg{transition:none}.dshr-life i{transition:none}.dshr-details summary svg{transition:none}}
`;

/** Inject the page stylesheet once per document (the bundle has no CSS pipeline). */
export function ensureStyles(): void {
    if (typeof document === 'undefined') return;
    if (document.getElementById(STYLE_ID) !== null) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.dataset.plugin = 'dsh-remote';
    style.textContent = CSS;
    document.head.append(style);
}

/** Line icon set used by the page (16/20/24 boxes, currentColor). */
const ICON_PHONE_20 = (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="6" y="2.6" width="8" height="14.8" rx="2" />
        <path d="M8.6 15.2h2.8" />
    </svg>
);
const ICON_PHONE_16 = (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="4.6" y="1.8" width="6.8" height="12.4" rx="1.8" />
        <path d="M6.9 12.5h2.2" />
    </svg>
);
const ICON_OK = (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
);
const ICON_CHEVRON = (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 6l4 4 4-4" />
    </svg>
);

/** Title + service status row, shared by every state. */
function PageHeader({ snapshot, store }: { snapshot: PairingSnapshot; store: PairingStore }): React.ReactElement {
    const entry = entryAddress(snapshot);
    return (
        <>
            <header className="dshr-top">
                <h1>{COPY.title}</h1>
            </header>
            <div className="dshr-status">
                <i className={`dshr-dot${snapshot.service ? ' ok' : ''}`} />
                {snapshot.service ? (
                    <>
                        {COPY.serviceOn}
                        {entry.url !== undefined ? (
                            <>
                                <code>{entry.url}</code>
                                <button
                                    className="dshr-link"
                                    type="button"
                                    onClick={() => {
                                        void navigator.clipboard?.writeText(entry.url ?? '');
                                    }}
                                >
                                    {COPY.copy}
                                </button>
                            </>
                        ) : (
                            <>
                                <code>{entry.pending === true ? COPY.addressPending : COPY.localOnly}</code>
                                {entry.pending === true ? null : entry.command !== undefined ? (
                                    <>
                                        <button
                                            className="dshr-link"
                                            type="button"
                                            onClick={() => {
                                                void navigator.clipboard?.writeText(entry.command ?? '');
                                            }}
                                        >
                                            {entry.command}
                                        </button>
                                    </>
                                ) : null}
                            </>
                        )}
                    </>
                ) : (
                    <>{COPY.serviceOff}</>
                )}
                <div className="dshr-sw">
                    <span>{COPY.allow}</span>
                    <button
                        className={`dshr-switch${snapshot.service ? ' on' : ''}`}
                        type="button"
                        role="switch"
                        aria-checked={snapshot.service}
                        aria-label={COPY.allow}
                        onClick={() => {
                            void store.setService(!snapshot.service);
                        }}
                    >
                        <i />
                    </button>
                </div>
            </div>
        </>
    );
}

function PairingCard({ snapshot, store, entryUrl }: { snapshot: PairingSnapshot; store: PairingStore; entryUrl?: string }): React.ReactElement {
    const descriptor = snapshot.descriptor;
    const [zoomed, setZoomed] = useState(false);
    // 每秒强制渲染一次：倒计时是"现在几点"的函数，页面没有别的原因重渲染时它会停住。
    // 到期切换仍由 store 的 expiry 定时器负责（phase 变 expired），这里只负责走字。
    const [, setTick] = useState(0);
    useEffect(() => {
        if (descriptor === null || snapshot.phase === 'expired') return;
        const timer = setInterval(() => setTick(tick => tick + 1), 1000);
        return () => clearInterval(timer);
    }, [descriptor, snapshot.phase]);
    if (descriptor === null) {
        return (
            <section className="dshr-pc" style={{ gridTemplateColumns: '1fr' }}>
                <div className="dshr-empty">{COPY.serviceOff}</div>
            </section>
        );
    }
    const expired = snapshot.phase === 'expired';
    // 分母用宿主下发的窗口时长：`pairingTtlMs` 可配，硬编码 2 分钟在自定义 TTL 下会画错。
    const { label, ratio } = pairingCountdown(Date.now(), descriptor.expires_at, descriptor.ttl_ms);
    // 手机端支持把「地址|配对码」整串粘进任一输入框自动拆分。
    const combined = entryUrl === undefined ? descriptor.manual_code : `${entryUrl}|${descriptor.manual_code}`;
    return (
        <section className="dshr-pc">
            <div className="dshr-pl">
                <div className={`dshr-qr${expired ? ' dim' : ''}`}>
                    <QrImage payload={pairingPayload(descriptor)} />
                    {expired ? (
                        <div className="ov">
                            <span>{COPY.qrExpired}</span>
                            <button
                                className="dshr-btn pri sm"
                                type="button"
                                onClick={() => {
                                    void store.open();
                                }}
                            >
                                {COPY.regenerate}
                            </button>
                        </div>
                    ) : (
                        <span className="dshr-qb">
                            <img src={QR_BADGE} alt="" />
                        </span>
                    )}
                </div>
                {expired ? null : (
                    <>
                        <div className="dshr-life">
                            <i style={{ width: `${ratio}%` }} />
                        </div>
                        <div className="dshr-cd">
                            {label} {COPY.expires} ·{' '}
                            <button
                                className="dshr-link"
                                type="button"
                                onClick={() => {
                                    void store.open();
                                }}
                            >
                                {COPY.refresh}
                            </button>
                        </div>
                        <button className="dshr-link" type="button" onClick={() => setZoomed(true)}>
                            {COPY.zoom}
                        </button>
                    </>
                )}
            </div>
            <div className="dshr-pr">
                <h2>{COPY.scanTitle}</h2>
                <ol className="dshr-steps">
                    <li>
                        <i>1</i>
                        <span>{COPY.step1}</span>
                    </li>
                    <li>
                        <i>2</i>
                        <span>{COPY.step2}</span>
                    </li>
                    <li>
                        <i>3</i>
                        <span>{COPY.step3}</span>
                    </li>
                </ol>
                <div className="dshr-ck">
                    <span className="dshr-lbl">{COPY.code}</span>
                    <div className="dshr-digits">{digits(descriptor.confirm_code)}</div>
                </div>
                <details className="dshr-details">
                    <summary>
                        {COPY.manual}
                        {ICON_CHEVRON}
                    </summary>
                    <div className="dshr-manual">
                        <code>{descriptor.manual_code}</code>
                        <button
                            className="dshr-btn sm"
                            type="button"
                            onClick={() => {
                                void navigator.clipboard?.writeText(combined);
                            }}
                        >
                            {entryUrl === undefined ? COPY.copy : COPY.copyCombined}
                        </button>
                    </div>
                </details>
            </div>
            {zoomed ? (
                <div className="dshr-zoom" role="presentation" onClick={() => setZoomed(false)}>
                    <div className="dshr-qr">
                        <QrImage payload={pairingPayload(descriptor)} />
                    </div>
                    <p>{COPY.zoomHint}</p>
                </div>
            ) : null}
        </section>
    );
}

function PendingCard({ snapshot, store }: { snapshot: PairingSnapshot; store: PairingStore }): React.ReactElement | null {
    const pending = snapshot.pending;
    if (pending === null) return null;
    const busy = snapshot.busy !== null;
    return (
        <section className="dshr-pc">
            <div className="dshr-pl">
                <span className="dshr-devi">{ICON_PHONE_20}</span>
                <div>
                    <b>{pending.name}</b>
                    <small>
                        {COPY.fingerprint} {pending.fingerprint}
                    </small>
                </div>
                <span className="dshr-tag">{COPY.pendingTitle}</span>
            </div>
            <div className="dshr-pr">
                <div>
                    <div className="dshr-lbl" style={{ marginBottom: 8 }}>
                        {COPY.confirmHint}
                    </div>
                    <div className="dshr-digits lg">{digits(snapshot.descriptor?.confirm_code ?? '')}</div>
                </div>
                <div>
                    <div className="dshr-lbl" style={{ marginBottom: 8 }}>
                        {COPY.grant}
                    </div>
                    <div className="dshr-seg" role="radiogroup" aria-label={COPY.grant}>
                        {PERMISSION_PRESETS.map(preset => (
                            <button
                                key={preset.id}
                                type="button"
                                role="radio"
                                aria-checked={snapshot.preset === preset.id}
                                className={snapshot.preset === preset.id ? 'on' : ''}
                                onClick={() => store.setPreset(preset.id as PermissionPresetId)}
                            >
                                <b>{presetLabel(preset.id)}</b>
                                <small>{presetHint(preset.id)}</small>
                            </button>
                        ))}
                    </div>
                    {/*
            工作区范围默认「含以后新建」：桌面新建的工作区不需要再回来点一次授权，
            关掉才冻结成当前快照。
          */}
                    <div style={{ marginTop: 10 }}>
                        <select
                            className="dshr-sel"
                            aria-label={COPY.workspaceScopeAll}
                            title={snapshot.workspaceScope === 'all' ? COPY.workspaceScopeAllHint : COPY.workspaceScopeSelectedHint}
                            value={snapshot.workspaceScope}
                            disabled={busy}
                            onChange={event => store.setWorkspaceScope(event.target.value as WorkspaceScope)}
                        >
                            <option value="all">{COPY.workspaceScopeAllBadge}</option>
                            <option value="selected">{COPY.workspaceScopeSelectedBadge}</option>
                        </select>
                        <div className="dshr-lbl" style={{ marginTop: 6 }}>
                            {snapshot.workspaceScope === 'all' ? COPY.workspaceScopeAllHint : COPY.workspaceScopeSelectedHint}
                        </div>
                    </div>
                </div>
                <div className="dshr-acts">
                    <button
                        className="dshr-btn"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                            void store.reject();
                        }}
                    >
                        {COPY.reject}
                    </button>
                    <button
                        className="dshr-btn pri"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                            void store.approve();
                        }}
                    >
                        {COPY.approve}
                    </button>
                </div>
            </div>
        </section>
    );
}

function ConnectedCard({ store, device }: { store: PairingStore; device: string }): React.ReactElement {
    return (
        <section className="dshr-pc">
            <div className="dshr-pl">
                <span className="dshr-ok">{ICON_OK}</span>
            </div>
            <div className="dshr-pr">
                <h2>
                    {device} {COPY.connected}
                </h2>
                <p>{COPY.connectedHint}</p>
                <div className="dshr-acts" style={{ justifyContent: 'flex-start' }}>
                    <button
                        className="dshr-btn pri"
                        type="button"
                        onClick={() => {
                            void store.dismissConnected();
                        }}
                    >
                        {COPY.finish}
                    </button>
                    <button
                        className="dshr-btn"
                        type="button"
                        onClick={() => {
                            void store.pairAgain();
                        }}
                    >
                        {COPY.again}
                    </button>
                </div>
            </div>
        </section>
    );
}

/** Service-off state: single-column card with the switch as the way back. */
function ServiceOffCard({ store }: { store: PairingStore }): React.ReactElement {
    return (
        <section className="dshr-pc" style={{ gridTemplateColumns: '1fr' }}>
            <div className="dshr-empty" style={{ padding: 36 }}>
                {ICON_PHONE_20}
                <span>{COPY.serviceOff}</span>
                <button
                    className="dshr-btn pri sm"
                    type="button"
                    onClick={() => {
                        void store.setService(true);
                    }}
                >
                    {COPY.openService}
                </button>
            </div>
        </section>
    );
}

function DeviceList({ snapshot, store }: { snapshot: PairingSnapshot; store: PairingStore }): React.ReactElement {
    const busy = snapshot.busy !== null;
    const revoking = snapshot.busy === 'revoke';
    return (
        <div className="dshr-dl">
            <div className="dshr-dh">
                <h3>{COPY.devices}</h3>
                <span>
                    {snapshot.devices.length} {COPY.deviceCount}
                </span>
            </div>
            {/* 撤销/改权限的结果就贴在列表里：页顶那行错误离这一行太远，用户看不到。 */}
            {snapshot.deviceNotice === null ? null : (
                <p className="dshr-upok">{snapshot.deviceNotice.name === '' ? COPY.revoked : `${COPY.revoked} ${snapshot.deviceNotice.name}`}</p>
            )}
            {snapshot.error === null ? null : (
                <p className="dshr-error" style={{ margin: '0 20px 8px' }}>
                    {errorCopy(snapshot.error)}
                    {snapshot.errorDetail === null ? null : (
                        <span className="dshr-errcode">
                            {' '}
                            · {snapshot.errorDetail.operation} · {snapshot.errorDetail.code}
                        </span>
                    )}
                </p>
            )}
            {snapshot.devices.length === 0 ? (
                <div className="dshr-empty">{COPY.empty}</div>
            ) : (
                snapshot.devices.map(device => (
                    <div className="dshr-row" key={device.device_id}>
                        <span className="dshr-devi">{ICON_PHONE_16}</span>
                        <div className="dshr-w">
                            <b>
                                {device.name}
                                {device.legacy === true ? (
                                    <em className="dshr-legacy" title={COPY.legacyHint}>
                                        {COPY.legacyTag}
                                    </em>
                                ) : null}
                            </b>
                            <small>
                                {COPY.pairedAt} {formatStamp(device.created_at)}
                                {device.last_seen_at === undefined || device.last_seen_at === null
                                    ? ` · ${COPY.neverSeen}`
                                    : ` · ${COPY.lastSeen} ${formatStamp(device.last_seen_at)}`}
                                {device.platform ? ` · ${device.platform}` : null}
                            </small>
                        </div>
                        <select
                            className="dshr-sel"
                            aria-label={`${device.name} 的权限`}
                            value={presetForScopes(device.scopes) ?? ''}
                            disabled={busy}
                            onChange={event => {
                                void store.updateGrants(device.device_id, event.target.value as PermissionPresetId);
                            }}
                        >
                            {presetForScopes(device.scopes) === null ? <option value="">自定义</option> : null}
                            {PERMISSION_PRESETS.map(preset => (
                                <option key={preset.id} value={preset.id}>
                                    {presetLabel(preset.id)}
                                </option>
                            ))}
                        </select>
                        {/*
              工作区范围：默认「全部（含以后新建）」。切换会重新快照当前工作区，
              所以自定义权限（预设反查不到）时禁用它，不能顺手改掉权限。
            */}
                        <select
                            className="dshr-sel"
                            aria-label={`${device.name} ${COPY.workspaceScopeAll}`}
                            title={(device.workspace_scope ?? 'selected') === 'all' ? COPY.workspaceScopeAllHint : COPY.workspaceScopeSelectedHint}
                            value={device.workspace_scope ?? 'selected'}
                            disabled={busy || presetForScopes(device.scopes) === null}
                            onChange={event => {
                                const preset = presetForScopes(device.scopes);
                                if (preset === null) return;
                                void store.updateGrants(device.device_id, preset, event.target.value as WorkspaceScope);
                            }}
                        >
                            <option value="all">{COPY.workspaceScopeAllBadge}</option>
                            <option value="selected">{COPY.workspaceScopeSelectedBadge}</option>
                        </select>
                        {/* 忙时禁用并改文案：以前点了没反应，看起来像坏了。 */}
                        <button
                            className="dshr-rev"
                            type="button"
                            disabled={busy}
                            onClick={() => {
                                void store.revoke(device.device_id, device.name);
                            }}
                        >
                            {revoking ? COPY.revoking : COPY.revoke}
                        </button>
                    </div>
                ))
            )}
        </div>
    );
}

/** 级别 → 严重度（与协议里的 LOG_LEVEL_SEVERITY 同序，只留面板要用的部分）。 */
const LOG_RANK: Record<string, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5 };

/** 面板日志区的三档筛选。 */
type LogTier = 'info' | 'warn' | 'error';

function tierLabel(tier: LogTier): string {
    return tier === 'info' ? COPY.logsLevelInfo : tier === 'warn' ? COPY.logsLevelWarn : COPY.logsLevelError;
}

/** 本地时间的等宽时钟（`14:03:21.412`）；非法时间退回原文。 */
function formatClock(at: string): string {
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return at;
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

/**
 * 一行日志的一句话摘要：异常优先，其次取 data 里最能说明问题的几个键。
 * 只做展示，不参与筛选。
 */
function logSummary(entry: LogEntry): string {
    if (entry.error !== undefined) return `${entry.error.name}: ${entry.error.message}`;
    const data = entry.data ?? {};
    const preferred = ['detail', 'method', 'line', 'source', 'target', 'reason', 'ms'];
    const parts: string[] = [];
    for (const key of preferred) {
        const value = data[key];
        if (typeof value !== 'string' && typeof value !== 'number') continue;
        parts.push(key === 'detail' || key === 'line' ? String(value) : `${key}=${value}`);
        if (parts.length >= 3) break;
    }
    if (parts.length === 0) {
        for (const [key, value] of Object.entries(data)) {
            if (typeof value === 'string' || typeof value === 'number') {
                parts.push(`${key}=${value}`);
                break;
            }
        }
    }
    return parts.join(' · ');
}

/**
 * 更新分发区：显示当前暂存版本，并把本机已构建的 APK 放进分发目录。
 *
 * 宿主不解析 APK 元信息（Node 侧没有 aapt），所以版本号/版本名由 owner 填写；
 * 暂存成功后卡片立即刷新——手机下一次检查即可看到新版本。分发路由被关闭时
 * 仍允许暂存（文件照写），只把「已关闭」标出来。
 */
function UpdateSection({ snapshot, store }: { snapshot: PairingSnapshot; store: PairingStore }): React.ReactElement {
    const state = snapshot.update;
    const [apkPath, setApkPath] = useState('');
    const [versionCode, setVersionCode] = useState('');
    const [versionName, setVersionName] = useState('');
    const [notes, setNotes] = useState('');
    const busy = snapshot.updateBusy;
    const code = Number(versionCode.trim());
    const canStage = !busy && apkPath.trim() !== '' && Number.isInteger(code) && code > 0 && versionName.trim() !== '';
    const latest = state?.latest ?? null;
    const stagedLine =
        latest === null
            ? COPY.updateEmpty
            : `${COPY.updateStaged} ${latest.version_name}（${latest.version_code}） · ${(latest.size / (1024 * 1024)).toFixed(1)} MB · ${latest.sha256.slice(0, 8)}`;
    return (
        <section className="dshr-lg" aria-label={COPY.updateTitle}>
            <div className="dshr-lgh">
                <h3>{COPY.updateTitle}</h3>
                <span>{state === null ? COPY.updateLoading : state.enabled ? `${COPY.updateChannel} ${state.channel}` : COPY.updateDisabled}</span>
            </div>
            <div className="dshr-upb">
                <p className="dshr-upn">{stagedLine}</p>
                {state === null ? null : (
                    <p className="dshr-ups">
                        <code>{state.dir}</code>
                    </p>
                )}
                <div className="dshr-upf">
                    <label>
                        <span className="dshr-lbl">{COPY.updateApkPath}</span>
                        <input
                            className="dshr-upi"
                            value={apkPath}
                            placeholder="D:\\build\\app-release.apk"
                            onChange={event => setApkPath(event.target.value)}
                        />
                    </label>
                    <label>
                        <span className="dshr-lbl">{COPY.updateVersionCode}</span>
                        <input
                            className="dshr-upi"
                            inputMode="numeric"
                            value={versionCode}
                            placeholder="21"
                            onChange={event => setVersionCode(event.target.value.replace(/[^0-9]/g, ''))}
                        />
                    </label>
                    <label>
                        <span className="dshr-lbl">{COPY.updateVersionName}</span>
                        <input className="dshr-upi" value={versionName} placeholder="0.2.1+21" onChange={event => setVersionName(event.target.value)} />
                    </label>
                </div>
                <label>
                    <span className="dshr-lbl">{COPY.updateNotes}</span>
                    <input className="dshr-upi" value={notes} placeholder={COPY.updateNotesHint} onChange={event => setNotes(event.target.value)} />
                </label>
                <div className="dshr-upa">
                    <button
                        className="dshr-btn sm"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                            void store.loadUpdate();
                        }}
                    >
                        {COPY.updateRefresh}
                    </button>
                    <button
                        className="dshr-btn pri sm"
                        type="button"
                        disabled={!canStage}
                        onClick={() => {
                            void store.stageUpdate({
                                apk_path: apkPath.trim(),
                                version_code: code,
                                version_name: versionName.trim(),
                                notes: notes.trim(),
                            });
                        }}
                    >
                        {COPY.updateStage}
                    </button>
                </div>
                {snapshot.updateError !== null ? (
                    <p className="dshr-error" style={{ margin: 0 }}>
                        {errorCopy(snapshot.updateError)}
                        <span className="dshr-errcode"> · stageUpdate · {snapshot.updateError}</span>
                    </p>
                ) : null}
                {snapshot.updateNotice !== null ? <p className="dshr-upok">{snapshot.updateNotice}</p> : null}
            </div>
        </section>
    );
}

/**
 * 高级设置：公网中继（frp tcp 透传）。
 *
 * 折叠起来是有意的：多数人只需要扫码配对；改这里意味着自己托管了一个 frps。
 * token 输入框永远从空开始——宿主从不回传它，只告诉面板「已设置/未设置」，
 * 所以「留空」必须等于「保持不变」，否则每次保存都会把 token 清掉。
 */
function TunnelSection({ snapshot, store }: { snapshot: PairingSnapshot; store: PairingStore }): React.ReactElement {
    const state = snapshot.tunnel;
    const [open, setOpen] = useState(false);
    const [enabled, setEnabled] = useState(false);
    const [host, setHost] = useState('');
    const [frpsPort, setFrpsPort] = useState('7000');
    const [remotePort, setRemotePort] = useState('8443');
    const [localPort, setLocalPort] = useState(String(DEFAULT_TUNNEL_LOCAL_PORT));
    const [proxyURL, setProxyURL] = useState('');
    const [token, setToken] = useState('');
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        void store.loadTunnel();
    }, [store]);
    // 宿主是唯一事实来源：每次读回都重置表单，避免面板显示「已保存但没生效」的假象。
    useEffect(() => {
        if (state === null) return;
        setEnabled(state.enabled);
        setHost(state.host);
        setFrpsPort(String(state.frpsPort));
        setRemotePort(String(state.remotePort));
        setLocalPort(String(state.localPort));
        // 报告里的代理已去掉账号密码；密码只在 frpc.toml 里，这里永远看不到。
        setProxyURL(state.proxyURL);
    }, [state]);
    const busy = snapshot.tunnelBusy;
    const probing = snapshot.tunnelProbeBusy;
    const notice = snapshot.tunnelNotice;
    const relay = state?.relay ?? '';
    // 读失败时必须给出可操作的东西：之前这里永远显示「读取中…」，用户既不知道
    // 出了什么事，也没有重试入口。
    const summary =
        state === null
            ? snapshot.tunnelError === null
                ? COPY.updateLoading
                : `读取失败：${snapshot.tunnelError}`
            : !state.enabled || relay === ''
              ? COPY.tunnelRelayOff
              : state.probe?.state === 'ok'
                ? `${COPY.tunnelProbeOk} · ${relay}`
                : relay;
    // 探测状态是要给人看的一句话：点「测试」之后能立刻知道通不通、通多久。
    // 中继关着也要能显示：用户点了「测试」就该得到「为什么没测」的答案，而不是
    // 一个按下去毫无反应的按钮。
    const probe = state?.probe ?? null;
    const probeText =
        state === null || (!state.enabled && probe === null)
            ? ''
            : probe === null
              ? COPY.tunnelProbeNever
              : probe.state === 'ok'
                ? `${COPY.tunnelProbeOk} · ${probe.latency_ms ?? 0}ms · ${formatStamp(probe.checked_at)}`
                : `${COPY.tunnelProbeBad}：${probe.detail}`;
    const save = async (): Promise<void> => {
        const trimmed = token.trim();
        const ok = await store.saveTunnel({
            enabled,
            host: host.trim(),
            frpsPort: Number(frpsPort),
            remotePort: Number(remotePort),
            localPort: Number(localPort),
            proxyURL: proxyURL.trim(),
            ...(trimmed === '' ? {} : { token: trimmed }),
        });
        if (ok) setToken('');
    };
    const copyToml = async (): Promise<void> => {
        if (state === null) return;
        try {
            await navigator.clipboard.writeText(state.toml);
            setCopied(true);
        } catch {
            // 剪贴板不可用（非安全上下文）时至少让用户能选中文本，不报错打断。
            setCopied(false);
        }
    };
    return (
        <section className="dshr-lg" aria-label={COPY.tunnelTitle}>
            <button
                className="dshr-lgh"
                type="button"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
                style={{ background: 'none', border: 0, width: '100%', textAlign: 'left' }}
            >
                <h3>{COPY.tunnelTitle}</h3>
                <span>{summary}</span>
            </button>
            {!open ? null : (
                <div className="dshr-upb">
                    <p className="dshr-upn">{COPY.tunnelHint}</p>
                    {state?.error === undefined ? null : <p className="dshr-upn">{state.error}</p>}
                    <div className="dshr-dev" style={{ justifyContent: 'flex-start' }}>
                        <span>{COPY.tunnelEnable}</span>
                        <button
                            className={`dshr-switch${enabled ? ' on' : ''}`}
                            type="button"
                            role="switch"
                            aria-checked={enabled}
                            aria-label={COPY.tunnelEnable}
                            disabled={busy}
                            onClick={() => setEnabled(!enabled)}
                        >
                            <i />
                        </button>
                    </div>
                    {/*
            表单按「服务器 → 本机 → 认证」分组：两列栅格，域名与代理占整行，
            端口对端口。以前是 2fr/132px/1fr 的三列塞五个字段，标签一折行就把
            输入框顶成高低不平。
          */}
                    <div className="dshr-upg">
                        <label className="wide">
                            <span className="dshr-lbl">{COPY.tunnelHost}</span>
                            <input className="dshr-upi" value={host} placeholder={COPY.tunnelHostHint} onChange={event => setHost(event.target.value)} />
                        </label>
                        <label>
                            <span className="dshr-lbl">{COPY.tunnelFrpsPort}</span>
                            <input
                                className="dshr-upi"
                                inputMode="numeric"
                                value={frpsPort}
                                placeholder="7000"
                                onChange={event => setFrpsPort(event.target.value.replace(/[^0-9]/g, ''))}
                            />
                        </label>
                        <label>
                            <span className="dshr-lbl">{COPY.tunnelRemotePort}</span>
                            <input
                                className="dshr-upi"
                                inputMode="numeric"
                                value={remotePort}
                                placeholder="8443"
                                onChange={event => setRemotePort(event.target.value.replace(/[^0-9]/g, ''))}
                            />
                        </label>
                        <label>
                            <span className="dshr-lbl">{COPY.tunnelLocalPort}</span>
                            <input
                                className="dshr-upi"
                                inputMode="numeric"
                                value={localPort}
                                placeholder={String(DEFAULT_TUNNEL_LOCAL_PORT)}
                                title={COPY.tunnelLocalPortHint}
                                onChange={event => setLocalPort(event.target.value.replace(/[^0-9]/g, ''))}
                            />
                        </label>
                        <label>
                            <span className="dshr-lbl">{COPY.tunnelToken}</span>
                            <input
                                className="dshr-upi"
                                type="password"
                                autoComplete="off"
                                value={token}
                                placeholder={state?.hasToken === true ? COPY.tunnelTokenSet : COPY.tunnelTokenEmpty}
                                onChange={event => setToken(event.target.value)}
                            />
                        </label>
                        <label className="wide">
                            <span className="dshr-lbl">{COPY.tunnelProxy}</span>
                            <input
                                className="dshr-upi"
                                value={proxyURL}
                                placeholder={COPY.tunnelProxyHint}
                                autoComplete="off"
                                spellCheck={false}
                                onChange={event => setProxyURL(event.target.value)}
                            />
                        </label>
                    </div>
                    {state?.hasProxyAuth === true ? <p className="dshr-ups">{COPY.tunnelProxyAuth}</p> : null}
                    <div className="dshr-upact">
                        <button className="dshr-btn pri" type="button" disabled={busy} onClick={() => void save()}>
                            {COPY.tunnelSave}
                        </button>
                        {state === null ? (
                            <button className="dshr-btn" type="button" disabled={busy} onClick={() => void store.loadTunnel()}>
                                {COPY.tunnelRetry}
                            </button>
                        ) : (
                            <>
                                {/*
                  中继关着也允许点：宿主会回「中继已关闭」这条 incomplete，面板照实渲染。
                  以前这里 disabled={!state.enabled}，按钮看着像坏了，用户也拿不到原因。
                */}
                                <button className="dshr-btn" type="button" disabled={probing} onClick={() => void store.probeTunnel(true)}>
                                    {probing ? COPY.tunnelProbing : COPY.tunnelProbe}
                                </button>
                                <button className="dshr-btn" type="button" onClick={() => void copyToml()}>
                                    {copied ? COPY.tunnelCopied : COPY.tunnelCopy}
                                </button>
                            </>
                        )}
                    </div>
                    {notice === null ? null : <p className="dshr-upn">{notice.text}</p>}
                    {state === null || state.enabled ? null : <p className="dshr-ups">{COPY.tunnelProbeOff}</p>}
                    {/* 每次都要提醒：这一条被踩了两次（先 token、后端口），都是"存了但没重启 frpc"。 */}
                    <p className="dshr-ups">{COPY.tunnelRestart}</p>
                    {/*
            状态是三行固定事实：结果、公网候选、配置文件。做成键值表而不是三段
            裸 <code>，扫一眼就能对上「哪个是哪个」。
          */}
                    <dl className="dshr-upkv">
                        <div>
                            <dt>{COPY.tunnelStatus}</dt>
                            <dd>{probeText === '' ? '—' : probeText}</dd>
                        </div>
                        {relay === '' ? null : (
                            <div>
                                <dt>{COPY.tunnelRelay}</dt>
                                <dd>
                                    <code>{relay}</code>
                                </dd>
                            </div>
                        )}
                        {state === null ? null : (
                            <div>
                                <dt>{COPY.tunnelConfigPath}</dt>
                                <dd>
                                    <code>{state.configPath}</code>
                                </dd>
                            </div>
                        )}
                    </dl>
                    {state === null ? null : (
                        <details className="dshr-updet">
                            <summary>{COPY.tunnelToml}</summary>
                            <pre>{state.toml}</pre>
                        </details>
                    )}
                </div>
            )}
        </section>
    );
}

/**
 * 日志区：宿主环形缓冲的最近窗口，按级别与关键字过滤，逐行可展开完整 JSON。
 *
 * 数据只来自 `ownerLogs`（store 已压到 200 条）；这里再限制渲染条数，
 * 避免一次展开 200 个 `<details>` 拖慢面板。
 */
function LogSection({ snapshot, store }: { snapshot: PairingSnapshot; store: PairingStore }): React.ReactElement {
    const [tier, setTier] = useState<LogTier>('info');
    const [query, setQuery] = useState('');
    const rows = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return snapshot.logs
            .filter(entry => (LOG_RANK[entry.level] ?? 2) >= LOG_RANK[tier])
            .filter(
                entry =>
                    needle === '' ||
                    entry.code.toLowerCase().includes(needle) ||
                    entry.scope.toLowerCase().includes(needle) ||
                    (entry.trace_id ?? '').toLowerCase().includes(needle)
            )
            .slice(-120)
            .reverse();
    }, [snapshot.logs, tier, query]);
    const tiers: readonly LogTier[] = ['info', 'warn', 'error'];
    return (
        <section className="dshr-lg" aria-label={COPY.logsTitle}>
            <div className="dshr-lgh">
                <h3>{COPY.logsTitle}</h3>
                <span>
                    {snapshot.logs.length} {COPY.logsCount}
                    {snapshot.logsBusy ? ` · ${COPY.logsLoading}` : ''}
                </span>
            </div>
            <div className="dshr-lgf">
                {tiers.map(item => (
                    <button
                        key={item}
                        type="button"
                        className={`dshr-chip${tier === item ? ' on' : ''}`}
                        aria-pressed={tier === item}
                        onClick={() => setTier(item)}
                    >
                        {tierLabel(item)}
                    </button>
                ))}
                <input
                    className="dshr-lgq"
                    value={query}
                    placeholder={COPY.logsFilter}
                    aria-label={COPY.logsFilter}
                    onChange={event => setQuery(event.target.value)}
                />
                <button
                    className="dshr-btn sm"
                    type="button"
                    disabled={snapshot.logsBusy}
                    onClick={() => {
                        void store.loadLogs();
                    }}
                >
                    {COPY.logsRefresh}
                </button>
            </div>
            {snapshot.logsError !== null ? (
                <p className="dshr-error" style={{ padding: '0 20px 12px', margin: 0 }}>
                    {COPY.logsError}
                    <span className="dshr-errcode"> · ownerLogs · {snapshot.logsError}</span>
                </p>
            ) : null}
            {rows.length === 0 ? (
                <div className="dshr-empty">{snapshot.logs.length === 0 ? COPY.logsEmpty : COPY.logsFilteredEmpty}</div>
            ) : (
                <div className="dshr-lgl">
                    {rows.map(entry => (
                        <details className="dshr-log" key={`${entry.side}-${entry.seq}-${entry.at}`}>
                            <summary title={COPY.logsHint}>
                                <i className={`dshr-lv ${entry.level}`} aria-hidden="true" />
                                <span className="dshr-ts">{formatClock(entry.at)}</span>
                                <span className="dshr-lgc">{entry.code}</span>
                                <span className="dshr-sc">{entry.scope}</span>
                                <span className="dshr-msg">{logSummary(entry)}</span>
                            </summary>
                            <pre className="dshr-json">{JSON.stringify(entry, null, 2)}</pre>
                        </details>
                    ))}
                </div>
            )}
        </section>
    );
}

/** Rail icon for the panel list entry (16px glyph, currentColor). */
export function RemoteIcon(): React.ReactElement {
    return (
        <svg
            viewBox="0 0 16 16"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <rect x="4.6" y="1.8" width="6.8" height="12.4" rx="2" />
            <path d="M6.8 12.9h2.4" />
            <path d="M11.4 5.2a3.2 3.2 0 0 1 0 5.6" opacity=".55" />
        </svg>
    );
}

/**
 * Main-panel page: the rail entry switches here. Owns the store lifetime so
 * leaving the panel stops polling and timers.
 * @param props.createStore - factory binding transport + locale (injected by the plugin).
 */
export function RemotePanelPage({ createStore }: { createStore: () => PairingStore }): React.ReactElement {
    ensureStyles();
    const store = useMemo(createStore, [createStore]);
    useEffect(() => {
        void store.start();
        return () => store.dispose();
    }, [store]);
    const snapshot = useSyncExternalStore(
        listener => store.subscribe(listener),
        () => store.getSnapshot(),
        () => store.getSnapshot()
    );
    // 日志区只在调试模式下拉取；关闭时连 RPC 都不发。必须放在 snapshot 之后：
    // 依赖数组在 render 期间求值，先引用会撞上 TDZ（Cannot access before initialization）。
    useEffect(() => {
        if (snapshot.debug) void store.loadLogs();
    }, [store, snapshot.debug]);
    return (
        <div className="dshr-page">
            <PageHeader snapshot={snapshot} store={store} />
            {snapshot.error !== null ? (
                <p className="dshr-error">
                    {errorCopy(snapshot.error)}
                    {snapshot.errorDetail !== null ? (
                        <span className="dshr-errcode">
                            {' '}
                            · {snapshot.errorDetail.operation} · {snapshot.errorDetail.code}
                        </span>
                    ) : null}
                </p>
            ) : null}
            {!snapshot.service ? (
                <ServiceOffCard store={store} />
            ) : snapshot.phase === 'pending' && snapshot.pending !== null ? (
                <PendingCard snapshot={snapshot} store={store} />
            ) : snapshot.phase === 'connected' ? (
                <ConnectedCard store={store} device={snapshot.devices[0]?.name ?? ''} />
            ) : (
                <PairingCard snapshot={snapshot} store={store} entryUrl={entryAddress(snapshot).url} />
            )}
            <DeviceList snapshot={snapshot} store={store} />
            <TunnelSection snapshot={snapshot} store={store} />
            <div className="dshr-dev">
                <span>{COPY.debug}</span>
                <button
                    className={`dshr-switch${snapshot.debug ? ' on' : ''}`}
                    type="button"
                    role="switch"
                    aria-checked={snapshot.debug}
                    aria-label={COPY.debug}
                    onClick={() => {
                        store.setDebug(!snapshot.debug);
                    }}
                >
                    <i />
                </button>
            </div>
            {snapshot.debug ? <UpdateSection snapshot={snapshot} store={store} /> : null}
            {snapshot.debug ? <LogSection snapshot={snapshot} store={store} /> : null}
            {snapshot.debug && snapshot.diag !== null ? (
                <p className="dshr-foot">
                    {snapshot.diag.plugin} {snapshot.diag.version} · 协议 {snapshot.diag.protocol.major}.{snapshot.diag.protocol.minor} ·{' '}
                    {snapshot.diag.devices} 台设备
                </p>
            ) : null}
        </div>
    );
}

/** Six digit tiles, grouped 3 + 3 (the CSS supplies the middle gap). */
function digits(code: string): React.ReactElement[] {
    return code
        .replace(/\s/g, '')
        .split('')
        .slice(0, 6)
        .map((char, index) => <b key={index}>{char}</b>);
}

function presetLabel(id: string): string {
    return id === 'full' ? '完全权限' : id === 'chat' ? '可对话' : '只读';
}

function presetHint(id: string): string {
    return id === 'full' ? '可对话，也可执行操作' : id === 'chat' ? '只发消息，不执行操作' : '只能查看会话';
}

/**
 * Where the phone should connect.
 *
 * Order: the plugin's own LAN entry → the Host's LAN addresses → the page
 * origin when it is a real http(s) page. The packaged desktop app runs on a
 * custom scheme and the Host binds loopback, so all three can be absent — then
 * the page must say so and hand over the USB remedy instead of inventing an
 * address the phone cannot reach.
 * @param snapshot - current page state (diagnostics carry the entry reports).
 */
function entryAddress(snapshot: PairingSnapshot): { url?: string; command?: string; pending?: boolean } {
    const lan = snapshot.diag?.lan;
    const lanUrl = lan?.addresses?.[0];
    if (typeof lanUrl === 'string' && lanUrl !== '') return { url: lanUrl };
    const hostUrl = snapshot.diag?.addresses?.[0];
    if (typeof hostUrl === 'string' && hostUrl !== '') return { url: hostUrl };
    if (typeof location !== 'undefined' && /^https?:$/.test(location.protocol) && location.host !== '') {
        return { url: `${location.protocol}//${location.host}` };
    }
    const port = lan?.loopback_port;
    // LAN 入口还在启动：此时任何地址都是猜的，明确说"准备中"而不是给个连不上的地址。
    if (lan?.state === 'starting') return { pending: true, command: port === undefined ? undefined : `adb reverse tcp:${port} tcp:${port}` };
    return { command: port === undefined ? 'adb reverse tcp:<端口> tcp:<端口>' : `adb reverse tcp:${port} tcp:${port}` };
}

/** Short absolute stamp for a device row (`2026-11-08 20:12`). */
function formatStamp(at: number): string {
    const date = new Date(at);
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Build the `dsh-pair://v1` URI the phone scans. Key names live in
 * `ui/pairing-uri.ts` so the contract has exactly one owner.
 */
function pairingPayload(descriptor: PairingDescriptor): string {
    return pairingUri(descriptor.qr);
}

/**
 * QR rendering from the local encoder (`qr-code.mjs`, ECC L, versions 1–10).
 * A render failure keeps the card usable: the manual code below the QR is the
 * documented fallback.
 */
function QrImage({ payload }: { payload: string }): React.ReactElement {
    const path = useMemo(() => {
        try {
            const { size, matrix } = encodeQr(payload) as { size: number; matrix: boolean[][] };
            let d = '';
            matrix.forEach((row, y) => {
                row.forEach((cell, x) => {
                    if (cell) d += `M${x} ${y}h1v1h-1z`;
                });
            });
            return { size, d };
        } catch {
            return null;
        }
    }, [payload]);
    // 编码失败必须说出来：以前这里返回一个空 <svg>，面板只剩白框，用户以为是"没显示"，
    // 而真正的原因（载荷超出编码器容量）一点线索都没有。
    if (path === null) return <div className="dshr-qrerr">{COPY.qrFailed}</div>;
    return (
        <svg viewBox={`0 0 ${path.size} ${path.size}`} role="img" aria-label="配对二维码" shapeRendering="crispEdges">
            <path fill="#111" d={path.d} />
        </svg>
    );
}

/** Badge drawn in the QR centre; the mascot asset is served by the plugin package. */
/**
 * 二维码中心标记：品牌蓝圆角底 + 白色闪电（路径取自手机端设计系统的 `DshIcons.bolt`）。
 *
 * **尺寸不能放大**：这块底板会遮住二维码中间的模块。实测 191 字符载荷 → 版本 9/
 * 49×49 模块，内框 180px → 模块 3.67px，34px 底板正好盖住 10×10=100 模块（符号面积
 * 的 4.16%）；而编码器用的是 ECC L（容错约 7%）。也就是说现在的图形已经吃掉大半预算，
 * 换成更大或更花的图形会直接把"扫得出来"变成"扫不出来"。
 */
const QR_BADGE =
    'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20" rx="5" fill="%234D6BFE"/><g transform="translate(10 10) scale(0.8) translate(-10 -10)"><path d="M11 2.5L5 11h4.5L9 17.5 15 9h-4.5z" fill="white"/></g></svg>';
