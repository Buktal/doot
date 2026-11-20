# 能力地图完备性审计

对 [参考项目能力地图](capabilities/README.md) 四个项目文档集做收集完备性核查的结论记录。共两轮独立审计，均在 2026-11-20 完成：第一轮逐平台比对源码能力面与文档集；第二轮换枚举角度（CHANGELOG/版本特性、仓库自带 docs 树、RPC/路由/IPC 通道注册表、settings schema 键、CLI 命令表、前端页面/feature 目录、后台任务注册表、迁移文件名）独立重扫后再与第一轮结论对账。两轮的 finding 均要求「文档集检索无承载 + 源码 `path:line` 证据」双重支撑，疑似项单独标注并注明后续复核结果。审计全程只读，未改动四个源码仓库。

## 总判定

**两轮审计后仍不能宣告「收集完整」**：第二轮在四个平台均发现第一轮未列的净新增缺口（合计新增缺失能力域 20 个、覆盖不足 5 处，并撤销第一轮 2 条失准项、修正 4 处引用）。第一轮 A 类（缺失能力域）finding 经二轮逐条独立复核**全部成立**，二轮自查的候选中另有十余项经核实已被文档实质覆盖而排除——即主干判断可靠、缺口清单仍不收敛到零。收敛趋势上，T3Code/Kettu/LoopForge 二轮新增已少于一轮，ZCode（体量最大）二轮新增反超一轮，建议先按清单补录，再以「增量复核新缺口 = 0」作为收敛验收条件。

## 结构性核查结论

全部通过：

- 交叉矩阵 42 个链接 ↔ 42 篇子文档一一对齐，无死链、无孤立文件；各项目 README 均索引本目录全部篇目；`docs/README.md` 可达本目录。
- 四仓库 HEAD 与矩阵记录的基线 commit 一致（T3Code `6ef2c05`、ZCode `fec9759`、Kettu `f5fc36b`、LoopForge `6f606cf`），文档内行号引用仍有效。

## 差距统计（两轮合并）

| 项目                    | 缺失能力域                               | 覆盖不足                | 边界/矩阵问题              | README 自相矛盾 |
| ----------------------- | ---------------------------------------- | ----------------------- | -------------------------- | --------------- |
| [T3Code](#t3code)       | 9（一轮 5 + 二轮 4）＋ 次要 UI 集群 8 项 | 4                       | 0                          | 0               |
| [ZCode](#zcode)         | 15（一轮 5 + 二轮 10）                   | 13（一轮 6 + 二轮 7）   | 1（矩阵注记部分不成立）    | 2               |
| [Kettu](#kettu)         | 5（一轮 2 + 二轮 3）                     | 3                       | 2（理由不精确/指向不完整） | 0               |
| [LoopForge](#loopforge) | 7（一轮 4 + 二轮 3）                     | 6（一轮 8，二轮撤销 2） | 1（矩阵论断错误）          | 0               |

各文档集对主干运行时域（编排/provider/会话/权限/沙箱/交付）覆盖密度普遍很高，绝大多数边界论断在基线下成立；缺口集中在「账户与人侧」「设备与浏览器侧」「工作台客户端侧」「工程基础设施侧」四个扇面。

## 二轮对账与仲裁记录

- 第一轮 A 类逐条独立复核：四平台合计 16 项全部成立（LoopForge 4、ZCode 5、Kettu 2、T3Code 5）。
- 二轮撤销的第一轮 finding：LoopForge「聊天输出流凭据脱敏」（conversation-workbench.md:85 已实质覆盖）、LoopForge「对话侧 CLI 安装入口」（executor-providers.md:154 已实质覆盖）。
- 二轮主张撤销但经仲裁维持的第一轮 finding（二轮 agent 检索范围不含父级矩阵所致）：LoopForge 矩阵「CDP 工具见 sandbox-isolation」引文属实（capabilities/README.md:43 原文核对）；Kettu「内置工具并入 sessions-and-tasks」指向不完整属实（capabilities/README.md:37 原文核对）。
- 引用修正：T3Code「macOS 默认浏览器」证据改指 `docs/user/default-browser.md:1-16` 与 `apps/desktop/src/app/DesktopWebLinks.ts:13`（原引 ElectronApp.ts:202-209 实为 `t3code://` 深链注册，已被 clients-and-remote.md:139 覆盖）；ZCode CLI hooks 分发在 `run.ts:356`（不在 600-665 区间）；Kettu `REPORTS_PER_DAY = 3` 在 `src/agent-host/report-tool.ts:14`；LoopForge 一轮 B 类中 `internal/assistant/…` 路径系虚构，实际位置见 LoopForge 节。
- Kettu idle-release 由「疑似」升级为「确证」；LoopForge「待办验收收件箱」「会话 fork」由「疑似」升级为「确证」。

## T3Code

### 第一轮缺失能力域（二轮逐条复确证）

1. **后台活动策略与主机保活**：三档 preset（performance/balanced/battery-saver）统一控制 git fetch 间隔、provider health 刷新、电源采样及暂停条件（`packages/shared/src/backgroundActivitySettings.ts:7-17`）；策略服务与客户端活动租约（`apps/server/src/background/BackgroundPolicy.ts:14-31`）；run 间 60 秒宽限防睡眠与 caffeinate/systemd-inhibit/Windows inhibitor（`apps/server/src/background/KeepAwake.ts:17-35`）。文档仅 usage-observability.md:24、workspace-checkpoints.md:33 顺带引用。建议归属：usage-observability.md 新增一节。
2. **项目脚本系统（t3.json / ProjectScript）**：`runOnWorktreeCreate/runOnSettle/stopOnSettle/async/previewUrl` 等契约（`packages/contracts/src/project.ts:35-46`）；设置面（`packages/contracts/src/settings.ts:1419-1424`）；执行器 `apps/server/src/project/ProjectSetupScriptRunner.ts`。建议归属：workspace-checkpoints.md + thread-management.md（settlement 联动）。
3. **分支/Diff 审查面（`review.*` RPC）**：`apps/server/src/review/ReviewService.ts:31-42`、diff 源类型契约（`packages/contracts/src/review.ts:3-15`）。与已覆盖的 PR review guide（source-control-delivery.md:87-97）是两个域。建议归属：source-control-delivery.md 并列一节。
4. **存储清理与保留策略**（偏小）：清理 RPC 与检查点/终端/worktree/线程壳清理器（`apps/server/src/storageCleanup.ts`、`apps/server/src/ws.ts:2688-2691`）。建议归属：orchestration-core.md。
5. **客户端键位自定义**（偏小）：server RPC 面（`apps/server/src/ws.ts:2682-2687`）、契约（`packages/contracts/src/keybindings.ts:130-141`）、官方 docs/user/keybindings.md。建议归属：clients-and-remote.md。

### 第二轮新增缺失能力域

6. **发送侧多机负载均衡**：客户端按权重把消息路由到多台已连接机器——`loadBalancingEnabled`/`loadBalancingWeights`（`packages/contracts/src/settings.ts:415-416,338-341`）；composer 发送路由加权选取 `useLoadBalancedEnvironment`（`apps/web/src/components/chat/useDraftEnvironmentRouting.ts:118,145-147`）、不可达警告（`apps/web/src/components/chat/composerSend.logic.ts:38-58`）。文档集零命中。
7. **界面多语言（i18n）**：9 种语言包（`apps/web/src/i18n/translations/`），界面语言设置 `language`（`packages/contracts/src/settings.ts:585,2129`）。
8. **线程标签（tags）**：`ThreadTag` 契约（`packages/contracts/src/threadTags.ts:5-16`）、编排命令 `thread.tag.set`（`packages/contracts/src/orchestrationV2.ts:3222-3228`）、归档视图按标签过滤（`packages/client-runtime/src/state/archivedThreads.ts`）。
9. **向厂商上传会话反馈（数据出境面）**：WS 方法 `provider.uploadFeedback`（`packages/contracts/src/rpc.ts:479`、`apps/server/src/ws.ts:2596-2602`）；Codex 实现向 OpenAI `feedback/upload` 上传 classification "bug" 且 `includeLogs: true`（`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:8684-8691`）。用户可触发，建议在 permissions-approvals.md 或 usage-observability.md 显式记录。

次要 UI 集群（可合并一小节）：无障碍（`settings.ts:537-540`、docs/user/keyboard-focus.md）、数学公式渲染（`settings.ts:602`）、富文本 composer（`settings.ts:521`）、欢迎页/引导（docs/user/welcome-page.md、`apps/web/src/onboarding/`）、活动日志（docs/user/activity-log.md）、用户侧主题切换（docs/user/appearance.md；theme MCP 工具已覆盖，缺用户设置面）、听写翻译英文（`settings.ts:573`）、收藏仓库（`packages/contracts/src/rpc.ts:651-652`）。

### 覆盖不足

1. composer 侧边能力：prompt links（clients-and-remote.md:150 自曝未覆盖）、assistant citations（`packages/shared/src/assistantCitations.ts`）、skills 侧边链（`packages/contracts/src/settings.ts:529`、`packages/contracts/src/composerContext.ts:205-210`、`apps/web/src/components/chat/useComposerMenuItems.ts:296-314`）。
2. 预览浏览器：十源 cookie 导入（`packages/contracts/src/browserImport.ts:5-16`）、managed policy 限制键 `browserCookieImport`（`packages/contracts/src/managedPolicy.ts:83,97`）、macOS 默认浏览器（`docs/user/default-browser.md:1-16`、`apps/desktop/src/app/DesktopWebLinks.ts:13`；一轮所引 ElectronApp.ts:202-209 系深链注册，证据错位但缺口成立）。
3. 项目注册表本体：ProjectService CRUD/图标/侧栏分组（`apps/server/src/project/ProjectService.ts:133` 起、`packages/contracts/src/settings.ts:83-89`）。
4. server 单实例所有权与 boot service 共存：`apps/server/src/serverOwnership.ts:1,50-53`、`apps/server/src/launcherWatch.ts:8-12`。

### 边界与过时

边界论断五条全部成立；无过时信息。二轮经核实已被覆盖而排除的候选：问题附件、portable handoff、V1→V2 线程迁移、信号进程与诊断、webhook 投递细节、reset credit 兑换。

## ZCode

### 第一轮缺失能力域（二轮逐条复确证，第 1 条表述已收窄）

1. **订阅、支付与订单域**（一轮表述「账户 OAuth 与凭据缺失」过强，收窄）：账号层与凭据链已有部分覆盖（model-provider-runtime.md:10、:176、:190；automation-bots-channels.md:83），**真正零覆盖的是支付/订阅/订单面**：购买预览、支付校验、待支付订单、PayPal 探测、企业订单（`packages/services/src/coding-plan-subscription/codingPlanSubscription.ts:85-124`）；仓库能力图列为独立能力群（`apps/dev-docs/src/data/productCapabilityMap.ts:177-183`）。建议归属：model-provider-runtime.md 新增「订阅与支付」节。
2. **工程基础设施：CI/构建/发布、测试平台、质量数据**：构建发布脚本群（`scripts/build-zcode.mjs` 等）、仓库自带 CI/CD 权威文档（`docs/desktop-ci-cd.md`、`docs/desktop-ci-artifact-layout.md`、`docs/ci-cache-strategy.md`）、E2E 平台（`Dockerfile.desktop-e2e`、`docs/webdriverio/`、`docs/testing/`）、`packages/e2e-report`、`packages/formal-proof`（`packages/formal-proof/README.md:1-3`）。12 篇零覆盖。建议：新建一篇或显式声明范围外。
3. **反馈工单与反馈中心**：工单服务（`packages/services/src/feedback/feedbackService.ts:22-40`）与 28 个 UI 文件（`packages/ui/src/feedback/`）。建议归属：ui-workbench-rendering.md + desktop-host-process.md。
4. **受管 Worktree**：每任务独立 worktree、fork 带入未提交改动、删除租约（`packages/services/src/managed-worktree-tasks/CONTRACT.md:1-9`、`docs/git/worktree.md`、`packages/ui/src/managed-worktrees/`）。文档仅 3 处过场提及。
5. **Android 手机壳应用**：Gradle 工程（`packages/android/app/build.gradle.kts:7,16`）、原生壳承载 `/remote` 页与 deep link（`docs/mobile-remote-control-android.md:1-8`）。建议归属：remote-workspace-delivery.md。

### 第二轮新增缺失能力域

6. **Prompt Enhance 提示词增强**（后续修正：HEAD `fec9759` 已整体下线——`packages/shared/src/zcode-protocol/index.ts:31` 实为旧协议死词删除注释，`enhancePrompt` 与 `prompt/enhance` 协议簇均无实现，按历史能力记载，见 model-provider-runtime.md「Prompt Enhance」节）
7. **App Control 模型驱动会话控制**：appControl 反向 RPC 跨项目列表/读正文/等待/fork 产品会话（`packages/services/src/app-control/CONTRACT.md:1`、`docs/zcode-app-control-design.md`）。仅 desktop-host-process.md:43 服务清单四字带过。
8. **`/expert` 专家工作流**：CLI 内置 slash 命令（`apps/zcode-cli/packages/i18n/src/locales/en-US.ts:61`、`apps/zcode-cli/packages/cli/src/command-center/handlers/expert.ts`）。
9. **任务搜索与统一 Command Center（Cmd/Ctrl+K）**：跨命令/任务正文/文件搜索，`searchable_text` 列 20 万字上限（`docs/task-search.md:1-4`）。另构成 README 矛盾（见下）。
10. **任务分组（task-groups）**：跨 workspace 分组组织态（`packages/services/src/task-groups/CONTRACT.md:1-5`、`docs/grouped-task-workspace-bootstrap.md`）。
11. **CLI Session 混合常驻池**：protected/idle/LRU 回收策略（`docs/session-idle-deactivation.md:1-6`、`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/session-residency.ts`）。agent-session-runtime 只写进程内 SessionLifecycle。
12. **ZCode Lite 静态分发**：免桌面 App 的本地 Web 形态（`docs/zcode-lite-static-distribution.md:1-5`；后续修正：设计文档与 HEAD 有落差——`zcode-lite serve` 入口与构建脚本未见实现，已落地为 server 侧 Lite token 鉴权与静态托管，见 remote-workspace-delivery.md「ZCode Lite 静态分发」节的双层口径）。
13. **存储管理设置页**：扫描 `.zcode` 数据根、按类别聚合与清理（`packages/services/src/storage/CONTRACT.md:1-8`、`docs/settings-storage-management.md`）。
14. **资源管理器 UI**：CPU/内存指标卡与分组进程列表（`apps/dev-docs/src/data/productCapabilityMap.ts:386`）。
15. **What's New 弹窗**（量级低）：`docs/help-menu-whats-new.md`。

仅过场提及、无实质覆盖（二轮新增）：Whiteboard 白板（`docs/whiteboard.md:1-6`，仅 ui doc:38 一句）、Rewards 奖励中心（`docs/rewards-embedded.md:1-5`）、Marketing Touch（`docs/marketing-touch-client.md`）、远端 Prompt 附件物化（`packages/services/src/prompt-attachment-transfer/`）、云内容对话框（`docs/cloud-content-dialog.md`）、输出风格服务本体（`packages/services/src/output-style/`）、stdio Tap Proxy（`docs/zcode-stdio-tap-proxy.md:1-5`，开发工具量级）。

### 覆盖不足（一轮）

CLI 管理子命令面（`apps/zcode-cli/packages/cli/src/run.ts:356,600-665` 的 login/logout/plugins/skills/commands/doctor，hooks 在 :356）；composer 语音输入（`packages/services/src/voice-input/CONTRACT.md:1-7`）；内置浏览器的 Chrome 数据导入（`packages/desktop/src/main/browserDataManager.ts:11-21`）；高速卡运行时（`packages/services/src/highspeed/highspeedCard.ts:10-17`；model-provider-runtime.md:170-177 与 agent-session-runtime.md:44 已部分触及）；移动开发插件职能（`apps/zcode-cli/packages/android-emulator-plugin/README.md:1-17`）；深度链接项目信任边界（`docs/security/deep-link-project-trust-boundary.md:1-9`）。

### 边界与矛盾

- 矩阵「发布工程散见各篇」部分不成立：散见的只有消费侧碎片（更新安装器、发行包下载校验），CI 流水线、打包签名公证、E2E 平台与质量数据零覆盖。
- README 自相矛盾 2 处：① README.md:54「usage 事实表 30 天保留」与 config-storage-telemetry.md:85 矛盾（7d/30d 是查询窗口参数，usage 行随 session 级联删除）；② README.md:53 声称 ui 文档覆盖「命令中心」，ui-workbench-rendering.md 实无任何命令中心内容（二轮发现）。
- 其余矩阵注记全部成立；二轮未见「一轮缺失项实际已被覆盖」的反例（Android 壳、工程基础设施经反向 grep 确认零覆盖）。

## Kettu

### 第一轮缺失能力域（二轮逐条复确证）

1. **终端宿主/终端子系统**：`src/terminal-host/` 15 文件约 2389 行（口令等待检测 `password.ts:1-5`、PTY 流扫描 `output-scanner.ts:1-3`、高低水位流控 `flow.ts:4-9`、回放缓冲 `replay.ts`）；agent 侧 5 个 `terminal_*` 工具（`src/agent-host/terminals/tools.ts`）与 UI 面。文档仅 4 处碎片。且 browser-computer-devices.md:3「三类面共用 SurfaceControls」漏掉终端这一第四类消费者，需改「四类」。建议归属：host-architecture.md。
2. **Files 面板**：文件列出/读取/搜索（`src/agent-host/files.ts:1-3`）与 27 个 UI 文件（`src/renderer/src/features/files/`）、外部编辑器打开（`src/main/editors.ts`）。建议归属：desktop-app-and-ui.md。

### 第二轮新增缺失能力域

3. **浏览器登录带入（sign-ins import）**：把 Chrome/Edge/Brave/Arc/Firefox 的站点登录 cookie 复制进内置浏览器（macOS 经钥匙串确认）。实现 15 个文件约 3000 行（`src/main/browser/signins/`）、共享契约 110 行（`src/shared/signins.ts`）、IPC 七通道 + changed 事件（`src/shared/ipc.ts:477-488,541,998-1008`）、renderer store（`src/renderer/src/stores/sign-ins.ts`）。文档集零实质命中（desktop-app-and-ui.md:9 的「Chrome 式」为缩放档位假命中）。本轮最重要新发现。
4. **Overview 页（全局任务/会话总览）**：Inbox/Flow/Timeline 三视图 + 跨会话聚合（`src/renderer/src/features/overview/` 9 文件）。属「README 声称覆盖、正文缺失」错位：kettu/README.md:38 在 sessions-and-tasks 覆盖列声称「任务板与 overview」，sessions-and-tasks.md:91-95 只写会话级 Board 与 workflow 任务页，Overview 零记录。
5. **日志与诊断子系统**：脱敏/轮转/请求日志/debug inspector/报告 bundle（`src/shared/log/`、`src/main/app-log.ts`、`src/main/action-records.ts`、`diagnostics:clear-verbose`）。README.md:37 声称覆盖「宿主日志与 debug inspector」，正文仅 host-architecture.md:13 一句 stdio 转发。

碎片级备注：跨主机会话聚合端口（`src/shared/host-sessions.ts:1-3`）、`devices:save-capture` 落 Downloads（`src/shared/ipc.ts:309-313`）、composer tok/s（`src/shared/output-speed.ts`）。二轮排除候选：settings proxy（仅 updater 使用，desktop doc:66 已记录）。

### 覆盖不足

问题报告子系统碎片化无归属（`src/shared/report.ts`、`src/main/report.ts:76,87` 的 ReportShelf、`src/daemon/problem-report.ts:1-4`、`src/agent-host/report-tool.ts:14` 的每日 3 次上限）；README 索引「站点图标」与 browser doc 错位（`src/main/browser/site-icons.ts`）；idle-release 的 auto/custom/never 三模式与 prompt cache 规则（确证：`IDLE_RELEASE_MODES` 见 `src/shared/idle-release.ts:5`、settings idleSessions 节 `settings-schema.ts:200-205`、「resume 两次丢 prompt cache 的 Claude 版本不释放」例外 `src/shared/idle-release.ts:36-40`）。

### 边界论断核验

无容器沙箱、无插件体系、routines/worktree/更新打包/kettu MCP 服务的归并全部成立。「用户自备 CLI」作为 provider 归并理由与 adapters doc 自述矛盾（PATH 未命中时自行安装回退，`src/agent-host/catalog.ts:1033-1053`；adapters doc:40 自己也记录了该回退），建议改为「安装/登录生命周期并入 agent-protocol-adapters」；「内置工具并入 sessions-and-tasks」指向不完整（工具主体由 mcp doc 与 browser/devices 两篇承载）。无过时信息。

## LoopForge

### 第一轮缺失能力域（二轮逐条复确证）

1. **每运行 Agent 浏览器（Playwright MCP + 实时面板视图）**（最大缺口）：默认附带专属浏览器，经 `@playwright/mcp@0.0.83` 驱动、按 Sandbox 类型给 docker sidecar 或宿主 Chromium（`internal/runtime/browser.go:29-44,83-112`、`internal/runtime/runner.go:27`）；运行详情面板实时浏览器视图（`internal/httpapi/server.go:536-537`、`internal/httpapi/browser_stream.go:14-18`）。文档仅 3 处边缘提及。建议归属：sandbox-isolation.md（主）+ conversation-workbench.md（面板视图）。
2. **认证与账号管理面**：企业 SSO code 兑换（`internal/httpapi/auth.go:284-320`、`internal/auth/client.go:34-45`）、本地验收登录、首管理员 setup、注册开关、平台管理面 `/api/users`、`/api/platform/*`（`internal/httpapi/server.go:239-269`）。建议归属：api-mcp-and-assets.md 认证节扩展或 deployment-and-operations.md。
3. **用户 Git 凭据供给与管理面**：GitHub OAuth device-flow（`internal/httpapi/github_auth.go:153-240`）、工蜂 OAuth（`internal/gongfeng/oauth.go:1-35`）、用户 SSH 密钥与 HTTP 凭据 CRUD + 校验（`internal/httpapi/server.go:280-288`）。文档只写凭据进沙箱的注入机制，未写来源与维护。建议归属：sandbox-isolation.md 增「凭据来源与管理面」节。
4. **LoopForge Local（legacy Python CLI）**（低严重度）：`local/` 与 repo README 整节（`README.md:193-205`）仅布局表一行，且无边界备注声明有意不覆盖。补一条边界说明即可。

### 第二轮新增缺失能力域

5. **外部工作项自动同步（工蜂/TAPD sync 面）**：同步配置、缺省 300s 自动间隔、日志/状态查询、经外部连接器建单（`internal/httpapi/sync.go:10-35,61-75`、`internal/httpapi/server.go:570-576`、6 个公共操作 `internal/application/operations.go:114-119`、管理页 `web/app/sync-schedule.js`）。注意断链：delivery-loop.md:3 明写「TAPD/工蜂同步归 api-mcp-and-assets.md」，该篇却无对应章节。
6. **运行工作区在线编辑面**：takeover/release、文件写、终端、tree/file/diff/search 读、commit（`internal/httpapi/run_workspace_edit.go:53,76,173`、`internal/httpapi/server.go:527-544`、`migrations/011_run_workspace_editor.sql`、CHANGELOG 0.4.0 #211）。conversation-workbench.md:125 仅组件名提及。
7. **页面反馈组件**：浮动反馈提交/列表/详情/图片存取（`internal/domain/page_feedback.go:5-7`、`internal/httpapi/server.go:497-500`、`web/app/page-feedback.js`）。仅 deployment-and-operations.md:100 建表一句带过。

### 覆盖不足（二轮撤销 2 条后剩 6 条）

Main Bot 的 SOP 移交提案（`internal/domain/assistant_proposal.go:3-14`、决策端点 `internal/httpapi/assistant.go`）；会话失败诊断（`internal/httpapi/assistant_diagnostics*.go`）；@ 引用体系（`internal/httpapi/assistant_workbench.go:418-443`）；项目/仓库目录管理语义（`internal/application/operations.go:31-35`，一轮误引 internal/domain/）；「待办验收」收件箱（确证，`web/app/approvals.js:1`）；会话 fork/edit（确证，`internal/httpapi/assistant_fork.go`、路由 `server.go:327,333`）。

已撤销的一轮条目：聊天输出流凭据脱敏（conversation-workbench.md:85 已覆盖，实现 `internal/httpapi/assistant_native_approval.go:94-146`）；对话侧 CLI 安装入口（executor-providers.md:154 已覆盖安装路径、原子激活、超时与状态查询）。

### 边界论断核验

**矩阵「CDP 工具见 sandbox-isolation」不成立**（capabilities/README.md:43 原文核对；sandbox-isolation.md 全文无任何 CDP/浏览器内容，而浏览器能力成规模存在，与缺失能力域 1 一并修正）；其余矩阵注记在 HEAD 全部成立。无过时信息；conversation-workbench.md:13 对向导第一步的括注漏「GitHub 访问」（`chatbot/src/QuickAccessWizard.jsx:50`），随凭据供给面一并修。二轮排除候选：SkillHub、知识库、群聊房间/lane、通知、QuickAccess 均与一轮条目对上；`dashboards.js`/`run-activation.js` 为 UI 胶水，后端能力已被覆盖。

## 修补优先级建议

1. **P0（结构性缺口 + 矩阵/索引论断错误）**：LoopForge 浏览器能力 + 矩阵「CDP 工具见 sandbox-isolation」修正；ZCode 工程基础设施 + 「发布工程散见各篇」注记改写；Kettu 终端宿主 + 「三类面」改「四类面」；Kettu 浏览器登录带入（独立能力域约 3000 行零覆盖）；Kettu Overview 与日志诊断两处「README 声称覆盖、正文缺失」错位；LoopForge 外部同步面的文档内断链（delivery-loop.md:3 指向不存在的章节）。
2. **P1（实质能力域缺失）**：ZCode 订阅/支付/订单、反馈工单、受管 worktree、App Control、Prompt Enhance、Command Center/任务搜索、任务分组、CLI 常驻池、ZCode Lite、存储管理页；Kettu Files 面板；T3Code 后台活动策略、项目脚本、review.* 审查面、多机负载均衡、provider 反馈上传（数据出境面，宜优先）；LoopForge 认证与账号、Git 凭据供给面、运行工作区编辑面。
3. **P2（子能力补录与措辞修正）**：各项目其余覆盖不足项与次要集群；zcode/README.md 两处自相矛盾修正；Kettu provider 归并理由改写、矩阵「内置工具并入 sessions-and-tasks」指向补全；conversation-workbench.md 向导括注补「GitHub 访问」；LoopForge Local 边界备注。
4. **收敛验收**：按清单补录后，再跑一轮仅验证「增量新缺口 = 0」的复核作为完备性验收条件。

## P0 修补进度（2026-11-21）

P0 六项与 P1/P2 清单已全部补录（2026-11-21）。P0：LoopForge 浏览器能力（sandbox-isolation.md「每运行 Agent 浏览器」、conversation-workbench.md「运行面板的实时浏览器视图」）与外部同步面（api-mcp-and-assets.md「外部工作项同步（工蜂/TAPD）」，delivery-loop.md:3 断链消除）；ZCode 工程基础设施（新建 release-and-quality-engineering.md）；Kettu 终端宿主与宿主日志诊断（host-architecture.md）、浏览器登录带入与「四类面」修正（browser-computer-devices.md）、Overview 页（sessions-and-tasks.md）。

P1：T3Code 后台活动策略与主机保活（usage-observability.md）、t3.json 项目脚本（workspace-checkpoints.md + thread-management.md）、review.* 审查面（source-control-delivery.md）、多机负载均衡与单实例锁（clients-and-remote.md）、provider.uploadFeedback 数据出境面（permissions-approvals.md）；ZCode 订阅支付（model-provider-runtime.md）、CLI 常驻池（agent-session-runtime.md）、ZCode Lite 与 Android 壳（remote-workspace-delivery.md）、反馈工单/受管 worktree/任务分组/命令中心/语音输入（ui-workbench-rendering.md + desktop-host-process.md）、App Control（tools-subagents-workflow.md）、存储管理页（config-storage-telemetry.md）、CLI 子命令与移动插件/深链信任边界（plugins-skills.md / mcp-hooks-commands.md / permission-mode-approval.md）、stdio Tap Proxy（mcp-hooks-commands.md）；Kettu Files 面板与问题报告归位（desktop-app-and-ui.md）、idle-release 三模式（sessions-and-tasks.md）、站点图标（browser-computer-devices.md）；LoopForge 登录入口与账号管理面（api-mcp-and-assets.md）、Git 凭据来源与管理面（sandbox-isolation.md）、运行工作区在线编辑面与 fork/edit（conversation-workbench.md）、待办验收收件箱（run-approval-recovery.md）、目录管理语义（api-mcp-and-assets.md）。

P2 措辞修正同步完成：zcode/README.md「30 天保留」矛盾修正与索引行同步、Kettu provider 归并理由改写（矩阵「agent 安装/登录生命周期并入 agent-protocol-adapters」）、矩阵「内置工具」Kettu 单元格指向按承载面拆分、conversation-workbench.md 向导括注补「GitHub 访问」、loopforge/README.md 增 LoopForge Local 边界备注。两处审计条目按 HEAD 事实收窄：Prompt Enhance（基线已下线，按历史能力记载）、ZCode Lite（设计文档与实现有落差，双层口径记载）。T3Code 次要 UI 集群 7 项属界面清单主题，由各 ui-feature-tree.md 承载，不入能力域文档。

另：四篇前端功能目录（各子目录 `ui-feature-tree.md`）已按 12 类用户入口做独立收敛复核，确证遗漏 21 处（T3Code 4、ZCode 8、Kettu 7、LoopForge 2）与误收录 1 处（LoopForge「恢复项目」无前端入口）均已修正；如需形式化收敛验收，可再跑一轮点验（预期新增 0）。
