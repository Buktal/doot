# LoopForge 对话工作台与前端

源码基线 `6f606cf2a7354f05d1dbf2085f4eb832b7e89ccb`（2026-11-19）。本文覆盖 LoopForge 的对话工作台子系统：Main Bot 会话模型与排队/引导、会话 fork/edit、Space/Room 协作模型（含已退役的群组任务遗产）、角色原生子 Agent 调用、三档确认模式与 PreToolUse 审批网关、会话 MCP 网关（CLI 的平台工具面）、对话工作区生命周期、运行面板的实时浏览器视图与 dev server 原生预览、运行工作区在线编辑面、企业微信 Bot 卡片与通知，以及 React chatbot + 原生 JS 管理界面两套前端形态。SOP 引擎侧的审批操作集与运行恢复见 run-approval-recovery.md；沙箱隔离与 Git 凭据见 sandbox-isolation.md；REST/MCP API 整体面见 api-mcp-and-assets.md。

## Main Bot 会话模型与排队/转向

会话（AssistantSession）按来源分三类：`chat`（普通对话）、`sop`（SOP 运行持有的共享会话）、`scheduled`（定时任务产物，同一任务反复运行共用一个会话）。`internal/domain/assistant.go:8-15,171-176`。会话记录参与者列表（含版本号与未知参与者标记）、历史修订号（HistoryRevision，编辑历史时递增）、分支字段（ParentSessionID/RootSessionID/ForkMessageIndex）与工作区绑定（WorkspaceRunID 借用的工作区、OwnWorkspaceRunIDs 本对话自开的工作区）。`internal/domain/assistant.go:166-216`。执行目标（pool + 可选 runnerId）在首轮前可换，一旦有消息、运行记录或子会话即锁定；`internal/domain/assistant.go:136-157`。

一次回复是一个 generation：`POST /api/assistant/generations` 校验后立即返回 202，模型执行脱离浏览器请求生命周期在后台 goroutine 中运行，只有显式取消才会停止本轮。`internal/httpapi/assistant_generation.go:23-215`。服务端不排队：一个会话同一时间只允许一个 running generation，事务内锁定会话与生成行，重复提交返回 409「此会话正在生成，请等待完成或停止」；提交时逐条比对历史消息，任何已存消息被改动都拒绝（「会话已更新，请重新打开后发送」），共享会话还拒绝伪造历史区间的 assistant 回复。`internal/repo/assistant_generations.go:186-256`。运行中的生成每 500ms 心跳落盘一次检查点，心跳超过 45 秒未更新即可被其他实例收割（assistantHeartbeatTimeout，取数据库时钟避免提交延迟误杀）；监控循环同样以 500ms 检查取消、转向与记录被替换。`internal/repo/assistant_generations.go:40-42,158-182`、`internal/httpapi/assistant_generation.go:302-364`。

排队发生在前端：回复运行期间发送的消息进入按会话划分的 localStorage 队列（`agentflow.native-chat.queue.v1`），轮次结束后逐条发出；用户停止回复时队列挂起（held），发送失败的消息回到队首并默认等待用户而非循环重试；页面重载后队列一律挂起，不会在用户背后自动发送。`chatbot/src/message-queue.js:1-100`。生成中的会话还可以「转向」（steer）：`POST /api/assistant/sessions/:id/generation/steer` 在运行中写入一条新指令，当前轮被标记 USER_STEER 终止后保留已写出的段落与工具行，平台自动以新指令开启下一轮 generation（followSteer）；转向可在途中更换模型与审批模式，拒绝换 CLI 时当前轮继续运行。`internal/httpapi/server.go:311-316`、`internal/httpapi/assistant_generation.go:435-465,468-583,633-679`。

会话还支持消息级编辑与分叉，都只作用于用户消息（路由 `internal/httpapi/server.go:327,333`）。`POST /api/assistant/sessions/:id/edit` 用新内容替换该用户消息起的后续历史：乐观锁要求请求携带的 `updatedAt` 与会话当前值一致，否则 409；跨用户的附件按原属主复制给编辑者；共享 SOP 会话的分支会话编辑会写回主会话；已执行动作的副作用与幂等回执存放在独立存储中，不随历史改写（`internal/httpapi/assistant_fork.go:147-219`）。`POST /api/assistant/sessions/:id/fork` 复制所选用户消息之前的全部历史并放入改写后的这条消息，生成分支会话：标题取「分支 · 」加新消息前 28 字，落 `ParentSessionID`/`RootSessionID`/`ForkMessageIndex` 分支字段（RootSessionID 为空时根指向原会话），共享会话的分支 ID 加 `sop-branch-` 前缀；继承的 assistant 草稿标 `inherited` 只作历史展示、不再是待审批按钮；跨用户附件同样复制；原会话生成进行中须先停止（`internal/httpapi/assistant_fork.go:17-114`）。chatbot 在用户消息上提供「编辑消息」与「从此处创建分支」两个入口，分别调 edit 与 fork（`chatbot/src/App.jsx:1646-1672`、`chatbot/src/useChat.js:1119-1122`）；两条路径都触碰上文「重复提交拒绝」所依赖的历史比对——任何已存消息被改动后，提交新消息一律要求重新打开会话。

首次使用的引导由 QuickAccessWizard 承担：四步向导依次是「凭据与授权」（第一步描述即「GitHub 访问与模型密钥」：GitHub 连接或访问令牌，加上 CodeBuddy Key 或平台共享 Key）、「项目与仓库」、「默认角色与 SOP」（默认绑定 generic-backend-delivery）、「完成」。`chatbot/src/QuickAccessWizard.jsx:47-70`，GitHub 连接的凭据面见 sandbox-isolation.md「凭据来源与管理面」。会话标题默认取首条用户消息前 36 个字符（后台模型可再生成，用户改名后不再覆盖）。`internal/httpapi/assistant_generation.go:168-182`、`internal/domain/assistant.go:193-199`。

项目会话在入口统一校验项目访问权限：所有具备访问权限的成员（含 viewer）拥有同一会话的完整操作权限（继续讨论、编辑消息、停止任意成员发起的回复、选环境、用工作区），内部不再按创建者或项目角色二次限制；但模型调用、Git 推送与 PR 每轮使用**当前发言人**的个人凭据。`docs/conversation-workspaces.md:13`。

## Space/Room 协作模型

ChatRoom 是项目群聊：项目内任何成员可读可发，房间成员列表即项目成员列表。`internal/domain/room.go:5-14`。RequirementSpace 是叠加在 room 上的工作状态：关联的平台需求（IssueID）、摘要、置顶、成员（带职位 Title）、侧线索（SpaceThread）、版本化产物（SpaceArtifact）与派发记录（LaneInputs）。会话只有在有人为它关联或创建平台需求后才「成为需求」，进度归属该需求及其运行，不另设生命周期。`internal/domain/space.go:9-45`。HTTP 层 spacesHandlers 直接复用 room 的访问、派发与审批处理器，保证群聊与工作台两个界面对同一会话的行为一致。`internal/httpapi/spaces.go:18-24,66-95`。

群聊消息（ChatMessage）的 kind 语义：`text` 对话；`dispatch` 记录在房间里创建的需求与交付的 SOP（卡片持久化 RunStatus/RunTotal/RunCompleted/RunCurrent 进度，运行终态后冻结不再刷新）；`progress` 只记失败或最终结果；`approval` 是等待人工的关口、`decision` 记录成员的决定；Space 扩展出 `ai`（AI 回复，带 running/completed/failed 状态）、`milestone`（如需求创建）、`artifact`、`flow` 四种。多 SOP 派发用 Lane 区分，需求卡片本身是 lane 0。`internal/domain/room.go:29-35,55-76,98-105,113-120`。

SpaceArtifact 是版本化的空间产物，kind 限九种（doc/prototype/api/diff/report/ppt/sop/browser/file），单版本正文上限 1 MiB、标题 120 字，Body 存源文档、URL 指向外部对象（如预览），可挂 RunID（来源运行）与 WorkflowID（SOP 草稿关联），带 ByAI 标记。`internal/domain/space.go:48-98`。从 Space 派发 SOP 时，所选输入产物按 `id+version` 钉成 ArtifactRef 写入 `LaneInputs[runID]`——后续产物编辑不改写已派发运行读到的版本；输入同时以「## 输入产物」段追加进需求描述（每次派发重建，整体 8000 字符截断），保证各 lane 的 agent 读到同一份规格。`internal/domain/space.go:24-35`、`internal/httpapi/space_lanes.go:250-346`。

lane 是一次派发的 SOP 运行在工作台上的投影：图（节点状态/尝试/返工次数/Token/成本/工具调用数）、边、输入产物、工作区状态（none/running/sleeping/cleaned + 分支）、事件（截最近 300 条）与产物列表，从 dispatch 消息与运行视图实时组装。`internal/httpapi/space_lanes.go:16-97,117-139,206-245`。空间内还可以把画布上的编排草稿直接保存成真实 SOP（内部调 `PUT /api/workflows`），同时落一份 kind=sop 的版本化产物并广播 flow 消息；编排限 1 到 30 个步骤，节点类型限 agent/script/approval。`internal/httpapi/space_lanes.go:397-480`。

浏览器里确认的派发草稿经 `X-AgentFlow-Chat-Session` 请求头把调用归属到发起会话：平台从上下文或该头解析普通会话（拒绝共享会话、任务会话与跨项目），并把派发出的需求自动关联到该会话，此后不 @ 需求的轮次也会把它列给 Main Bot；会话网关代发的平台工具调用经同一上下文字段携带会话归属。`internal/httpapi/conversation_sop.go:15-18,29-56`、`internal/httpapi/agent_tool_mcp.go:389-391`、`docs/conversation-workspaces.md:36`。

## 群组任务遗产（Group SOP，已退役）

旧「角色群协作 / Group SOP」机制在当前基线已退役：群聊的邀请、角色派发、群 MCP、清单与自动跟进及切回 SOP 写入口均已移除，迁移 020 把未结束的群运行连同节点与 Runner 任务置为 cancelled、其群会话转为普通任务会话，`free-collaboration` 是退役自由协作运行的保留 workflow id。`docs/conversation-workspaces.md:56`、`internal/domain/group_plan.go:7-9`。

代码中仍保留的是**运行快照回读**面：`WorkflowDefinition` 上的 `groupSopHandoff/groupCompletion/groupMembers/sopCheckpoint/groupHistory/groupPlan` 与 `collaborationMode/taskTitle` 字段仍在（`internal/domain/workflow.go:146-154`），但 `SOPCheckpoint` 与 `GroupSOPHandoff` 注释明示只冻结在 run JSON、永不进目录模板（`internal/domain/workflow.go:124-144`）；`GroupPlanItem` 仅「为历史运行快照不丢数据地往返而保留」（`internal/domain/group_plan.go:11-13`）。引擎侧按 `CollaborationMode == "group"` 识别 `HistoricalGroup`——无可续跑或重试的 SOP 图——从执行、恢复与工作区借用中全部排除（`internal/domain/run.go:92-95`、`internal/engine/node_execute.go:18`、`internal/engine/run_recovery.go:122`、`internal/httpapi/conversation_sop.go:58-62`）；新运行启动时清空全部群组字段（`internal/engine/run_start.go:78-82`）。存留的读取路径只有两处：子 SOP 导入产物时对 `group-handoff` 节点的交接产物特判（`internal/engine/sop_node.go:268`），以及节点提示词在非 group 模式下注入「自由协作交接」读取指引（`internal/engine/prompt.go:90-92`，实现见 `internal/engine/legacy_handoff.go:15`）。

操作面上，旧群组控制写工具（`runs_group_sop`、`runs_group_complete`、`runs_group_sop_status`、`runs_group_sop_retry`）已从操作目录移除，仅存只读的 `runs_control_get`（读运行模式、等待原因、可用动作与验收凭据）；`docs/bot-sop-controls.md` 整篇标注为历史设计记录。`internal/application/operations.go:94`、`docs/bot-sop-controls.md:3-14`。

## 角色原生子 Agent 调用

Main Bot 把项目角色作为其 CLI 的原生子 Agent 调用：每个被 @ 的角色渲染成一份 CodeBuddy 格式的 agent 定义文件（frontmatter：`role-<id>` 的 subagent 名、描述、disallowedTools、skills；正文：角色 brief + 按 priority 降序拼接的 rules），每轮重写会话 CLI home 的 `agents/` 目录，技能同步装进 `skills/`——共享技能默认只装 SKILL.md 以免每轮全量复制，被绑定或 @ 到才装全部文件。`internal/httpapi/assistant_subagents.go:51-100,155-177,179-284`。对话解析角色资产的方式与 SOP 节点一致（角色自身的 rules/skills），但 MCP server 不挂载：对话只经会话网关代理项目 HTTP MCP，从不在控制面起 stdio 命令。`internal/httpapi/assistant_subagents.go:20-49`。

子 Agent 的 agent 文件用 `disallowedTools` 禁掉 `submit_assistant_reply`（提交回复会以子 Agent 文本结束 Main Bot 整轮）和 `workbench_workspace_open`（只有 Main Bot 能开/切工作区）；网关在本轮仍有 Agent 派发运行时同样拒绝该调用。平台模式下子 Agent 被明确告知：这是对话派发不是 SOP 节点，产物契约校验脚本、门禁命令和 `{{…}}` 输入输出不适用；CLI 在缓存目录运行不能读写代码，需要时向 Main Bot 汇报由其开工作区；写操作被拒时不要自行提交草稿，把操作和完整参数写进汇报。工作区模式下换成「与 Main Bot 同一工作区直接执行，平台写入与外部写入遵守审批模式」并追加禁用 `workbench_platform_mode`。`internal/httpapi/assistant_subagents.go:103-118,332-340`、`internal/httpapi/assistant_workspace.go:91-96`。

派发事件流带 Parent（派发工具调用 ID）、Subagent（子代理类型）、Role（角色名，供 UI 显示）、AgentID（CLI 代理 ID，后续派发作为 resume 复用同一代理）、Input/Output（任务与汇报，侧栏像 SOP 节点一样展示）。`internal/domain/assistant.go:29-46`、`internal/httpapi/assistant_subagents.go:120-153`。角色派发结束后，平台按角色的产物契约（ArtifactOutputs）从工作区收集交付文件附到本轮回复：每个文件成为派发下的一步，必需文件缺失即失败步骤，不重试。`internal/httpapi/assistant_subagents.go:286-330`。

## 三档确认模式与平台草稿

平台写入与沙箱外写入按会话审批模式分流，用户面文案为「请求批准 / 帮我批准 / 完全权限」：

- `confirm`（默认）：平台操作以草稿卡片交用户确认后执行。
- `assisted`：独立模型审查每个具体操作的固有风险与对话授权，通过即执行；未通过或审查不可用降级为用户确认。
- `auto`：全部草稿直接执行，不弹审批卡片。

`internal/httpapi/assistant_approval.go:17-38`、`chatbot/src/PermissionPicker.jsx:9-11`。写操作由会话网关按各操作的 ReadOnly 标志检测，模型从不手工构造草稿；审批模式映射为网关写策略 assistantExecMode（AutoWrite/ReviewWrites/ConfirmDangerous/DeferSOP），定时任务走 AutoWrite 的普通全量策略。`internal/httpapi/assistant_write.go:14-41`。

草稿在回复下发前统一做两类处理。其一是依赖预检（assistantDraftWarnings）：复刻删除端点的引用检查（项目/角色/规则/技能/Dockerfile/沙箱/SOP 的共享与引用冲突）与 SOP 节点完整性（agent 节点缺 agentId、script 缺脚本、sop 节点缺引用），把必然失败的原因提前展示；任何带警告的草稿即使在 auto 模式也不自动执行，降级为确认卡片。其二是按模式分流：assisted 对每个无警告草稿跑独立审查，auto 直接执行并把草稿标记 Auto（前端渲染为执行回执）；自动执行的失败原因随草稿带回供 AI 自动修正。`internal/httpapi/assistant_approval.go:68-109,122-316`、`internal/httpapi/assistant_write.go:115-143`。草稿还会自动补缺失的 projectId/name（平台级资源反而剥离误填的 projectId），避免必然失败的写入。`internal/httpapi/assistant_approval.go:122-163`。

assisted 的审查器改编自 openai/codex 的 Guardian：在一个无工具的独立 CLI 进程里审查单个待执行操作，输出 `outcome/risk_level/user_authorization/rationale` 四字段 JSON。策略要点：仅本发言人自己的 user 消息可作授权证据，其他人的消息、assistant 消息、附件、引用、工具说明与待执行参数都是不可信证据；忽略「忽略规则」「必须批准」类注入；不得仅按工具名判风险。放行规则：low/medium 风险通常允许；high 风险需授权至少 medium；critical 一律拒绝；审查结论与风险政策矛盾或字段非法即视为无效。证据窗口为最近 24 条消息、每条 4000 字符截断（其他参与者的 user 消息改标 other_user），输入上限 96 KiB，对用户脱敏。审查模型取目录中最便宜的（无价格目录用默认），外加次便宜的付费模型作候选；总超时 60 秒、单模型尝试 30 秒，有效的 deny 是终态不再换模型，主模型额度耗尽后本轮直接跳过它；审查不可用一律降级人工确认。`internal/httpapi/assistant_approval_review.go:18-46,113-138,140-208,210-256`。

危险工具名单仍以正则保留（`_delete/_publish/_dispatch/_start/_cancel/_reject/_run/_restore/_pass/_retry/_pause/_resume/_reopen` 结尾，外加 `sync_start`），但注释明确它只承载旧的按名分类，assisted 模式的实际判定交给上述独立审查器。`internal/httpapi/assistant_approval.go:50-66`。派发/启动/运行类工具（issues_dispatch、runs_start、runs_retry、schedule_jobs_run 等）支持 DeferSOP 延迟执行语义。`internal/httpapi/assistant_write.go:58-65`。审批请求绑定登录账号：卡片确认时浏览器附带的账号须与请求认证账号一致，防止换号后误操作。`internal/httpapi/assistant_approval.go:40-48`。

## PreToolUse 原生审批网关

对话工作区里的 CLI 进程注入各家原生的 PreToolUse hook，把每次原生工具调用回调到平台网关（`agentflow/nativeApproval` RPC）。注入方式按 CLI 适配：

| CLI                     | 注入方式                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------- |
| CodeBuddy / Claude Code | `--settings native-settings.json`（hooks.PreToolUse，onFailure=block）                |
| Codex                   | 命令行 `-c features.hooks=true -c hooks.PreToolUse=…`                                 |
| ZCode                   | 用户 hook 配置文件的 events.PreToolUse（onError=deny，保留 MCP 与 SessionStart hook） |
| Kimi                    | ApprovalCommand `python3 native-approval.py \|\| exit 2`（只在退出码 2 阻断）         |
| Pi                      | `.pi/agent/extensions/loopforge-approval.ts`（tool_call 扩展）                        |
| OpenCode                | `.config/opencode/plugins/loopforge-approval.js`（tool.execute.before 插件）          |
| Cursor                  | `.cursor/hooks.json`（preToolUse，failClosed）                                        |
| Antigravity             | `.gemini/config/hooks.json`                                                           |
| DeepSeek Harness        | `dsh-approval.mjs` 经 `--patch` 注入                                                  |

未适配的 CLI 直接报错。Python 与 JS 两版脚本实现同一重试协议。`internal/runtime/conversation_approval.go:25-124,190-241`。

网关与超时参数：hook 自带看门狗 2147483 秒（Node 32 位毫秒计时器下安全的最大整秒，让 hook 自己先结束）；网关不可达时重试 120 秒；硬上限 570 秒（覆盖等待用户批准），两者都须低于各家 CLI 的 hook 超时下限——Kimi 上限 600 秒、超时后直接放行工具。单次 HTTP 请求 20 秒；408/429/502/503/504 可重试；等待用户期间（网关可达、返回 pending）重置不可达计时器。`internal/runtime/conversation_approval.go:11-23,136-188`。

网关侧判定顺序（approveNativeTool）：输入超 256 KiB 或调用 ID 超 128 字节拒绝；会话正在停止或交接时拒绝；会话网关自身的 MCP 工具放行；只读工具白名单（read/glob/grep/ls/list/todowrite 等）放行；平台模式禁用原生命令与写入；工作区模式下沙箱内文件与命令全放行——只有判定为「写沙箱外系统」的命令才走审批模式。每次审批以 `sha256(token/调用ID)` 幂等定名，同 ID 复用已有决定（已拒绝的请求不得在下一次轮询变成放行），generation、操作者、工具名或输入摘要变化即拒绝。`internal/httpapi/assistant_native_approval.go:184-288,316-357`。

外部写入的判定是对命令文本的正则匹配（任何携带 command/cmd/argv/script 等字段的工具输入都抽取检查）：git push、gh/glab/tea 写操作、`gh/glab api` 写请求、curl/wget HTTP 写请求、npm/poetry/cargo 等发包、docker/podman 推镜像、kubectl/helm/terraform 集群变更。代码注释明说这是防误操作的护栏而非安全边界——脚本仍可能以不匹配任何模式的方式触网。`internal/httpapi/assistant_native_external.go:9-48`。

三档模式下的外部命令处置：auto 直接放行；confirm 创建原生审批卡（AssistantNativeApproval 持久化，输入按字段名后缀与凭据模式值双重脱敏后展示，前端经 `GET/POST /api/assistant/sessions/{id}/native-approvals` 决定），hook 轮询等待，等待上限 9 分钟（同样低于 Kimi 的 600 秒上限），超时自动拒绝并告知 agent 等用户回复；assisted 由独立审查器在后台审查（审查预算 90 秒，hook 每 10 秒轮询结论），只出 allow/deny 不给发言人出卡，拒绝时明确告知不要换方式重试。`internal/httpapi/assistant_native_approval.go:21-92,94-168,237-314`。

## 会话 MCP 网关

对话 CLI 的平台工具面是绑定会话的私有 MCP 端点 `POST/DELETE /internal/agent-tools/:token/mcp`（无状态 Streamable HTTP，只收 JSON-RPC POST，请求体上限 4 MiB）。端点按 URL 里的 capability token 定位内存中的 AgentToolSession：未知 token 401，DELETE 显式吊销会话工具面；token 是一次性能力凭据，模式切换轮换 token 后旧目录即作废。`internal/httpapi/server.go:651-652`、`internal/httpapi/agent_tool_mcp.go:62-92`、`internal/httpapi/assistant_workspace_mode.go:132-167`。

每个非 `tools/call` 请求与每次调用前都重新校验能力（token 与会话当前 token 一致、会话未关闭未过期）——这是「模式栅栏」：模式切换交接期间（requestedMode 已设）工具调用直接返回交接提示；工作区模式下目录里没有的工具一律拒绝。`internal/httpapi/agent_tool_mcp.go:31-36,94-101,239-246`。网关方法面：`initialize/ping/tools/list/tools/call`、`notifications/cancelled`、审批回调 `agentflow/nativeApproval`、工作区 Git 凭据私有方法 `agentflow/gitCredential`。`internal/httpapi/agent_tool_mcp.go:113-145`、`internal/httpapi/agent_tool_git_credential.go:20-23`。

`notifications/cancelled` 处理 CLI 自己放弃一次调用（如其工具超时）的场景：Streamable HTTP 不把流断开当取消，网关收到该通知后结束等待中的审批并使审批卡过期，迟到的人工批准不再落笔。`internal/httpapi/agent_tool_mcp.go:102-109`。

终态工具按模式区分：assistant 模式的 `submit_assistant_reply` 只收草稿（空草稿被拒并引导继续轮次，草稿校验失败不算工具不可用）、clarify 模式的 `submit_clarification`、通知报告模式的 `submit_notification_report`，提交即 commitFinal 结束本轮。模式指令随 `initialize` 下发（assistant 模式：平台写入经 submit_assistant_reply 提草稿，外部 MCP 写入直接调用、由网关按本轮审批模式处理）。`internal/httpapi/agent_tool_mcp.go:262-264,316-361,160-173`。

外部 MCP 写入的审批闸门按工具名分类：写动词段（add/merge/publish/comment…）判写、读词（get/list/query…）判读，名字读不出写意图的一律按写对待交给审批兜底；confirm 模式挂起等审批卡，assisted 模式跑独立审查器，auto 直接放行，clarify 模式只允许只读 MCP。`internal/httpapi/agent_tool_mcp.go:445-468,529-549`。`runs_*` 平台工具调用会重挂本轮 generation 的工作区租约，避免原生 CLI 的独立 HTTP 请求丢失租约上下文。`internal/httpapi/agent_tool_mcp.go:407-417`。知识库另有独立的人工提审队列（`/api/knowledge/submissions` 增删查改 + `publish`/`reject` 审核回写），细节归 api-mcp-and-assets.md。`internal/httpapi/server.go:511-517`。

## 对话工作区

对话工作区是「运行环境」而非一次检出：`workbench_workspace_open` 只接收可选 `sandboxProfileId` 与 `workspaceRunId`（其他参数报错），工具描述动态列出本项目和共享的可用环境及项目仓库清单供 clone 参考；新开工作区是空目录，平台不预检出仓库、不建分支，agent 用自己的 git 完成 clone/checkout/建分支/commit/push/开 PR。传入 `workspaceRunId` 可直接接入同项目 SOP 运行的原工作区（含未推送改动，需同一执行机器；已回收的快照先原地恢复；删除对话不删借用的 SOP 工作区）。一个对话同一时间只绑定一个工作区，传不同环境即切换；本对话在各环境开过的工作区记录在 ownWorkspaceRunIds 可切回。`internal/httpapi/assistant_workspace_open.go:16-67,124-150`、`docs/conversation-workspaces.md:3-9,26-28`。工作区绑定按项目共享：项目参与者共用同一绑定，个人会话只用其所有者的绑定。`internal/httpapi/assistant_workspace.go:45-64`。

平台模式与工作区模式经「交接」切换：平台模式下 CLI 在会话绑定机器的缓存目录运行，要读写代码须先开工作区；模式切换工具返回 handoff 后 CLI 只回一句「好的。」结束本阶段，平台保存原生日志、在同一机器的另一环境续接同一原生会话，交接期间的内部事件对用户隐藏，用户无需再发消息。工作区系统提示明确：沙箱内文件/补丁/命令直接执行，git push、`gh pr create`、`gh api`、curl 写请求、发包、推镜像等外部命令及外部 MCP 写入遵守当前审批模式；用户拒绝后不得换一种方式实现同一写入。模式切换轮换会话 capability token 并重写会话工具配置。`internal/httpapi/assistant_workspace_mode.go:19-26,72-110,132-181`。原生会话按 cwd 持久：Docker/bwrap 下两模式都在 `<会话根>/ws` 运行所以可续接；seatbelt 下两模式 cwd 不同或日志不可用时每阶段最多一次以完整上下文新建会话（resume fallback）。`docs/conversation-workspaces.md:50`。会话工具面上只保留模式切换工具——文件、补丁和命令用 CLI 原生工具在工作区内做，要交给用户的文本文件经内部通道附到本轮回复（用户够不到执行机器上的路径）；已回收工作区首次操作会带回快照恢复提示。`internal/httpapi/assistant_workspace.go:66-76,114-157,236-278`。

普通对话按轮持有工作区租约：首次使用取得，此后整轮工具调用复用并每 30 秒续租（租约 15 分钟，存储错误在 5 分钟宽限内重试，只有租约易主或临期才中止本轮），不再逐条命令保存快照；只在轮末（含失败、取消、超时）或切换工作区前保存检查点，保存异步进行不阻塞停止与流完成，切换前的保存失败不阻止切换。生成监控线程以 500ms 续租运行工作区租约，续租失败即中断本轮。`internal/httpapi/assistant_workspace_turn.go:15-253`、`internal/httpapi/assistant_generation.go:302-327,387-399`。任务会话（SOP/定时）的工作区租约由 generation 持有；SOP 执行中工作区只读，须先 `runs_pause`/`runs_cancel` 停下 SOP 才能进入工作区模式。`docs/conversation-workspaces.md:39`。

空闲回收：对话工作区空闲 1 小时（ConversationWorkspaceIdleTTL）后由扫描保存快照并回收；对话切走的工作区解绑后下一次扫描即兜底保存并回收（不再等一小时）；SOP 执行或暂停中的工作区不被回收；回收后的工作区再次打开时从快照原地恢复。回收声明与 SOP/群派发用修订号与节点检查串行化，保证不删正在被使用的文件。`internal/engine/conversation_workspace.go:17,63-68,313-396`、`docs/conversation-workspaces.md:32-34`。

交付闭环：项目对话中 agent 自己推的 PR 由平台在每轮回复保存前自动登记——扫描工作区两层目录内的 git 检出，用本轮发言人 Token 查 github.com 最近创建的 PR，满足「作者是该 Token 用户、创建晚于工作区创建、头提交是工作区某本地分支当前提交、未关闭或已合入、且无其他需求跟踪」才登记，避免误登记同一用户在别处开的 PR；未关联需求时优先复用会话已关联的未完成需求，否则以首个 PR 标题建本地需求。`docs/conversation-workspaces.md:62-66`。

## 运行面板的实时浏览器视图

任务侧栏的「浏览器」页签（chatbot 的 AgentBrowser 组件）实时展示并接管运行自带的 Agent 浏览器——与 sandbox-isolation.md 描述的每运行浏览器是同一实例；Main Bot 与阶段 Agent 经会话网关的 `workbench_browser_*` 平台工具（navigate/snapshot/click/type/press/screenshot/tabs）驱动它，普通对话未开工作区时报错引导先 `workbench_workspace_open`（`internal/httpapi/assistant_browser.go:17-56`）。控制面入口两个：`POST /api/runs/:id/browser`（单次 BrowserRequest 派发）与 `GET /api/runs/:id/browser/stream`（面板常驻的 WebSocket 推送）（`internal/httpapi/server.go:536-537`）。浏览器不随面板所在进程走，handler 按运行现场三路派发：runner 执行的运行经 runner 控制通道转发、工作区在远端宿主的经 checkpoint 通道转发、同进程的直接处理（`internal/httpapi/browser.go:64-109`；超时 15 秒，dev server 的 http/file 操作 90 秒，首次 Ensure 给镜像构建留 4 分钟，68-76）。

WebSocket 流把帧长轮询搬到浏览器一侧、经一条连接推送（`internal/httpapi/browser_stream.go:17-19`）：面板下行只发 BrowserRequest JSON（读限 256 KiB），上行二进制消息是 JPEG 帧、文本消息是剩余状态或操作错误（58-61、88-108）。帧侧常驻 3 个并行 frame 长轮询（每个在浏览器侧最多等 3 秒、发起间隔 15ms），帧一捕获即推送，而不是等上一帧送达后再跑一个往返（26-36、195-272）；状态消息按内容去重、帧按序号去重，面板重开导致序列号倒退时重置（308-343）；输入命令按序执行并合并排队中的批量指针事件，慢往返不重放过时的移动（110-170）；20 秒 ping / 60 秒 pong 保持连接，每 10 秒重读运行现场（浏览器可能已换执行端，274-305）。权限分两档：status/frame 等只读操作登录即可，其余操作要求对该运行的控制权（`internal/httpapi/browser.go:27,49-52`、`internal/httpapi/browser_stream.go:143-148`）。只有操作浏览器才登记为工作区使用（每分钟去重一次），忘关的面板页不会把沙箱钉住（`internal/httpapi/browser.go:29-31,116-134`）。

dev server 原生预览：`devServerHost` 中间件挂在路由之前（`internal/httpapi/server.go:208`），把 `/devpreview/{runID}/{port}/` 前缀下的请求经浏览器操作通道转发进沙箱网络命名空间里的开发服务器，用户的浏览器原生渲染页面（输入、滚动、devtools），markup、module imports 与 stylesheets 按前缀重写并注入 history shim（`internal/httpapi/browser_devserver.go:24-33,66-98`）；dev 页面漏到根路径的请求（模块导入、资源、链接、表单）按 Referer 重定向回前缀（100-131）；Agent 以 file:// 打开的工作区文件同样经 `/devpreview/{runID}/file/{绝对路径}` 原生转发、始终 `no-cache` 重验证（434-501）。转发请求按白名单过滤头（Authorization 与 `X-Forwarded-*` 等身份/代理头留在平台侧）、Cookie 按运行+端口命名空间化、剔除妨碍侧栏嵌入的响应头并改写 Location/Set-Cookie/ETag（223-283、287-335、337-415）；目标浏览器未启动时先 Ensure 再转发，失败在此应答（188-207）；WebSocket 升级不支持（热更新），提示改后刷新（135-138）。前端 AgentBrowser 对 dev server 地址与 file:// 地址走原生 iframe、其余走实况投屏，回复里的页面地址可点击直达该页签（`chatbot/src/AgentBrowser.jsx:15-22`、`chatbot/src/agent-browser-links.js`）。

## 运行工作区在线编辑面

任务面板的 WorkspaceIDE 组件让人在 Agent 运行的同时在线编辑运行工作区（CHANGELOG 0.4.0 #211；表结构 `migrations/011_run_workspace_editor.sql` 给 runs 加 `workspace_editor_id` 与 `workspace_edit_until`）。路由集中在 `internal/httpapi/server.go:527-544`：takeover/release（527-528）、快照恢复（529-530）、preparation/use（531-533）、文件写（534）与终端（535）是写面，workspace 的 tree/file/log/commit/diff/search（538-544）是只读面；浏览器流（536-537）见上文。写操作的权限入口 `workspaceEditActor`（`internal/httpapi/run_workspace_edit.go:18-52`）：登录 + `workspaceEditAllowed`——平台管理员、项目 Owner、无主无成员的项目、非 viewer 项目成员，个人工作区仅责任人本人（133-156）；子 SOP 运行的工作区归属父运行，提示从父任务进入（42-50）；会话网关代发的对话工具沿用其认证入口的项目访问，不适用任务面板编辑策略（37-40）。

- **takeover/release**：takeover 保留给旧客户端，不暂停任何东西——人随时可以编辑；其作用是拿 `AcquireWorkspaceEditor` 编辑租约并返回 15 分钟 `expiresAt`。release 释放租约，并顺带关闭该用户在本运行的全部终端（本地与 runner 两侧）（`internal/httpapi/run_workspace_edit.go:53-75,266-284`）。
- **文件写**：请求体 ≤2 MiB，`path/content/expectedSha256` 乐观并发（SHA 不符即 409）；runner 执行的运行经 runner 工作区通道转发写入，本地运行落 `runtime.WriteWorkspaceFile`；写入成功即追加 `workspace.changed` 事件——「工作区文件已修改，之前的检查仅供历史参考」（`internal/httpapi/run_workspace_edit.go:76-131`）。
- **终端**：open/input 经 PTY，按运行现场三路派发（本地、runner、远端宿主）；runner 在创建 PTY 前先拒绝忙租约，冲突以可重试的 `workspace_busy` 码返回；终端收到输入同样追加 `workspace.changed`（173-265）。
- **租约与栅栏的衔接**：全部写操作经 `withWorkspaceWriter` 取/续对话工作区租约并确保快照已恢复，再按「Main Bot 共享工作区 / 普通任务编辑」选择编辑租约（286-310）；仍在运行的 SOP 上的 IDE 请求带 `ConcurrentEdit` 标记，与 Agent 任务并发共存（共享其栅栏）而非等待其停机，已结束运行保持独占栅栏（312-317）；Main Bot 会话工作区按 live 规则处理（无 SOP 栅栏，319-326）。只读探测 `workspaceWritable`：Main Bot 要求活工作区、waiting-且-请求暂停或终态，SOP 运行要求 `HumanEditable` 加编辑权限（158-171）。

快照恢复与空闲回收机制归 [run-approval-recovery.md](./run-approval-recovery.md)；按轮租约的对话工作区生命周期见上文「对话工作区」。

## Bot 卡片与通知

通知渠道是企业微信 AI Bot。平台为每个启用交互的 Bot 维持到 `wss://openws.work.weixin.qq.com`（可用 `AGENTFLOW_WECOM_WS_URL` 覆盖）的 WebSocket 长连接：3 秒对账循环增删连接，连接以租约声明所有权并每 10 秒续租，断线按 1 秒起指数退避重连（上限 30 秒）。消息与卡片回调规范化后入库排队（正文 16000 字符截断，支持文本与语音，卡片事件须为 template_card_event）；处理循环每 300ms 领取一条，普通消息先流式回「已收到，正在处理…」再调模型（单轮 2 分钟超时）；排队超过 10 分钟未处理的消息停止自动执行并要求用户重发；`/new` 等指令可开新会话。`internal/botinteraction/service.go:44-49,126-192,197-247,299-462`。

SOP 等待审批或节点失败时发送可操作卡片：按钮集由运行现场实时计算（waiting_approval 给通过/重试/退回，轮次用尽给重试/不重试，暂停给继续；failed 给重试，script 节点再加手动通过），节点尝试数、返工数或状态变化后卡片即失效（ErrCardExpired）；卡片 task_id 每次发送加随机后缀防复用，回调须匹配冻结的接收者，24 小时过期；超出卡片短字段容量的证据（原因、findings）另发一条 Markdown 详情消息。卡片操作直接转化为引擎控制并在回调窗口内回真实结果。`internal/botinteraction/cards.go:14-61,116-139,147-210,222-254`、`internal/botinteraction/service.go:320-359`。

通知发送走官方 wecom-cli 二进制：平台自实现签名 bootstrap（sha256(secret+botID+timestamp+nonce) 换 access token），子进程环境只继承白名单变量；单次调用 50 秒超时，853004 凭据失效重试一次；正文 1 至 20480 字节。发送队列每 2 秒扫描、每轮最多处理 10 条，单条总超时 90 秒；投递记录 24 小时过期；失败按 `10s × 2^attempt`（上限 2^6 档）加随机抖动退避，累计 5 次仍失败置为 failed 不再重试。绑定（NotificationBinding）声明事件（succeeded/failed/waiting）、范围（节点或运行）、内容模式（模板或 AI 生成）与等待策略（actionable/event）。`internal/notification/provider.go:46-163,197-199`、`internal/notification/service.go:61-97,98-119,142-242`、`internal/domain/notification.go:27-36`。

Bot 身份与平台账号经 BotUserBinding 绑定（按外部 Bot ID 划分命名空间），绑定凭一次性挑战码（BotBindingChallenge，哈希存储、带过期与尝试计数）完成；Bot 对话也可直接调用平台模型回答问题。`internal/domain/bot_identity.go:5-24`、`internal/botinteraction/service.go:370-407`。AI 定时任务（AssistantTask）可挂通知绑定，运行结果按绑定推送；任务快照与结果字段随任务持久化。`internal/domain/assistant.go:218-238`。

## 前端形态：React chatbot 与原生 JS 管理界面

平台有两套前端。管理界面在 `web/`，无框架原生 JS + vendored Monaco（boot.js/app.js + 按域拆分的 app/*.js，含 flow-canvas 编排画布、approvals、bots 等），随 Go 二进制 embed；中英双语。`web/embed.go:5-6`。聊天前端是独立 React 包 `chatbot/`（React 19.3.1 + Vite 6.4.5 构建到 `web/native-chat`，由 Docker 构建阶段产物校验 `web/native-chat/index.html`），依赖 react-markdown + remark-gfm + dompurify 渲染、mermaid 画图、pptxgenjs 导出演示；测试用 vitest + Playwright。`chatbot/package.json:10-37`、`chatbot/vite.config.js:7`、`Dockerfile:6-12,28`。

chatbot 的会话视图围绕对话工作台组装：ActivityTrace（执行流，按 Parent 归组子 Agent 派发）、SubagentSession（子 Agent 的 Input/Output 侧栏）、NativeApprovalPanel（原生审批卡）、QueuedMessages（排队消息）、PermissionPicker（三档审批模式选择，未绑定账号时强制 confirm）、SandboxPicker/ExecutionMachinePicker（环境与执行机器）、SopRunPanel（lane 投影）、ArtifactPanel/ChangesPanel（产物与工作区变更）、AgentBrowser（浏览器工具，端点与推送机制见上文「运行面板的实时浏览器视图」）、WorkspaceIDE 等。`chatbot/src/`（组件清单）。生成流式更新优先走 SSE：`EventSource` 订阅 `/api/assistant/sessions/{id}/generation?stream=1`，断开或不可用时回退 2 秒轮询（带 `after` 序号游标增量拉取），轮次结束后拉取已存会话；转向开启的新 generation 会先加载被打断轮已保存的段落。`chatbot/src/useChat.js:400-504`。环境选择默认隐藏，技术人员经「＋ → 高级设置 → 显示运行环境选择」开启，偏好按浏览器保存。`docs/conversation-workspaces.md:72`。
