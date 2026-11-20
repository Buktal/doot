# 权限、模式与审批

ZCode 的权限体系拆成两层：`PermissionService` 只做同步策略判定——基于协作模式、工具能力声明、项目/会话规则与风险/副作用声明产出 `allow` / `ask` / `deny`；`PermissionBrokerPort` 只做异步客户端协商——把 `ask` 发布给客户端等待人工决定（apps/zcode-cli/docs/design/v2/permission-broker.md:15-19）。协作模式为六值 `CollaborationMode = "plan" | "build" | "edit" | "yolo" | "guarded" | "auto"`，其中 `auto` 为保留值、判定恒拒绝（apps/zcode-cli/packages/contracts/src/interfaces/session.port.ts:33、apps/zcode-cli/packages/core/src/permission/service.ts:152-159）。本文覆盖规则匹配与判定顺序、各模式策略与 Plan Mode 独立状态、Guarded 危险命令审批、CUA 权限 broker、workspace hook trust 软门禁、深度链接与项目配置信任边界、审批交互投影；hooks 运行时契约归 mcp-hooks-commands.md（本文只写其信任门禁），MCP 工具目录与交互协调只在权限交叉处引用。基线：ZCode commit `fec975905a2abd4c07e35c40d51fa097a2258ec9`（2026-11-13，`chore: sync ZCode source v3.18.2`），引用路径相对 ZCode 仓库根。

## 判定输入、能力解析与决策结果

判定上下文 `PermissionContext` 携带工具名、原始输入、风险级别、当前模式，以及可选的 `planEnabled`（独立 Plan 状态）、`prePlanMode` 与会话工作目录（apps/zcode-cli/packages/core/src/permission/service.ts:36-48）。工具能力 `PermissionToolCapability` 由各 ToolEntry 声明：`userApprovalRule`（Guarded 危险规则）、`alwaysAsk`、`readOnly`、`destructive`、`sideEffectScope`、`riskLevel`、`needsApproval`、`permissionCapabilityGroup`、`permission`（`ToolPermissionSpec`）等（service.ts:50-62）。`resolveCapability` 为未声明字段补默认值：未知工具按内置名单推断只读/写/破坏性，Bash 视为 destructive，非只读工具默认 `needsApproval=true`、副作用范围 `workspace`（service.ts:696-724、652-694）。

决策结果除 `decision` 外携带 `ruleId`（策略来源）、`riskLevel`、`sideEffectScope`、`approvalMode: "user-once"`（Guarded 单次确认）、`optionsPolicy`（判定自带的询问选项策略，覆盖工具声明）与结构化 `alwaysAsk` 标记——下游靠该标记识别 PreToolUse hook 不可抹掉的确认，而非匹配 ruleId 字符串（service.ts:64-84）。

## 项目/会话规则与匹配语义

规则集 `PermissionRuleset` 分 `allow` / `deny` / `ask` 三个行为桶，规则值为 `{toolName, ruleContent?}`；`scope: "session"` 标记群协作任务的记忆授权仅在当前 session 内生效（apps/zcode-cli/packages/contracts/src/interfaces/permission.port.ts:10-33）。匹配语义：

- 主体提取：字符串输入即主体；对象输入依次取 `command`、`url`、`file_path`、`path`、`pattern`、`patch_text` 首个字符串字段；`WebFetch` 专用提取 `domain:<hostname>`（小写、去尾点）（service.ts:357-372、apps/zcode-cli/packages/core/src/permission/rule-matching.ts:9-22）。
- 内容匹配：`suffix:*` 按「等于前缀或以 `前缀+空格/制表符` 开头」匹配（前缀命令 + 任意参数）；含 `*` 时通配符转 `.*` 正则全串匹配（`*` 之外的元字符转义）；否则精确相等（service.ts:381-394、rule-matching.ts:1-7）。
- 工具名归并：规则 `Edit` 同时命中 `Write` 调用（service.ts:338-341）。
- 官方 CUA 保留 key：规则 toolName 为保留值 `zcode:permission-capability:official_cua`（packages/shared/src/zcode-protocol-legacy-types.ts:47）时，只有当前工具条目携带宿主验明的 `official_cua` capability group 才匹配；同名第三方 MCP 与 authority 漂移不能借它升级为可信能力（service.ts:343-355）。
- 行为优先级：`deny` 与 `ask` 规则在模式分支之后、`allow` 规则之前判定（service.ts:170-186、227-234），项目 `allow` 不能跳过 Plan 闸门与 ask 规则。Bash 工具可注入 `rulePolicy`（命令级策略）参与规则评估（service.ts:307-322）。

会话级规则（「Always allow in this session」）存于 `PermissionService` 实例内存，一个实例即一个会话，重启/`/new` 即清空；只服务 alwaysAsk gate，普通工具的模式语义不认它（service.ts:91-102、437-446）。

## 同步判定顺序

`checkPermission` 依序执行（apps/zcode-cli/packages/core/src/permission/service.ts:104-305）：

1. Plan 模式转换工具：`EnterPlanMode` 恒 allow；Plan 未激活时 `ExitPlanMode` 恒 deny（service.ts:111-117，apps/zcode-cli/packages/core/src/permission/plan-mode-policy.ts:20-43）。
2. `requiresUserInteraction` 工具：命中 `disallowedTools` 则 deny，否则 ask（service.ts:119-135）。
3. Guarded 危险命令（`userApprovalRule` 命中且 Plan 未开）：单次确认，先于 YOLO 放行（service.ts:137-141）。
4. `alwaysAsk` 工具：ask 压过所有放行分支但压不过阻断，故先自查 auto 保留拒绝、`disallowedTools`、项目 deny，再查会话免确认与本会话发起的 workflow 修订免确认，最后 ask（service.ts:144-146、407-466）。
5. `yolo` / `guarded` 且 Plan 未开：直接 allow——该分支先于 `disallowedTools` 与项目规则（service.ts:148-150、404-405 注释明示此优先级现状）。
6. `auto`：恒 deny（未实现）（service.ts:152-159）。
7. `disallowedTools` 硬禁用 deny（service.ts:161-168）。
8. 项目 deny / ask 规则（service.ts:170-186）。
9. 定向免审批特例：`ReplyToChannel`（回源频道已授权）、`CronPauseSelf`（只能暂停本轮自身自动化）、预批 WebFetch URL、workflow 草稿目录写入（service.ts:190-204、236-243、248-262、268-281）。草稿免审批是纯路径判定：仅 `Edit`/`Write` 且 `file_path` 落在 `<workingDirectory>/.zcode/workflow-drafts/` 内（非空相对路径、非跨盘符绝对路径、不以 `..` 开头），全程不碰文件系统（apps/zcode-cli/packages/core/src/permission/workflow-draft-path.ts:38、60-90）。
10. Plan 闸门（`planEnabled` 时）：Plan 拒绝优先，闸门未拦下时补做 Guarded 单次确认与 YOLO/Guarded 放行（service.ts:206-225，209-211 注释记录 guarded+Plan 曾免确认执行的修复）。
11. 项目 allow 规则 → 预批 WebFetch → 其余特例 → `allowedTools` 配置 → `confirmationHandledByTool`（工具自收确认）（service.ts:227-299）。
12. 按 `edit` 或 `build` 模式收尾（service.ts:300-304）。

## 模式策略与 Plan Mode 独立状态

- **build**：只读且非 destructive 且免审批 → allow；`critical` 风险 → ask；`high` 风险默认 ask（`autoApproveHighRisk` 默认 false）；低风险 session 级状态更新 → allow；其余有副作用/needsApproval → ask（service.ts:565-629、799-804）。
- **edit**：`permission: "edit"` 且副作用范围 `workspace` 的文件编辑工具直接 allow，其余回落 build 策略（service.ts:631-645；apps/zcode-cli/docs/design/v2/permission-broker.md:19「build 的窄自动化变体」）。
- **yolo**：直接放行（见上文第 5 步优先级）。
- **guarded**：YOLO 基础策略 + 危险命令单次批准，见下节。
- **plan**：闸门只在原模式之上收紧——readOnly 非 destructive 免审批工具直接 allow（保留 ruleId）；需审批的只读工具（WebFetch、readOnlyHint MCP）放过闸门交原模式判定；非只读 MCP 工具在非 yolo/guarded 下 ask 且强制 `optionsPolicy: "no-always-allow"`（Plan 下记住的规则不会生效，不提供始终允许）；显式声明的非破坏 session 级能力 allow；其余 deny（service.ts:503-559）。

**Plan 是独立于权限模式的执行状态**，不是 `mode=plan`：Composer 保存下一次提交的 `{mode: build|edit|yolo, planEnabled}`，菜单 Plan 置顶、独立选中，不改变权限（docs/plan-mode-independent-state.md:7-9）。工具层面 `EnterPlanMode` 免确认进入（apps/zcode-cli/packages/core/src/tool/handlers/plan-mode.ts:122、130），`ExitPlanMode` 声明 needsApproval 且只在 Plan 激活时可用（plan-mode.ts:171、179；plan-mode-policy.ts:31-40）；Plan 优先于 yolo 的工具放行，ExitPlanMode 始终需要审批，批准只关闭 Plan、继续当前 Turn，不改权限也不发新用户消息（plan-mode-independent-state.md:31-32）。持久化上 session_entry 新增 `runtime/execution_state` 类型同时存 `mode` 与 `planEnabled`，assistant 消息附带 planEnabled 供 fork 恢复历史权限边界；Host 经 hello 的 `independentPlanState` 能力声明支持，旧 Host/旧 CLI 只拒绝 `Plan=true` 的新提交，防止字段被剥掉后退化为 yolo 执行（plan-mode-independent-state.md:38-51）。

## Guarded（自主模式）危险命令识别与项目级审批

Guarded 的产品语义是「YOLO 基础策略 + 明确危险命令用户单次批准」，界面名称「自主模式 / Autonomous mode」，描述「在有风险时询问」（docs/dangerous-command-approval-v1-plan.md:67、35）。识别层是有限文法 matcher，不是全量 shell 解释：

- 入口在 Bash 工具能力解析：`mode === "guarded"` 时对 `command` 跑 `matchDangerousCommand`，命中即返回 `{userApprovalRule: "safety.bash.<rule>"}` 交由 PermissionService 消费（apps/zcode-cli/packages/core/src/tool/handlers/bash.ts:119-131；service.ts:137-141）。Shell selection 缺失按 POSIX 文法兜底匹配，显式 `legacy-shell` 返回 unsupported（bash.ts:124-131）。
- 三方言：POSIX bash/zsh 与 Git Bash 共用 Bash AST（解析失败整体 unsupported），CMD 用独立有限解析；命令长度上限 10000 字符；wrapper 白名单首批仅 `env`/`time`/`sudo`（apps/zcode-cli/packages/core/src/tool/handlers/guarded/command.ts:49-67；docs/dangerous-command-approval-v1-plan.md:163、167）。解释器名单（bash/sh/node/python/perl/ruby 等）内的命令不匹配（command.ts:33-48、94）。
- 选项扫描是二维显式声明：`ordering`（`stop-at-operand` | `interspersed`）× `unknown`（`abort` | `continue`），无默认值；wrapper 与 Git 前置参数遇未知选项整体 unsupported，rm/rsync/Git 子命令的未知选项只标记 unsupported 不使已识别证据失效（docs/dangerous-command-approval-v1-plan.md:197-204）。
- 结果三态 `matched` / `notMatched` / `unsupported`：可靠定位的独立命中优先于局部 unsupported；未命中与 unsupported 沿 YOLO 基础策略执行，不表示安全（docs/dangerous-command-approval-v1-plan.md:169；command.ts:11-13）。
- 规则目录（ruleId 前缀 `safety.bash.`）：`remove-critical-path`（rm 递归，或至少两个目标/未引用未转义 glob）、`system-storage`（dd/mount/umount/mkfs\*，独立 `--help/--version` 与无参 mount 豁免，command.ts:114-119）、`git-reset-hard`、`git-clean-force`、`git-push-force`、`git-discard-tree`、`git-stash-clear`、`git-worktree-force-remove`、`rsync-delete`（dry-run/帮助豁免，command.ts:120-128）、`cmd-remove-tree`、`cmd-delete-files`、`find-delete`、`robocopy-delete`（/MIR、/PURGE，可靠 /L 列举豁免）（docs/dangerous-command-approval-v1-plan.md:146-162，2026-09-24 批量删除补充 3-17）。rm 不提供 help/交互豁免——`rm -rf --help` 也确认，是声明的保守取舍（plan.md:171-177；command.ts:100-113）。
- 覆盖限制（声明为已知边界）：matcher 只作用于 Bash 工具，MCP 工具（含 node_repl 的 `js`）与 Bash 内联代码（`node -e`、`python -c`，返回 unsupported）都按 YOLO 基础策略放行（docs/dangerous-command-approval-v1-plan.md:13）。

**审批形态是 user-once**：命中规则产生 `approvalMode: "user-once"` 的 ask（service.ts:486-501），贯穿 broker/事件/投影——不提供项目/会话永久允许，选项投影裁剪到只剩「允许一次 / 拒绝」，`suggestedPermissionUpdates` 为空，`permissionUpdates` 拒绝且不落盘；PreToolUse hook allow 不能代批，该请求不走 hook 竞速（service.ts:79-83；apps/zcode-cli/packages/bootstrap/src/permission-options.ts:103-105；apps/zcode-cli/packages/core/src/tool/executor/permission-flow.ts:264-266、287；docs/dangerous-command-approval-v1-plan.md:236-238）。普通请求保留既有 hook/broker 竞速、工具预览与会话授权。输入改写语义：hook 改写需权限重判并生成新 requestId（guarded 分支除外——executor 对 `mode !== "guarded"` 的 hook modify 才重判，service 侧 Guarded 下可信 broker 的 allow/modify+modifiedInput 视为用户已批准最终输入，不再判权）；主任务可在审批框显式切换完全访问并通过风险确认，子任务与工作流不开放（permission-flow.ts:291-293；docs/dangerous-command-approval-v1-plan.md:229-238、72）。

子任务继承：父会话 guarded 时普通/Explore/嵌套 subagent 的 child yolo 派生为 guarded；动态工作流在 `run-launched` 记录 `subagentPermissionMode`，run 内全部子代理（含 resume）以该模式运行，危险命令经父会话 broker 以 user-once 请求；旧 `/workflow` expert/script child 仍内部 yolo 不接入；无人在线但 broker 存活时 pending 保留等待审批，超时/取消/进程退出不转为允许（docs/dangerous-command-approval-v1-plan.md:252）。模式菜单候选为 build/guarded/plan/yolo，历史 `edit` 值兼容回显不迁移（plan.md:124-129）。

## 异步审批 broker 与响应竞速

- **fail-closed 默认**：无客户端时 `DenyPermissionBroker` 立即 deny；guarded 请求抛可恢复的 ConfigurationError（无权限客户端）。这保证 headless、后台任务与测试不无界等待（apps/zcode-cli/packages/core/src/permission/broker.ts:24-39；apps/zcode-cli/docs/design/v2/permission-broker.md:98-100）。
- **ManualPermissionBroker**：pending 表以 requestId 为键（重复提交同一 requestId 拒绝），支持按 requestId 或 toolCallId 解析/拒绝/查询；`AbortSignal` 取消清理 pending；调用方显式传入 `timeoutMs` 时超时产生 `PermissionTimeout` 可恢复错误，未配置则一直等待客户端（broker.ts:41-167，超时分支 108-126；permission-broker.md:82）。
- **契约**：`PermissionBrokerRequest` 携带完整调用链（requestId/sessionId/turnId/traceId/toolCallId）与可审计的策略来源（mode/ruleId/reason/riskLevel/sideEffectScope/suggestedPermissionUpdates/optionsPolicy/approvalMode/origin）；`PermissionBrokerResult` 的 `decision` 为 `allow`/`deny`/`modify`/保留的 `escalate`，`modifiedInput` 是完整替代输入而非 patch，`permissionUpdates` 表达「本项目以后允许/询问/拒绝这类调用」，`sessionPermissionUpdates` 由 broker 在应答侧合成（wire schema 严格，会话语义不落盘），`inputAdjustments` 携带用户在确认窗内修改的字段（apps/zcode-cli/packages/contracts/src/interfaces/permission.port.ts:54-104）。
- **registered 信号**：异步登记的 protocol broker 在 `requestPermission` 返回值上提供 `registered` Promise，表示应答通道已建立（不持有授权状态）；executor 等登记完成后才发布 `permission_requested` 事件，保证确认窗「可见即可答」，迟到登记不能复活已收口的请求（permission.port.ts:106-114；apps/zcode-cli/packages/core/src/tool/executor/permission-request.ts:48-91）。
- **hook/broker 竞速**：`ask` 时 executor 让 broker 与 PermissionRequest hook 链并发启动、先到的决定生效；broker 先注册应答通道，hook 无决定即退赛（broker 单边等待），hook 故障按退赛处理并记 warn——基础设施故障不替用户做拒绝决定；胜者兑现后立即 abort 败者，败者收尾不阻塞胜者（apps/zcode-cli/packages/core/src/tool/executor/permission-responder-race.ts:1-93）。`claimResponse` 让带提交副作用的应答先取得唯一胜者（permission.port.ts:99-104）。
- **事件与状态**：`permission_requested`（进入 broker 前记录）、`permission_resolved`（最终回复，deny 时工具标 denied）、`permission_denied`（同步拒绝或不可进入 pending）；工具状态 `scheduled → waiting_permission → running/permission_denied`（permission-broker.md:84-97）。

**审批超时上界**：broker 层无固定默认值——`permissionTimeoutMs` 由 runtime 配置可选注入（apps/zcode-cli/packages/core/src/runtime/types.ts:147），未配置时等待无上界，仅受 abort 约束（permission-broker.md:82）。明确的定时上界只存在于 workspace hook review（见下节）。

## CUA（Computer Use）权限 broker 与 official_cua 信任链

services 侧的 `cua-permission-broker/` 目录已收缩为兼容 shim：broker server（51 个文件：brokerServer、Helper install/launch/verify/reaper、native seam、electron backend、MCP injection 等）并入 `@zcode/zcode-cua` 包，协议层（brokerProtocol/helperErrors/socketPath/brokerAuth 等）从 `@zcode/zcode-cua/broker` 子路径导出（packages/services/src/cua-permission-broker/index.ts:1-27）。当前基线的 `@zcode/zcode-cua` v0.6.5 是 API 兼容占位包：所有运行时面（broker RPC、Helper 安装/启动、PiP 会话、native addon）报告 unavailable 并 fail-closed，权限端口保留隐私 fail-closed 语义（packages/zcode-cua/package.json:5、README.md:3-7）。services 保留的实体：macOS 系统权限服务的 descriptor `ICuaPermissionService`（类型契约在 producer，值 descriptor 在 services 的 ServiceChannels.CuaPermission 注册；状态可用性与「省略 options 即不主动抓屏」的隐私谓词只从 producer 纯 ports 子路径复用，避免 renderer 引入 Node 依赖）（packages/services/src/cua-permission-broker/cuaPermissionService.ts:43-55）、已废弃不再注入的 Helper recovery 准入屏障 `CuaAgentAdmissionGate`（cuaAgentAdmissionGate.ts:13-19）、Windows 双阶段传输生命周期的 Helper 宿主与 PiP 会话客户端（windowsCuaDevHelperHost.ts:1-13、cuaPipSessionService.ts:1-8）。

**规则面的信任链**是权限层的关键设计：CUA 工具以 MCP 形态注册，但「官方 CUA」身份不来自可序列化配置字段，而是来自内存 plugin registry——server 配置对象与 bundled 插件身份逐字段同一（`configuredServers[name] === config`）且注入 env 的插件 ID 匹配官方插件时才进入可信名单，用户/项目覆盖的拷贝配置不继承 authority（apps/zcode-cli/packages/bootstrap/src/mcp-config.ts:35-58）。注册 MCP 工具时 `officialCuaServerNames` 缺省即 fail-closed：全部按普通 MCP 处理，不投影官方规范名；验明后才把工具名投影为模型可见的 `mcp__computer-use__*`（handler 仍按 descriptor 原名路由），新旧名称任一命中 deny/allow 规则即生效（apps/zcode-cli/packages/core/src/mcp/index.ts:60-120）。规则持久化用保留 key `zcode:permission-capability:official_cua` 而非工具名（建议规则由 `buildDefaultPermissionUpdates` 按 capability group 生成，apps/zcode-cli/packages/core/src/tool/executor/permission-suggestions.ts:11-22），匹配时再经 capability group 门校验（见「项目/会话规则与匹配语义」节）。宿主 node_repl 的 `js` 因能执行本机代码被特判为 `sideEffectScope: "system"`、`riskLevel: "high"`，不沿用普通 MCP 的 medium/network 默认（core/src/mcp/index.ts:138-148）。CUA 工具的审批路径与普通 MCP 一致（needsApproval 恒 true）：build 下 ask 并可记住项目规则，Plan 下 ask 且不提供始终允许（core/src/mcp/index.ts:148；service.ts:525-537）。

## Workspace Hook Trust 软门禁

workspace/project 级配置 Hook 在执行前有一层独立于普通启用状态的信任准入。domain 模块由 barrel 导出 policy/coordinator/records/types（apps/zcode-cli/packages/core/src/hooks/workspace-hook-trust-domain.ts:1-4）：

- **快照与摘要**：Runtime discovery 把 Hook 声明规范化为 immutable snapshot，为 bundle 计算 `bundleDigest`、为每条声明计算 `hookDeclarationDigest`（sha256）；持久信任以 `workspaceIdentity + hookDeclarationDigest` 为权限 key，逐条审核（coordinator 用 `trustKey` 组合键维护记录表，workspace-hook-trust-coordinator.ts:70-94；信任记录固化授予时刻的 bundle 摘要、事件、命令展示、来源路径与 matcher，workspace-hook-trust-records.ts:4-34）。
- **策略**：默认策略 `mode: "user_decides"`（`builtin:user-decides:v1`），按 workspaceIdentity 覆盖；企业/托管可设 `deny` 或 `allow_trusted_only`；策略 provider 抛错时整体 fail-closed 为 deny；持久信任变更只在 `user_decides` 下允许（workspace-hook-policy.ts:4-7、37-54；coordinator.ts:155-173、54-68）。策略 deny 优先于任何用户授权（docs/specs/workspace-hook-trust.md:51-53）。
- **信任状态机**：逐条判定 `blocked_policy` / `blocked_untrusted`（trust store 损坏）/ `trusted_persistent` / `revoked` / `stale_digest`（同槽位旧摘要记录）/ `pending_trust`，再映射 admissionClass；`effectiveRunnable` 仅在 admitted 且配置启用且策略非 deny 时为真（apps/zcode-cli/packages/core/src/hooks/workspace-hook-trust-evaluation.ts:28-52）。安全修订版本 `{coordinatorEpoch, counter}` 随策略/记录/撤销变化单调递增，用于校验投影新鲜度（coordinator.ts:96-153）。
- **软门禁交互**（与审批弹窗的关键差异）：发送 prompt 时若存在未信任 Hook，turn **不停等审核**——pending Hook 本轮直接跳过（产生 `HookRunBlocked`）并继续执行，聊天底部出现常驻提示条（N 个 Hook 待审核 + 去审核/忽略），用户主动进入 `设置 → 钩子 → 工作区` 后只能逐条建立持久 Trust；无 allow-once 语义；已跳过的 SessionStart 不补跑，信任只作用于未来真实事件；提示条 dismiss 仅本地隐藏，pending admission 经 continuous event 或 replayable snapshot 恢复（docs/specs/workspace-hook-trust.md:45-49；docs/specs/workspace-hook-trust-soft-gate.md:3-35——设计公理是「未信任代码绝不执行」「对话不可被安全决策劫持」「信任是异步行为、作用于未来」）。无交互环境默认 fail-closed，须经显式 CLI 命令预建立精确 Trust（workspace-hook-trust.md:51-53）。授权对象是设置页展示的当前 Hook 声明本身，不是 Hook 命令引用脚本及依赖的传递代码内容（workspace-hook-trust.md:56）。
- **上界**：review flow 超时只使 immutable request 过期，不产生 Trust 或负向决定；`autoResolutionEligible=false`，不进入 AskUserQuestion 的 60s/300s auto-accept；review deadline 显式传 `WORKSPACE_HOOK_REVIEW_TIMEOUT_MS`，V1 为 10 分钟；prompt 请求权威 watchdog 25 秒；attachment 瞬断、renderer reload、replayable gap 不重置 deadline（workspace-hook-trust.md:1405-1424）。
- **门禁开关是受信 bootstrap 输入**：`ZCodeAppOptions.workspaceHookTrustEnabled` 不从 workspace/project 配置或环境变量解析——通用 App 工厂默认关闭（project Hook hard block，不读 Trust store、不建 review、保留磁盘记录），ZCode Protocol 的 Desktop/Web/Mobile workspace Host 在受信边界显式开启；开启只代表进入 Trust admission，绝不代表自动信任（docs/security/deep-link-project-trust-boundary.md:69-85）。

### 深度链接与项目配置的信任边界

同一安全模型向下覆盖两条外部输入路径：deep link 与项目配置文件都不是用户级可信配置——确认「打开目录」不等于确认「执行目录中的代码」（docs/security/deep-link-project-trust-boundary.md:9-12）。

- `zcode://workspace/open` 是外部输入，不等价于用户在应用内选择目录：打开本地目录前必须有用户确认，用户取消时不得缓存或投递 workspace path；deep link 传入的 path 在任何 filesystem probe 之前拒绝 UNC/网络路径；deep-link 确认只授权打开路径，**不建立 Workspace Hook Trust**（deep-link-project-trust-boundary.md:24-27）。
- Windows `zcode://` 协议注册做参数隔离：外部 URL 必须放在 `--` 之后（生产态 `"<ZCode.exe>" "--" "%1"`），`registerDeepLinkProtocol` 是注册 owner 且每次正常启动覆盖旧注册；打包产物签名前关闭 `enableNodeCliInspectArguments`，旧注册尚未更新的窗口期 `--inspect`/`--inspect-brk` 也开不了调试器；参数隔离必须发生在 Electron 原生启动解析之前，应用层 URL 校验与单实例锁不能替代（deep-link-project-trust-boundary.md:16-23）。
- 项目配置文件（自动发现的 `zcode.json`、`.zcode/config.json` 与显式 `projectConfigPath` 用同一白名单）只接受扩展声明与启停：`mcp`、`hooks`、`plugins.enabledPlugins`、`plugins.options`、`skill`、`command`，以及兼容设置页的 `skills[绝对路径]` 开关；`network`（代理/CA/超时）、`storage`（根目录与 session DB）、`permission`、`features`、`memory`、`modelStream`、`logging`、`ui`、`toolConcurrency`、`modelAnomalyGuard`、skills 运行参数与插件全局开关/目录/市场/卸载记录一律不生效——这些字段在 schema 校验前排除，非法值也不使同文件合法声明失效，新增字段默认不向项目开放；用户存储与插件 inventory 根目录不得由项目文件重定向（deep-link-project-trust-boundary.md:28-36）。
- 项目 Hook 声明因此按上文软门禁处理：discovery 只生成 immutable snapshot，持久 Trust 只能由受信 Host 的「设置 → 钩子 → 工作区」审核或显式 `zcode hooks trust` 命令建立（CLI 见 mcp-hooks-commands.md「hooks trust CLI」），repository、环境变量与普通 permission answer 都不能授权；managed `deny` 高于已有 persistent Trust，在下一次 dispatch gate 生效（deep-link-project-trust-boundary.md:37-41）。
- 子代理侧的配套权限规则：subagent profile frontmatter `permissionMode` 按来源处理——用户级（`~/.zcode/agents`）按声明生效；项目级 `.zcode/agents/*.md` 忽略、继承父会话；插件 agent 只在比父会话更严格时生效（从严到宽 plan、build、edit、guarded、yolo，`bypassPermissions`/`dontAsk` 对应 yolo 故不生效），防止插件借宽松声明让子会话命令免审批；父会话为 guarded 时任何来源的放宽声明先收紧为 guarded（deep-link-project-trust-boundary.md:44-54）。

hooks 事件契约与 runner 运行时（事件名、matcher、超时重试等）归 mcp-hooks-commands.md，本文只覆盖上述信任门禁。

## 审批交互在客户端的投影

- **事件投影**：`permission_requested` 将请求加入会话投影的 `pendingPermissions`，`permission_resolved` 移除（deny 时工具状态标 denied）（apps/zcode-cli/packages/contracts/src/events/event-reducer.ts:539-567；apps/zcode-cli/packages/contracts/src/interfaces/session.port.ts:126）。v3 协议映射器把同一投影转为 `pendingPermissions` 与 `pendingRequestIds`（apps/zcode-cli/packages/bootstrap/src/zcode-protocol/session-mapper.ts:557、590）。
- **选项投影**：v3/v4 共用纯函数 `buildProtocolPermissionOptions` 生成四个标准选项——`allow_once`（允许一次）、`allow_project`（「本项目始终允许」，携带由输入提取的 `ruleContent` 建议规则，键取 command/url/file_path/path/pattern）、`deny`（带 provider-visible 的标准拒绝文案，可附用户反馈），以及按 `optionsPolicy` 替换的第三项：`no-always-allow` 裁掉持久规则项（每次调用代码不同的工具，持久规则等于永久关闸），`session-always-allow` 换成会话级免确认（响应不含 permissionUpdates，由 broker 在应答侧合成纯内存的 session 规则）；`user-once` 请求裁剪到只剩允许一次/拒绝（apps/zcode-cli/packages/bootstrap/src/permission-options.ts:4-16、38-106、111-113）。官方 CUA 项目的选项文案特殊化为「Always allow Computer Use in this project」（permission-options.ts:44-92）。
- **legacy 兼容**：旧 v3 客户端认不出会话语义，两种策略在其上都退化为「裁掉 always allow」，避免「名不副实的一次允许」（permission-options.ts:120-128）。
- **多端同源**：desktop continuous 与 mobile replayable 消费同一 CLI/broker 权威与请求终态；CLI/broker 是唯一 pending owner，投影是派生事实，UI 不计算危险性、不做项目持久化；手机断线不取消活着的 runtime 请求（docs/dangerous-command-approval-v1-plan.md:231-234、291、315-318）。群协作会话以 `SessionInfo.permission.scope = "session"` 初始化后，规则加载与记忆更新只用该 session 的 permission 对象（apps/zcode-cli/docs/design/v2/permission-broker.md:131-133）。
- **TUI**：队列式审批 UI，同一时间只展示队首请求；键盘显式选择（默认选中 Deny，Escape 返回 deny），审批框不依赖当前 turn 是否 busy，非主会话请求标注来源；未登记审批入口时 fail-closed（permission-broker.md:108-117、29）。
