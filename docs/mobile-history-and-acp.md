# Alma 与小鲸直连的历史、计划和工具验收

适用于 Alma 原生加密连接和小鲸的 `AlmaBackend`。普通 DSH 插件的分页协议不受影响。

## 灰度与回退

1. 在隔离配置中先升级桌面。Go 服务、Node 服务、ZCode ACP 桥和原生桌面应来自同一构建。保留原有数据库，先用旧客户端验证读取和发送。
2. 再升级少量手机，分别检查空会话、长历史和生成中的会话。按相同设备、网络、数据量对比冷开、返回和断线重连，单列 P50、P95、失败率及从未显示正文的次数。
3. 服务端可在启动时设置 `ALMA_MOBILE_HISTORY=0` 关闭精简历史，已发出的摘要仍可读取详情。手机可分别使用 `--dart-define=DSH_ALMA_COMPACT_HISTORY=false` 和 `--dart-define=DSH_ALMA_TUNNEL_COMPRESSION=false` 重新构建，隔离历史投影和压缩问题。这些开关不影响认证、审批或加密。
4. 错批计划、误报执行成功或跨会话出现正文时立即停发。保留脱敏的事件顺序，在没有进行中任务时回退匹配的桌面组件。不得重放审批、重新执行历史命令或批量改写旧记录来修正显示。

## 历史的读取边界

| 场景 | 请求或行为 | 核验点 |
| --- | --- | --- |
| 冷开 | `GET /api/threads/:id?tail=100&view=mobile-v1` | 先收到增量时等待完整基线，再按同代连续序号合并。首屏应定位到最新回复，正文不缺前缀、不重复。 |
| 上翻 | `?before=<首行存储 ID>&limit=100&view=mobile-v1` | 连续前插且阅读位置稳定。锚点失效返回 409，重新取尾页。 |
| 展开过程 | `?view=mobile-v1&detail=<存储 ID>&tail=1` | 只接受当前会话活动路径上的同一行。旧服务若忽略详情参数，返回的普通尾页不能替代该行。 |
| 切回 | 仅用短时内存预览先显示，随后刷新 | 预览不能作为审批或发送依据。切换、删会话和重连后，旧请求不得复活旧内容。 |

精简页带 `mobileView=mobile-v1`，有延迟详情的行和部件带 `mobileDeferred=true`。未协商时继续使用完整快照。Go 正在生成的会话保留完整水位。128 KiB 是按轮裁剪的目标，最近一轮、活动行、计划和审批可能超出预算。初次查询最多 100 行，跨页的超长单轮仍需上翻。超过解码上限的 HTTP 响应或实时帧必须失败，禁止把截断内容当成完整消息。

按 `history.stage.recorded` 的 `transport` 阶段检查传输字节、解码字节和耗时，再看 `sync.baseline.ready` 的请求、合并耗时及 `first_reveal` 的首屏时刻。预览可以先于基线出现，各阶段可能重叠。对照 `sync.gap` 排查重复回读。日志不记录配对链接、审批正文和工具输入输出。

## 计划与工具

- 用隔离工作区从 `guarded` 进入计划，批准后核对 ZCode 的 `planEnabled=false`、原基础权限、Alma 的权限修订号和手机权限胶囊。重连并发送下一条消息，不得再次进入计划。再覆盖拒绝、过期卡片、正文变化和另一端抢先处理。
- 推送丢失时手机只读设置，约 4.2 秒后停止短时等待。恢复时按绑定的 ZCode 会话核实模式。没有可靠证据时保留最后确认的状态，按提示重新选择权限。不要根据工具成功或超时推断权限。
- 分别执行无副作用的成功命令、返回非零退出码的命令和明确拒绝的操作。核对桌面与手机的结果、拒绝理由和调用标识。另开并发会话复用相同调用 ID，两个结果必须独立。历史兼容仅针对已确认成功且残留指定 ACP 动态工具注册错误的记录。
- 放量前另验 Android 真机、真实 ZCode 模型、公网 Relay 或 FRP、网络切换和长时间运行。回环服务和模拟器结果不能替代这些数据。

## 0.7.75 的协议边界与复测方法

- 历史请求在原路径追加 `&toolPreview=1`。只有支持的宿主才回显 `toolPreview: true`。成功的普通工具输入和输出可以分别延迟，旧客户端继续使用原来的投影。完整详情按原存储行与部件索引回填。未回填之前禁止复制摘要为命令。
- 权限读取仍为 GET。需要核实时调用 `POST /api/threads/:id/agent-settings/reconcile`，返回设置和 `reconcileStatus`。校正和手动写入携带 `expectedPermissionRevision` 与 `expectedAgentBinding`。409 后只回读，不自动重试。校正不创建会话、不重放审批，证据不足时由用户选择权限。
- `GET /api/agent-catalog?defaults=preview` 会触发同配置的单次后台刷新。仅 `defaultsFresh=true` 的值可以用于预选。创建时用 `defaults=1` 读取有效配置。配置失效不能用第一行 DSH 模型代替。
- 自动连接按网络类型排序，第二个候选延迟 150ms，最多两个并发。只有已核验目标桌面的连接可以订阅。认证可用、订阅和目录同步分别计时。

### 合成负载

在 Alma 根目录设置 `ALMA_HISTORY_BENCHMARK_DIR` 为独立的临时目录，执行
`pnpm exec vitest run electron/mobileThreadHistory.performance.test.ts`。
在 server-go 目录使用同一环境运行
`go test ./internal/mobilerelay -count=1 -run TestHistoryPreviewWire -v`。
该测试用真实隧道响应体记录 wireBytes，输出两份 gzip 样本。勿将用户记录写入夹具。

在 dsh-mobile 的 apps/mobile 下执行
`flutter build windows --profile -t tool/alma_history_profile.dart`。
设置 `ALMA_HISTORY_GZIP` 指向上述 history-preview.json.gz，`ALMA_PROFILE_OUTPUT` 指向可写的结果文件后启动 Profile/mobile.exe。
默认网络为 50ms RTT、10Mbps、零丢包，预热 5 轮，冷开和缓存重进各 30 次。
以最新正文标记进入视口并完成栅格化的第一帧统计 P95，分别小于 900ms 和 200ms，定位超时必须为零。
发送就绪和可读首帧分别统计。

在 server-go 下运行 `go run ./internal/mobilerelay/testdata/connectionbench <server.pem> <server.key>`，
使用小鲸 test/fixtures/tls 的测试证书。将其输出的三段回环端点整行传入 `DSH_ALMA_RACE_FIXTURE`。
在 apps/mobile 下执行 `android/gradlew -p tool/alma-jvm jar`，
将 `DSH_ALMA_RACE_JVM_JAR` 设为 build/alma-jvm/libs/alma-jvm.jar 的绝对路径，
再运行 `flutter test test/app/alma_connection_perf_test.dart -r expanded`。
测试结束关闭夹具。认证可用 P95 应小于 1s。常驻 JVM 用于模拟 Android 的进程生命周期，
此结果独立于 Windows 首屏测试，不能相加推算公网耗时。
