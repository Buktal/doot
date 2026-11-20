# T3 Code 权限模式、审批与策略密钥

T3 Code 用四种 runtime mode 控制 agent 何时需要用户审批，按 provider 能力映射为各家 CLI 的原生权限参数并在不支持时降级；provider 运行中产生的审批、结构化问题与 MCP elicitation 统一为 runtime request 投影，客户端经事务化命令回复后由 adapter 回放给 provider 会话。托管策略（managed policy）在 server 启动时读取一次，为设置提供默认与锁定，并以 `maxRuntimeMode` 上限约束所有线程的 mode。密钥请求让 agent 以私密卡片收凭证，值保存在 server 密钥库的一次性引用或 owner-only 文件中，引用型答案由 1Password secret provider 经 `op` CLI 供给。用户还可主动把当前线程的会话反馈上传给 provider 厂商（见「会话反馈上传」节）。源码基线为 `6ef2c05410b43a06eea6493a0dc66c1c92f5592f`（2026-11-17）；MCP 工具的访问控制归 `mcp-tool-surface.md`，provider 进程/账号/配置目录的隔离事实归 provider 两篇，本文只在 sandbox 交叉处简述。

## Runtime mode 契约

Runtime mode 是 thread 级的权限姿态，共四种，按授权宽度分级：

- 契约定义与排序：`approval-required`（rank 0，Supervised，命令与文件改动都要审批）、`auto-accept-edits`（1，文件编辑自动批准）、`auto`（2，provider 自动审查放行常规动作、其余询问）、`full-access`（3，不做审批提示）。新建线程默认 `full-access`（`packages/contracts/src/providerPolicy.ts:25-32`）；rank 表与「mode 是否宽于 ceiling」的判定在 `packages/contracts/src/providerPolicy.ts:34-43`。
- UI 标签（Supervised 等）是 server 下发的展示层映射，`packages/contracts/src/managedPolicy.ts:170-175`；行为语义的用户文档佐证见 `docs/user/permission-modes.md:13-19`。
- 相互独立的 interaction mode 只有 `default` 与 `plan` 两个值，默认 `default`（`packages/contracts/src/providerPolicy.ts:45-47`）；Claude 在 plan 模式下把写入路由到 permission callback，即使 runtime mode 是 Auto 或 Full access（`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:3376-3384`）。
- mode 与 interaction mode 随 runtime policy 一起在 turn 启动时解析下发（`apps/server/src/orchestration-v2/RuntimePolicy.ts:81-89`），并携带可选的 `approvalPolicy`、`sandboxPolicy`、`reasoningEffort` 覆盖（`apps/server/src/orchestration-v2/RuntimePolicy.ts:62-68`），由 `layerWithOverride` 合入解析结果（`apps/server/src/orchestration-v2/RuntimePolicy.ts:198-227`）。

## Provider 支持面与映射降级

Provider 实例在状态快照里声明自己支持的 mode 集合 `supportedRuntimeModes`（可选字段，`packages/provider-core/src/server/snapshotProbe.ts:102`；wire 上按前向兼容数组解码，`packages/contracts/src/server.ts:234`）。解析 runtime policy 时，未声明或集合为空视为全部支持；声明了但不含当前 mode 时降级为最窄的 `approval-required`（`apps/server/src/orchestration-v2/RuntimePolicy.ts:91-100`），与用户文档「已设在其他 mode 的线程按 Supervised 运行」一致（`docs/user/permission-modes.md:34-42`）。各 provider 的声明：

| Provider    | supportedRuntimeModes                                                  | 位置                                                    |
| ----------- | ---------------------------------------------------------------------- | ------------------------------------------------------- |
| OpenCode    | 全部四种                                                               | `packages/provider-opencode/src/server/status.ts:665`   |
| Pi          | 除 `auto` 外三种                                                       | `packages/provider-pi/src/server/status.ts:57`          |
| Grok        | 除 `auto-accept-edits` 外三种                                          | `packages/provider-grok/src/server/acpSupport.ts:40-44` |
| Antigravity | `approval-required`、`auto-accept-edits`、`full-access`                | `apps/server/src/provider/AntigravityProvider.ts:191`   |
| Kiro        | 仅 `approval-required`、`full-access`（Supervised/Autopilot 两种姿态） | `packages/provider-kiro/src/server/acpSupport.ts:52-56` |
| Muse        | 仅 `approval-required`、`full-access`                                  | `packages/provider-muse/src/server/status.ts:35`        |
| fx          | 仅 `approval-required`、`auto`                                         | `packages/provider-fx/src/server/acpSupport.ts:53-56`   |

映射到原生参数的关键规则：

- Claude：runtime policy 映射为 SDK 的 permission mode（`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:3282-3329`）。显式 `approvalPolicy` 优先：`never` 按 sandbox kind 选 `dontAsk`/`bypassPermissions`（workspaceWrite 或未设时再按 runtime mode 细分），非 `never` 一律 `default`；无覆盖时按 sandbox kind 与 runtime mode 走默认映射（`approval-required`→`default`、`auto-accept-edits`→`acceptEdits`、`auto`→`auto`、`full-access`→`bypassPermissions`）。用户 settings 禁用 bypass 时降级为 `auto`，`auto` 也被禁则降为 `default`（`ClaudeAdapterV2.ts:3353-3358`）；`acceptEdits` 及一切降级场景都要安装 permission callback，保证编辑之外的请求仍能到达用户（`ClaudeAdapterV2.ts:3364-3374`）。
- Codex：每种 mode 映射为一组逐轮默认值（`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:737-787`）：`approval-required`→`untrusted`+`readOnly` sandbox；`auto-accept-edits`→`on-request`+`workspaceWrite`；`auto`→`on-request` 且 approvalsReviewer 为 `auto_review`（provider 自动审查，`CodexAdapterV2.ts:764-771`）；`full-access`→granular approval policy（放行 mcp elicitation、关闭 request_permissions/rules/sandbox_approval/skill_approval，注释说明 `never` 连浏览器与 app 访问提示也在客户端看到之前拒绝）+`dangerFullAccess`。turn 输入中的显式 approvalPolicy/sandboxPolicy 覆盖解码后替换默认值（`CodexAdapterV2.ts:816-824`）。session 级批准（如 `acceptForSession`）按 native thread 与当前 mode 缓存一份可放行的请求 kind 集合，mode 变化即失效重建（`CodexAdapterV2.ts:2152-2174`）。
- fx：Supervised 跑原生 `ask`，`auto` 跑自动审查；但仅当 runtime policy 没有显式 approval/sandbox 覆盖时才允许自动审查，否则一律 `ask`，防止本应受限的策略触发写入（`packages/provider-fx/src/server/acpSupport.ts:57-70`）。
- Kiro：Full access 且无显式 approval/sandbox 覆盖才开 Autopilot；有覆盖时保持 Supervised，让 end-of-turn 审查与工具提示仍走 T3 的 policy（`packages/provider-kiro/src/server/acpSupport.ts:44-50`）。
- Grok：argv 按 mode 选择——`auto` 加 `--permission-mode auto`，`full-access` 加 `--always-approve`，其余（含未设）用裸 `agent stdio`，显式覆盖 Grok 配置里的 always-approve，使 Supervised 不会继承全局放行（`packages/provider-grok/src/server/acpSupport.ts:46-55`）。
- Orchestrator MCP 派生的子线程：请求的 mode 不得宽于父线程，宽了拒绝（`runtime_mode_escalation_denied`）；`inherit` 的 mode 在目标 provider 不支持时降到它支持的最宽档，显式指定的则直接拒绝（`apps/server/src/mcp/delegatedTaskModes.ts:36-75`）。

## 运行时请求协议

Provider 会话运行中的三类用户交互统一建模为 runtime request，落在 execution node 与 turn item 两层投影上：

- 请求 kind：provider 侧为 `command`、`file-read`、`file-change`、`mcp-elicitation`、`permission`（`packages/contracts/src/providerPolicy.ts:49-56`）；编排投影额外有 `dynamic_tool_call`、`user_input`、`auth_refresh`（`packages/contracts/src/orchestrationV2.ts:1288-1291`）。审批决策词表为 `accept`、`acceptForSession`、`acceptAlways`、`decline`、`cancel`（`packages/contracts/src/providerPolicy.ts:58-65`）。
- 投影结构：`OrchestrationV2RuntimeRequest` 记录 id、node、provider turn、native 引用、kind、status（`pending`/`resolved`/`expired`/`cancelled`）、`responseCapability` 与答案字段（`packages/contracts/src/orchestrationV2.ts:1283-1308`）。`responseCapability` 是回复路由的关键：`live`（绑 provider session，审批可带 `supportsFeedback`）、`message`（会话已丢，答案转为新用户消息）或 `not_resumable`（附原因）。
- 审批卡：turn item `approval_request` 携带 requestKind、prompt、reason、provider 名与选项数组（`packages/contracts/src/orchestrationV2.ts:1811-1821`）；选项是 decision+label+可选 warning（`packages/contracts/src/providerPolicy.ts:72-77`）。
- 问题卡：turn item `user_input_request` 携带结构化问题数组（header、question、选项、allowCustomAnswer、multiSelect，`packages/contracts/src/providerRuntime.ts:128-145`）与答案回填（含按问题的附件，`packages/contracts/src/orchestrationV2.ts:1766-1773` 与 `packages/contracts/src/providerPolicy.ts:90-96`）。
- Full access 下的残余审批：thread 虽然 full access，审批仍可能到达用户——来源是用户自己的 ask rule 或 provider 即使 bypass 也强制执行的检查；`ProviderApprovalFullAccessOverride` 取 `ask_rule` 或 `provider_check`（`packages/contracts/src/providerPolicy.ts:67-70`）。Claude 依 SDK 只留下的 `matchedAskRule` 区分两者（`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:4278-4310`）。
- 请求构建（以 Claude 为例）：有 questions 的请求 node kind 为 `user_input_request`，否则 `approval_request`（`ClaudeAdapterV2.ts:8864-8906`）；`supportsFeedback` 只给普通审批，问题与 mcp-elicitation 不给（`ClaudeAdapterV2.ts:8900-8902`）。子 agent 的审批请求以父会话中的 node 呈现（node 可挂 `parentNodeId`，`ClaudeAdapterV2.ts:8866-8876`），用户文档佐证「子 agent 审批出现在父对话中并带其名字」（`docs/user/permission-modes.md:24-25`）。
- Claude 特有：审批待决时用户可直接输入文字，等价 decline+feedback 发给发起请求的 agent（含子 agent），其余待决请求不受影响（`docs/user/permission-modes.md:51-53`）；决策映射到 SDK PermissionResult——`acceptForSession` 生成 session 级权限更新，managed ceiling 下过滤掉 `setMode` 类建议（Claude 不得自行切宽 mode，`ClaudeAdapterV2.ts:4331-4338`），`cancel` 附加 interrupt（`ClaudeAdapterV2.ts:4312-4358`）。MCP elicitation 用固定四选项（Approve/Always allow this session/Decline/Cancel），弥补 CLI 不回传 `_meta.persist` 的会话记忆（`ClaudeAdapterV2.ts:4394-4401`）。provider 撤回的请求（如 PermissionRequest hook 已答）闭环为 cancelled，避免卡片空等（`ClaudeAdapterV2.ts:8941-8980`）。

## 回复流：命令校验、事务化 resolution 与 provider 回放

客户端发出 `runtime-request.respond` 命令（decision/feedback/answers/按问题的附件，`packages/contracts/src/orchestrationV2.ts:3510-3519`），流经四段：

1. Orchestrator 命令处理（投影校验与 resolution 事件）：请求不存在或非 `pending` 拒绝；`not_resumable` 拒绝并回传原因；feedback 仅在「live capability + supportsFeedback + decision 为 decline + 非空文本 + kind 非 user_input」时接受（`apps/server/src/orchestration-v2/Orchestrator.ts:10795-10840`）。`message` capability 的请求（重启后的问题）校验每个问题都已作答并把答案拼成新用户消息重发（`Orchestrator.ts:10870-10936`），随后把请求置为 `resolved` 并附答案（`Orchestrator.ts:10937-10952`）。独立命令 `thread.user-input.dismiss` 可关闭问题卡（`packages/contracts/src/orchestrationV2.ts:3520-3525`）。
2. EffectWorker 副作用：`runtime-request.respond` effect 调用 RuntimeRequestService，失败时追加 `runtime-request.delivery.fail` 命令记录投递失败（`apps/server/src/orchestration-v2/EffectWorker.ts:498-536`）。
3. RuntimeRequestService 守卫（执行层二次校验）：请求缺失、状态非 `resolved`（dispatch 已先持久化 resolution，pending 不可执行）、responseCapability 非 live 或 providerSessionId 不匹配、provider session 不活跃，各自映射为明确的错误 reason（`apps/server/src/orchestration-v2/RuntimeRequestService.ts:17-47` 与 `:80-123`）。
4. Adapter 回放：session runtime 的 `respondToRuntimeRequest(requestId, decision?, feedback?, answers?)` 把答案交给 provider（`packages/provider-core/src/server/ProviderAdapter.ts:598-603` 与 `:791-794`）。任何执行异常统一折入 `unexpected-failure`（`RuntimeRequestService.ts:125-138`）。

## 会话释放与重启后的请求恢复

Runtime request 没有服务端等待超时；其上界是 provider 会话与 server 生命周期：

- 会话释放：手动关闭或 server 关闭时 pending 请求置 `cancelled`，其他释放原因（如运行错误）置 `expired`（`apps/server/src/orchestration-v2/ProviderSessionManager.ts:343-345`）。
- server 重启恢复：恢复服务把 pending 请求分两类处理（`apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts:310-337`）。持久化了完整问题文本的 `user_input` 请求改为 `message` capability——丢失的 provider 回调无法续答，但用户的新消息仍可回答（`:313-326`，事件落在 `:666-675`）；其余 pending 请求（审批、elicitation 等）置为 `expired`（启动触发）或 `cancelled`（关闭触发），capability 改为 `not_resumable` 并附「server 在 resolution 前重启/关闭」的原因（`:676-693`）。turn 中断经 abort 信号把等待中的 Claude 审批折为 `cancel` 决策（`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:4377-4392`）。

## 托管策略（managed policy）

托管策略是管理员部署到机器的策略文件，server 启动时读取一次并在运行期内固定：

- 文档模型：`schemaVersion`（恒 1）、`organization`、可选 `supportUrl`、`settings`（server 设置路径到 `{value, locked}` 的映射，`locked: false` 只补默认、`locked: true` 连 agent 一起锁改）、`limits`（`packages/contracts/src/managedPolicy.ts:123-131` 与 `:13-17`）。`limits` 含 `maxRuntimeMode`、`clients`（desktop/local-browser/remote）、`connect`、`webhookTasks`、`telemetry`（只可关不可开）、`browserCookieImport`、`providers`（`allowedDrivers` 白名单与逐 driver 的实例 pin：锁定、环境变量、binaryPath、launchArgs）、`updates`（`packages/contracts/src/managedPolicy.ts:36-87`）。
- Fail-closed：本构建无法完全执行的策略让 server 拒绝启动而不是「看似受管」——未知 key、错类型、未知 driver 或 driver 不支持的 pin 字段、重复环境变量名都判 Invalid（`packages/contracts/src/managedPolicy.ts:118-122`；`apps/server/src/policy/managedProviders.ts:300-340`；`apps/server/src/policy/managedSettings.ts:365-373` 拒绝 `defaultRuntimeMode` 宽于 ceiling 的策略）。
- 加载与指纹：策略只在启动时读取（`apps/server/src/policy/ManagedPolicy.ts:175-217`）；dev 构建可用环境变量换读取路径以便试策略，release 构建不允许任何用户可设的覆盖（`:176-186`）。`t3 policy show` 用策略 JSON 的 sha256 前 12 位指纹判断运行中 server 装载的是否为已安装版本（`ManagedPolicy.ts:51-70`）。部署位置与「原生策略和文件并存即拒启」见 `docs/user/managed-policy.md:45-56`；`t3 policy templates` 从同一文档生成 macOS mobileconfig 与 Windows ADMX/ADML 模板（`apps/server/src/policy/policyTemplates.ts:1-6`；`docs/user/managed-policy.md:65-77`）。
- 客户端可见面：`ManagedPolicySummary` 只含 organization、supportUrl、锁定设置路径与摘要 limits，不含值；`updates.feedUrl` 因可能携带 token 而被剔除（`packages/contracts/src/managedPolicy.ts:134-142` 与 `:113-114`；server 侧摘要拼装 `apps/server/src/policy/ManagedPolicy.ts:122-156`）。锁定的设置路径判断覆盖父子层级（`packages/contracts/src/managedPolicy.ts:154-163`）。
- 能力拒绝与文案：`managedCapabilityDenial`/`managedRuntimeModeDenial`/`managedUpdatesDenial` 生成统一的「<organization>'s policy does not allow …」式拒绝理由（`packages/contracts/src/managedPolicy.ts:165-168` 与 `:214-228`、`:182-191`、`:239-244`）；无 `remote` 时 `connect` 一并视为关闭（`apps/server/src/policy/managedLimits.ts:76-77`）。

## 模式上限（maxRuntimeMode）的强制链

`maxRuntimeMode` 是「任何 thread 可创建、切换或运行 turn 的最宽 mode」，覆盖用户、agent 与定时任务发起的线程（`docs/user/managed-policy.md:187-193`）。强制分布在四层：

1. 派发前事件审查：命令在命令锁下按其将产生的事件判断——创建或切换到超限 mode 拒 `mode`，在超限 thread 上启动 run 拒 `turn`；降低 mode 与不启动工作的命令保持放行，这是用户把线程降回限内的通道（`apps/server/src/orchestration-v2/DispatchModeLimit.ts:66-97`）。调用方自带的 limit 先被 ceiling 收窄（`DispatchModeLimit.ts:50-61`），运行/交互 mode 超限判定在 `:33-41`。
2. Runtime policy 解析：`layerFromProjectStore` 在解析时再次 `refuseAboveCeiling`，错误携带组织名与「切换该线程的 mode 以继续」提示（`apps/server/src/orchestration-v2/RuntimePolicy.ts:102-119` 与 `:35-54`）；该层同时把 ceiling 写进下发的 runtime policy（`:187-192`），专门兜住编排器没见过的场景，如重启后按旧 mode 恢复的 run（`:35-39` 注释）。`layerEnforcingCeiling` 供组合层叠加同一检查（`:121-138`）。
3. Adapter 侧原生 mode 约束：runtime policy 携带的 `maxRuntimeMode` 让 adapter 拒绝用户在 T3 之外做的原生 mode 选择，Claude 侧还在 `acceptForSession` 时过滤 `setMode` 建议（`packages/provider-core/src/server/ProviderAdapter.ts:48-59`；`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:4331-4341`）。
4. 默认值收窄与拒绝文案：新线程默认 mode 高于 ceiling 时按「最窄优先序」取不超限的最宽档（`packages/contracts/src/managedPolicy.ts:193-205`）；server 设置与项目覆盖同样被压到 ceiling 下（`apps/server/src/policy/managedSettings.ts:222-238`）；定时任务用 `managedRuntimeModeDenial` 拒绝超限请求（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1459`）。

伴生规则：一旦设了 ceiling，每个 provider 的启动配置（binary path、launch args、config home、环境变量整体）归管理员所有——ceiling 会把各 driver 的 launch 字段与整个 `environment` 纳入接管（环境变量可能携带 `CLAUDE_CONFIG_DIR`、`PATH`、`NODE_OPTIONS`，黑名单式列举会漏掉下一个，`apps/server/src/policy/managedProviders.ts:299-353`）。用户文档同旨（`docs/user/managed-policy.md:195-206`）。

## 密钥请求协议

Agent 需要凭证时不进聊天流，而是发 secret request 卡片；值只存在于 server 密钥库，编排记录仅存请求状态（`apps/server/src/secrets/SecretRequests.ts:1-4`；用户文档 `docs/user/secrets.md:52-64`）：

- 卡片生命周期：orchestrator MCP 的 `secret_request` 工具先记录 `pending` 卡片，然后轮询投影等待作答；等待默认 10 分钟、参数上限 1 小时，超时或调用退出即把卡片记为 `cancelled`，只有本次调用能把引用交给 agent（`apps/server/src/mcp/OrchestratorMcpService.ts:145-146` 与 `:2472-2548`）。run 终止同样关卡（`SecretRequests.ts:131-134`）。
- 作答（`answer`）：仅 `pending` 卡可答；`save` 存值、`reference` 现读 secret provider 引用（先失效缓存再读，锁住时以 `reference_unreadable` 携 provider 名失败）、否则 `declined`（`SecretRequests.ts:112-161` 与 `:97-110`）。值编码后写入 server 密钥库，先建存储再记录状态，防止竞态覆盖；记录失败回滚删除已存值，卡片已被等待方关闭则删除未投递的答案（`SecretRequests.ts:141-202`）。
- 一次性引用：`SecretRef` 是 `secret-ref:` 加 32 位 hex，由 HMAC-SHA256（server 随机盐 × threadId+turnItemId）确定性导出，TTL 24 小时（`SecretRequests.ts:33-38` 与 `:84-95`）。`consume` 在信号量内先删除存储再交出值——删不掉就不发放，引用绝不两次使用；读取校验格式、projectId 绑定与 TTL（`:224-270`）。
- 文件投递：`delivery: "file"` 的卡片在作答后把值写入密钥库目录下 owner-only 文件（目录 0o700、文件 0o600、`wx` 标志防符号链接跟随，先写 `.partial` 再原子改名），存储副本在文件完成后删除，实现一次投递；只有卡片明确告知「agent 命令可读」才允许此路径（`:272-326`）。用户直接粘贴进聊天的值经 `savePasted` 走同样的文件通道，按 provider session 命名空间隔离（`:328-344`）。
- 清扫：启动时与每小时扫描过期引用和过期文件并删除（`:346-390`）。

## 1Password secret provider 供给链

设置中的凭证字段可改为引用 secret provider；server 按需读取（如 provider 启动时），凭据本体留在 1Password（`docs/user/secrets.md:26-44`）。供给链分层：

- 定义注册：内置 secret provider 只有 1Password 一种（`apps/server/src/secrets/secretProviderDefinitions.ts:4-6`）。定义含 kind、label、config schema、引用语法判定与占位提示（`packages/secret-provider-core/src/shared/definition.ts:5-13`）。1Password 的 kind 为 `one_password`，账号字段接受 `op --account` 认可的 shorthand/登录地址/ID 且禁止以 `-` 开头；引用语法为 `op://vault/item/field`（2-4 段路径 + 可选 query，长度上限 1024，字符白名单同时把 `{{`、`}}` 与换行挡在 inject 模板外）（`packages/secret-provider-onepassword/src/shared/definition.ts:11-41`）。
- 解析与缓存：`SecretResolver` 按设置中的 `secretProviders` 配置驱动读取（`apps/server/src/secrets/SecretResolver.ts:11-19`）。每次读取（含失败）缓存至 server 生命周期结束，config 变更（如换账号）视为新键；`invalidate`（设置页 Refresh）与 `fresh` 读是仅有的重读通道，`fresh` 读到空值不会覆盖已持有的值（`packages/secret-provider-core/src/server/SecretResolver.ts:1-3` 与 `:96-155`）。读失败引用时返回 provider 的用户命名以便错误提示（`:157-164`）。
- 1Password driver：调用 `op` CLI，统一加 `--cache=false` 跳过会在后台挂起的 `op daemon`（`packages/secret-provider-onepassword/src/server/driver.ts:13-26`）。单引用走 `op read --no-newline`；多引用合并为一次 `op inject`——模板经临时文件传入（`op` 忽略 Node 管道 stdin），引用间以随机分隔符防串值，一次 unlock 取回全部（`:49-77`）。整批读取（含逐个回退）共享 45 秒期限——够触达指纹解锁、又不至于卡死重建——超时的引用按不可读处理（`:14-15` 与 `:94-119`）。

## 客户端 RPC 权限面

`CLIENT_GUARDED_RPC_SCOPES` 把约 50 个写向 RPC 方法映射到环境鉴权 scope（providers/preview/terminal/settings/maintain/orchestration/source-control/access 等），是客户端的增量守卫——server 对每个请求仍然全量鉴权（`packages/contracts/src/clientRpcPermissions.ts:18-89`）。两个方法按输入动态决定 scope：worktree 模式的 PR 准备线程需要 source-control 写 + orchestration operate；带 threadId 的 stacked PR 动作需要 source-control 写 + orchestration read（`:95-115`）。未列出的方法无客户端守卫要求（`:112-114`）。注释逐条给出职责类比，如「停 server 如同关终端会发信号」「列模型消耗存储的 API key，故归模型选择者」「guest 链接如配对链接般交出线程访问」（`:22-29`、`:83-88`）。

## 会话反馈上传（provider.uploadFeedback，数据出境面）

- WS 方法 `provider.uploadFeedback`（`packages/contracts/src/rpc.ts:469,1650-1655`）把当前线程的会话反馈直接上传给 provider 厂商后端；入参仅 `threadId` 与可选 `reason`（用户自由文本，`packages/contracts/src/provider.ts:29-33`）。server 侧取线程的活跃 provider thread 与其会话 runtime：线程从未跑过 provider 会话、会话已停止、driver 未实现反馈上传，三种情形分别拒绝并给出面向用户的文案（`apps/server/src/ws.ts:2568-2608`）。
- 适配器侧是可选端口 `uploadFeedback`（`packages/provider-core/src/server/ProviderAdapter.ts:797`），当前仅 Codex 实现：向 OpenAI 发 `feedback/upload` 请求，`classification` 固定 `"bug"`、`includeLogs: true`（Codex 随请求上传其会话日志）并携带原生 threadId 与可选 reason（`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:8684-8698`）。
- 这是用户主动触发的数据出境通道：客户端入口是 composer 的 `/feedback [reason]` 命令（解析后整条命令不进入线程消息流），要求线程已有活跃 provider turn 否则提示「先开始 Codex 线程再提交反馈」；上传各阶段以 toast 明示「Sending feedback to OpenAI...」，成功展示返回的线程 id（`packages/client-runtime/src/state/threadFeedback.ts:22-29`；`apps/web/src/components/chat/useComposerSend.ts:690-737`）。
- 边界：与运行时请求（审批/问题）无关——反馈不经 provider 会话回放，而是直连厂商后端；非 Codex driver 没有该通道。

## 上界与超时汇总

- 审批/问题等待：无服务端时间上界，由 provider 会话生命周期界定；会话释放或 server 重启即按上文恢复规则闭环。
- 密钥请求等待：默认 10 分钟，调用方可指定但不超过 1 小时（`apps/server/src/mcp/OrchestratorMcpService.ts:145-146`）。
- 密钥引用与文件 TTL：24 小时，读时与每小时清扫双重执行（`apps/server/src/secrets/SecretRequests.ts:36`、`:252-255`、`:346-390`）。
- 1Password 读取：单批 45 秒（`packages/secret-provider-onepassword/src/server/driver.ts:14-15`）。
- 密钥引用一次性：删除先于发放，删除失败即拒绝发放（`apps/server/src/secrets/SecretRequests.ts:259-270`）。
- 托管策略：不可执行即拒绝启动（fail-closed），非超时类上界。

## 主题边界

- MCP 工具访问控制（toolkits、会话注册、工具面）归 `mcp-tool-surface.md`；本文只在请求协议层覆盖 `mcp-elicitation` 这一请求 kind。
- 沙箱：T3 Code 无容器沙箱；契约层有 `ProviderSandboxMode`（`read-only`/`workspace-write`/`danger-full-access`，`packages/contracts/src/providerPolicy.ts:18-23`），随 runtime policy 的 `sandboxPolicy` 覆盖逐轮透传（Codex 默认映射见上文；Claude 在只读 sandbox 下收紧工具清单，`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:3273-3280`）。进程、账号与配置目录边界见 provider 两篇（`provider-adapters.md`、`provider-lifecycle.md`）。
- 环境鉴权与 WS 订阅语义归 `clients-and-remote.md`；本文仅覆盖 RPC 方法的 scope 守卫契约。
