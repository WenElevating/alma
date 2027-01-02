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
该测试用真实隧道响应体记录 wireBytes，输出三份 gzip 样本。勿将用户记录写入夹具。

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

## 自动连接和恢复

以自动选路开始为计时起点，预热 5 次后正式采集 100 次，按最近秩记录 P50、P95、P99 和最大值。单列失败和超时。首次配对、有效证书缓存下的重连、网络更换和前台恢复分别统计。真机还要从应用启动测到目录可用，包含系统调度、本地数据读取和网络类型探测。

| 阶段 | 结束条件 | 观测方式 |
| --- | --- | --- |
| `authenticated` | 加密握手完成，`/api/health` 返回已绑定桌面的身份 | Relay P95 尽量低于 300 ms。记录超出幅度，不为达标省略身份校验。 |
| `subscribed` | 三个内层订阅都收到 `wopened` | 对照 `authenticated` 识别桥接耗时。 |
| `directory` | 工作区、会话、审批、问题四项回读完成 | 50 ms RTT、10 Mbps 的流水模拟中，P95 目标为 500 ms 以内。 |
| `resume_verified` | 保留的连接再次核验身份 | 关闭后台监控时也保留 15 秒。没有错过事件或订阅中断时只探活一次。 |
| `resubscribed` | 单通道重开并回读快照 | 单独从内层通道关闭开始计时，核对是否出现不必要的外层重拨。 |

- 自动选路仅在同一绑定、同一网络内优先使用最近五分钟已验证的线路。候选仍最多两个并发。显式 Relay、FRP 沿用指定路径。记录 `tcpMs`、`tlsMs`、`upgradeMs`、`e2eMs` 和 `identityMs`。缺失的阶段不可视为零。
- 只缓存固定证书连接使用的公开信任锚，限定来源与叶证书指纹，最迟七天或证书过期失效。命中时仍需校验 TLS、主机名、有效期和叶证书。缓存缺失或损坏时恢复原来的握手流程。
- 连续收到 `hidden` 和 `paused` 只算一次离开。关闭后台监控时，宽限期内暂停轮询和自动续交，超时关闭连接，回到前台再重连。换网、探活失败或桌面实例改变时重新握手并订阅。切换账号或解除配对后清空旧缓存。
- 内层订阅丢失时，前台立即尝试恢复，再按 200 和 500 ms 间隔补试。超时或三轮失败时完整重连。线程通道恢复后补读工作区、线程列表和聚焦历史，审批或提问通道只补读对应资源。恢复期间不使用失效的审批或提问卡片。
- 同一配对和身份下，模型、工作区、线程列表和最近一个会话的标准尾页可以跨连接复验，每项最多缓存 1 MiB。设置、审批、问题、历史分页与详情、写操作不入缓存。
- `tail=100&view=mobile-v1&toolPreview=1` 通过 `x-alma-history-base` 协商续读。桌面按当前授权后的投影比较版本，未变返回 304，前缀匹配时只返回新行或被修改的末行及其后续行。窗口移动或前缀不匹配时返回完整尾页。手机核对基线、偏移、数量与消息 ID 后还原尾页，复验失败最多补一次普通 GET。旧服务仍可返回完整页。
- 模型目录共享 30 秒，线程统计按模型及内容变化失效，最多保留 16 个线程、每项 4 秒。普通线程更新只刷新线程列表。历史首屏显示后才启动次要读取，空会话或未出帧时最多等待 2 秒。
- 新建页连续切换 Agent 时合并 150 ms 内的选择。可以继续输入，主动发送会结束合并等待并等待真实设置回执。已绑定的会话携带 `expectedAgentBinding`、`expectedPermissionRevision` 和 `confirmCurrent`。进程、工作区、配置、会话身份、模型、推理档位和权限一致时无需再次写入。若恢复出的会话处于新的计划模式，保留原状并要求重新确认。旧客户端可继续使用原设置路径。
- 配对桌面通过 `/api/health` 的 `X-Alma-Turn-Submit: 1` 或会话能力声明支持提交回执。手机校验输入并冻结发送时的设置选择，向 `POST /api/threads/:id/submissions` 提交原命令号。桌面检查权限、设置依赖和运行状态，决定执行、延后或拒绝。手机只在旧版发送路径使用本地设置拦截。
- 发包前保存命令号与原始内容。回包丢失或重启后按原号核对，不能换号重投。延后时用安全存储中的凭据续交，编辑前先撤销原命令。设置写入未确认时也只按原操作号查询。
- 用同一个 `traceId` 对照手机 RPC 的 `firstByteMs`、`wireBytes`、`revalidated`，Go 的 `headersMs`、`totalMs`，以及 Node 的 `[AgentSettings]` 阶段耗时。时间区间有重叠，不能相加。只记录分类与耗时，不输出配对信息、路径、命令行、提示词或工具内容。

### 重现和回退

在前述回环夹具启动前设置 `ALMA_BENCH_PROFILE=paced`、`ALMA_BENCH_RTT_MS=50`。手机测试进程设置 `DSH_ALMA_BENCH_PROFILE=paced`，再设为 `legacy` 做同网络下 LAN 优先且不使用信任缓存的对照。两端均设为 `lan` 可以验证本地直连。Go 未配置时沿用逐次读写延迟的旧夹具，不跨夹具计算改进比例。设置 `DSH_ALMA_SOAK_SECONDS=7200` 会在每轮加入并行读取和资源释放检查。历史测试用 `history-shaped.json.gz` 和 `ALMA_PROFILE_SAMPLES=100` 复现四行、345189 字节的合成负载。

按需使用 `--dart-define=<名称>=false` 重新构建手机，各开关默认启用。

| 开关 | 关闭后的行为 |
| --- | --- |
| `DSH_ALMA_TLS_CACHE` | 每次重新建立固定证书的信任链 |
| `DSH_ALMA_ADAPTIVE_ROUTE` | 使用原有的按网络类型选路顺序 |
| `DSH_ALMA_REPAIR_SUBSCRIPTIONS` | 内层订阅中断时完整重连 |
| `DSH_ALMA_READ_CACHE` | 禁用条件 GET、模型和统计缓存，线程变化时全量读取目录 |
| `DSH_ALMA_BACKGROUND_PREPARATION` | 准备时锁定输入框并恢复 60 ms 等待 |

宿主启动时设置 `ALMA_DISABLE_AGENT_CONFIRM=1` 可回退到完整设置流程，原有绑定与权限修订检查仍保留。上线前分别检查新旧端组合、真实 Agent 冷启动、移动网络切换、前后台恢复和公网 Relay。

## 受管会话的模型、思考强度与手动压缩

升级同一构建的 Go、Node、DSH 补丁与 ZCode 桥，再更新小鲸。直连客户端按 `GET /api/threads/:id/agent-settings` 返回的能力选择路径。旧桌面继续使用同步接口。新版设置仍走条件 PUT，压缩回执仅对通过 Go 验证的原配对、可见的 native 线程开放。

| 场景 | 验收依据 |
| --- | --- |
| 设置与发送 | `settingsRevision` 只比较相等性。首次配置先读桌面修订，包含 0。发送时有在途选择则绑定设置操作号，已有修订则绑定该修订，无指定选择或已知修订时可由桌面采用当前设置。另一端修改设置后，携带旧修订的消息必须在写入前被拒绝。无指定强度显示“跟随 Agent”。同会话只改强度时检查底层调用次数和下一轮实际档位。 |
| 受理 | `controlCapabilities.compact.available` 和 `compactOperations` 均开启时，向 `POST /api/threads/:id/operations` 提交 `kind=compact`、随机 `operationId` 和 `expectedSettingsRevision`。202 只证明已登记。同号同内容返回已有记录，不同内容冲突。 |
| 断线与重启 | `thread_operation_updated` 只触发原配对按原号 GET。线程快照、无编号广播和历史刷新不能确认本机操作成功。切后台、杀掉手机进程再恢复，核对原号并检查仅一次原生调用。 |
| 无法确认 | 桌面重启时，未开始的请求返回 `not_dispatched`。已开始的请求有对应原生标记才恢复成功。证据缺失时保留 `unknown` 并阻止原线程继续写入，可新开会话。不要手工删锁或重发。终态详情和去重记录分别在后续受理时清理超过 7 天和 30 天的内容。 |

ZCode 优先复用持有原会话的桥。DSH 须在当前连接上声明压缩扩展，Codex 须声明 `/compact`，并返回同一项的结构化开始和完成事件及正常的轮次结束。其他 native 会话缺少能力时保持禁用。Alma 管理历史的摘要另行展示。真实长会话验收应核对压缩前后的原生会话 ID、上下文用量和下一轮上下文，单独统计受理、执行、恢复和失败耗时。

在 Alma 根目录运行 `pnpm build:server` 后执行 `node scripts/test-agent-controls.mjs`。它使用隔离数据库和模拟的 Go 身份、ZCode 桥，覆盖 HTTP、WebSocket、重复提交、抢写、过期发送、配对隔离和重启恢复。

可选的离线联调使用本机已安装的 CLI 和临时用户目录。未设置对应环境变量时跳过该项。

| 环境变量与入口 | 检查内容 |
| --- | --- |
| `ALMA_TEST_DSH_CLI` 指向 DSH 的 `lib/bin.js`，运行 `pnpm exec vitest run electron/dsh-acp-control.test.ts` | 在 DSH 0.2.0-rc.2 模拟模型流式回复。检查空会话、非所属会话、切换模型和强度、实际写入摘要，以及下一轮用摘要替代原长文。 |
| `ALMA_TEST_CODEX_ACP` 指向 `@agentclientprotocol/codex-acp` 的 `dist/index.js`，运行 `pnpm exec vitest run electron/acp-session-lifecycle.test.ts -t "keeps the selected model"` | 使用真实 ACP 客户端和 Codex ACP 2.18、模拟 app-server。检查只派发一次压缩，同会话下一轮收到选定的模型和强度。标准 v1 的开始帧是名为 `Compact conversation` 的 `think` 工具，完成帧可能只有同一工具 ID 和状态。 |

这些检查覆盖协议和本地状态。正式放量前仍需用真实模型、Android 设备和外网链路分别验收。

启动时设置 `ALMA_DISABLE_COMPACT_OPERATIONS=1` 停止受理新的异步压缩，原号仍可查询。`ALMA_DISABLE_DSH_COMPACT=1` 和 `ALMA_DISABLE_CODEX_COMPACT=1` 可分别关闭对应手动通道。回退前核对所有在途操作，保留原数据库。
