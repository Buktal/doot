# LoopForge SOP 编排模型

源码基线为 `6f606cf2a7354f05d1dbf2085f4eb832b7e89ccb`（2026-11-19）。本文覆盖 SOP 引擎的编排内核：节点 + 边的 DAG 定义与校验（拒环、显式 `rejectTo` 返工边）、就绪调度与并行分支推进、失败/重试/打回策略、产物契约的校验与交接、角色 AgentDefinition 的全部可配维度、单节点内自纠错 Loop、子 SOP 嵌套与交接、门禁（command/manual/mr）的定义与执行、`submit_gate_result` 结构化终态的注入与强制、运行评测（runeval）的建议回写、前端预览构建节点的 CAS/tar.zst 归档。人工关口的操作面（Approve/Reject/Retry/Pass/Pause/Resume/Cancel 等 run_ops）与运行租约、恢复链路见 [run-approval-recovery.md](./run-approval-recovery.md)；编排执行所在的沙箱与凭据机制见 [sandbox-isolation.md](./sandbox-isolation.md)。

## SOP 定义与节点类型

SOP 定义（WorkflowDefinition）是节点与边的集合，附版本（Version/Revision/PublishedRevision）、状态（draft/published/archived）、项目归属与共享标记、沙箱档案（`sandboxProfileId`）、统计标签（`metricCategory` 需求归类、`sopLane` 角色链标签，二者正交）、通用模板标记与前置能力清单（`requirements`，Studio 在项目采用模板时渲染为预检清单）。`sandboxSnapshot` 与 `preview` 仅冻结进运行快照，目录定义不携带（`internal/domain/workflow.go:146-187`）。群组会话字段（`collaborationMode`/`groupMembers`/`sopCheckpoint`/`groupSopHandoff` 等）挂在定义上，但普通 SOP 启动时一律清空，只服务群组任务快照（`internal/engine/run_start.go:78-83`）。

节点 `type` 的合法取值是 `agent`、`approval`、`sop`、`script`、`command`（`command` 是 legacy 载荷，执行时等价 shell 脚本节点；`internal/engine/workflow_graph.go:189-216`、`internal/engine/node_execute.go:630-640`）。预览构建不是独立节点类型，而是 `type=agent` 的合成节点（ID 固定 `af-preview-build`，见下文「预览构建与归档」）。

节点关键字段（`internal/domain/workflow.go:39-80`）：

| 字段                                                                                    | 语义                                                                                                                                                     |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `taskPrompt`                                                                            | 仅 `approval` 节点读取，描述审批人要确认什么；角色节点的任务简报来自角色 prompt（`internal/domain/workflow.go:40-44`）                                   |
| `agentId` / `executorId`                                                                | 角色与执行器选择；解析优先级见「角色 AgentDefinition」                                                                                                   |
| `sopWorkflowId`                                                                         | `type=sop` 时指向子流程，必填且不得自引用（`internal/engine/workflow_graph.go:192-198`）                                                                 |
| `scriptLanguage` / `script`                                                             | 脚本节点语言（shell/python）与内容；python 经 `python3 -c` 执行（`internal/engine/node_execute.go:636-640`）                                             |
| `runOnWorkspaceRebuild`                                                                 | 环境重建时重放该脚本（环境安装类步骤）                                                                                                                   |
| `credentialEnv`                                                                         | 声明「环境变量名 → 平台托管凭据种类」映射；责任人未保存的声明凭据使节点直接失败，密钥本身不落定义、节点配置或日志（`internal/domain/workflow.go:62-68`） |
| `executionScope`                                                                        | `run`（运行工作区根，默认）或 `repositories`（逐仓库检出执行）                                                                                           |
| `artifactOutputs`                                                                       | 产物契约列表（见「产物契约」）                                                                                                                           |
| `rejectTo` / `onFailure` / `retryStrategy` / `carryOver` / `maxAttempts` / `maxReworks` | 失败与返工策略（见「失败与重试策略」「打回」）                                                                                                           |
| `metricStage`                                                                           | 节点耗时归属的 Loop 阶段标签（clarification/development/testing/none），用于统计（`internal/domain/workflow.go:51-53,83-92`）                            |

边只携带 `source/target/when`，`when` 当前仅使用 `success`（`internal/domain/workflow.go:103-108`）。运行启动时把整张图（含解析后的沙箱快照与预览契约）冻结进 `Run.WorkflowSnapshot`，之后引擎优先按快照执行，后续编辑目录定义不影响在途运行（`internal/engine/run_start.go:154-165`、`internal/engine/workflow_graph.go:41-51`）。

## DAG 校验：拒环与显式返工边

完整校验发生在运行启动时：先附着预览构建节点，再 `validate`（`internal/engine/run_start.go:93-99`）。目录保存路径只做工作区重建标记、metricStage 合法性、角色项目归属、沙箱档案与预览契约校验，不跑环检测（`internal/httpapi/catalog.go:1067-1137`）。校验内容（`internal/engine/workflow_graph.go:155-184`）：

- 节点 ID 必填且唯一；
- `rejectTo` 目标必须存在；`onFailure=reject` 必须配 `rejectTo`（175-182）；
- 逐节点校验：类型与类型字段（sop 必填 `sopWorkflowId` 且不得指向自身流程；script 语言限 shell/python 且内容必填）、`onFailure` 枚举 `fail/reject/human/loop`、`executionScope` 枚举 `run/repositories`、`retryStrategy` 枚举 `targeted_fix/full_redo`、产物契约名称唯一且路径为安全的相对路径（189-238）；
- DAG 校验 `validateDAG`：边不得引用不存在的节点；Kahn 拓扑排序，未覆盖全部节点即有环，报错明确要求「workflow must be a DAG; use rejectTo for controlled rework」（242-274）。

即图上不允许任何环，返工必须声明为节点上的 `rejectTo` 显式打回边，由引擎在运行态执行回退（见「打回」），而不是靠图结构回边。

## 调度推进：就绪判定、并行分支与运行收场

就绪判定 `readyNodes`：节点状态为 `pending` 且全部入边源节点 `succeeded`（`internal/engine/workflow_graph.go:11-32`）。主循环 `execute`（`internal/engine/node_execute.go:16-187`）：

- 运行实例持租约（心跳 TTL/3 续期，续期失败或收到控制请求即退出循环）后进入调度；workspace 运行、群组历史运行、`queued` 与未准入的运行不调度（18-57）。
- 就绪节点逐个派发 goroutine 立即执行，兄弟分支并行，没有按波次等待最慢成员的同步点；in-flight 集合与 wake 通道驱动推进，无就绪且有在飞节点时以 500ms 轮询等待（58-66, 109-127, 166-185）。
- 收场判定按优先级：全部节点 `succeeded` → 先走集成例程（集成可触发返工则继续循环）→ 运行 `succeeded`；存在 `waiting_approval` → 运行转 `waiting` 并退出调度（基线对齐类运行自动放行审批）；存在 `failed` → 运行 `failed`；存在 `cancelled` → 运行 `failed` 并提示从该节点重跑（128-162）。
- 同一节点的并发执行（恢复、返工、租约接管与旧实例竞争）用节点级锁串行；兄弟分支互不阻塞（321-324）。节点结果提交受 Generation/Attempt 写栅栏保护，迟到结果既不覆盖重置也不重复调度（`internal/engine/node_outcome.go:30-48`；租约与恢复细节见 [run-approval-recovery.md](./run-approval-recovery.md)）。
- 节点状态机取值：`pending` / `running` / `waiting_approval` / `succeeded` / `failed` / `cancelled`（另有对话输入用的 `pending_input` 视同在飞）；运行终态集合为 `succeeded/failed/cancelled`（`internal/domain/run_eval.go:269-276`）。运行取消或失败收尾时，仍在 `running` 的节点被收敛为 `cancelled`，避免残留阻塞重试选点（`internal/engine/node_outcome.go:390-408`）。

节点执行前的环境准备（沙箱获取、仓库检出、输入物化）在首个节点持环境锁完成，就绪后释放锁让并行分支进入；平台侧仓库检出失败时可交给首个仓库 Agent 兜底恢复并复检（`internal/engine/node_execute.go:451-607`）。沙箱机制本身见 [sandbox-isolation.md](./sandbox-isolation.md)。

## 失败与重试策略

节点失败进入 `nodeFailedAt`，按优先级收场（`internal/engine/node_outcome.go:50-87`）：

1. **自动重试**：`shouldRetryFailedAttempt` 为真且不是 rework 终态时，节点回 `pending`，失败原因写入 `Feedback` 供下次尝试提示词引用；重试获得干净工作区（61-67）。重试条件是 `attempt < max(1, node.MaxAttempts)`，且排除：工作区控制配置错误、子 SOP 产物保存失败（不重跑已成功的子运行）、对话轮次用尽、verification 门禁失败、cwd 挂载失败（89-98）。
2. **返工预算耗尽的人工决策**：Agent 终态判定 `rework` 但 `rejectTo` 指向节点的 `ReworkCount >= max(1, node.MaxReworks)` 时，节点转 `waiting_approval`（「返工预算耗尽，等待人工决策」），批准即接受当前上游结果继续下游，而非硬失败掩盖可路由判定（68-77）。
3. **失败**：其余情况置 `failed`；若节点允许打回（`rejectTo` 存在且 `onFailure` 为空或 `reject`）且上游返工预算未耗尽，引擎自动调用 Reject 打回到 `rejectTo`（78-86）。

失败策略取值与实际消费：

- 节点 `onFailure` 校验枚举为 `fail/reject/human/loop`，但引擎当前只分支 `fail`（默认）与 `reject`（`nodeRejects`：`rejectTo != ""` 且 `onFailure` 空或 `reject`）；`human`/`loop` 通过校验但执行路径不据此分支，人工/循环语义实际由门禁级 `onFailure`、Agent 终态决策与角色 Loop 策略承担（`internal/engine/node_outcome.go:144-146`、`internal/engine/workflow_graph.go:217-219`）。
- 门禁级 `onFailure` 回退链：`gate.onFailure → 节点默认值（fail 或 reject）`，合法值 `loop/reject/fail/human`（`internal/engine/node_outcome.go:109-117`、`internal/engine/node_execute.go:699-706`）。
- `retryStrategy`（`targeted_fix` 仅修复失败项 / `full_redo` 完整重做）与 `carryOver` 是提示词层的重做范围指令，编进节点任务书「失败反馈与重试」段，引擎不据此分支；未配置时默认「仅修复失败项」（`internal/engine/prompt.go:212-222`）。
- Agent 终态 `rework` 不消耗本地重试：直接路由上游打回（`internal/engine/node_outcome.go:105-107`）。
- 对话轮次用尽（max turns）转 `waiting_approval` 等人确认是否重试，不算自动重试（`internal/engine/node_execute.go:1025-1035`、`internal/engine/node_outcome.go:94-96`）。
- 人工手动 Retry 在自动次数耗尽时恰好追加一次 attempt（`internal/engine/run_ops.go:361-365`；操作面见 [run-approval-recovery.md](./run-approval-recovery.md)）。

## 打回：rejectTo 的图回退语义

打回（引擎自动或人工 Reject）按 `rejectTo` 目标执行图回退（`internal/engine/run_ops.go:271-357`）：

- 目标默认取节点自身 `rejectTo`；打回前检查目标节点 `ReworkCount` 是否已达发起节点的 `MaxReworks` 上限（299-303）。
- 回退范围 = 目标节点 + 其全部后代（`descendants`，`internal/engine/workflow_graph.go:79-94`）：一律重置为 `pending`，清空 `Output/Error/ChildRunID/FinishedAt`；仅目标节点 `ReworkCount++` 并记录打回原因与人工附言为 `Feedback`，其余重置节点清空反馈（304-331）。
- 回退范围内仍在执行的兄弟分支被中断，本次尝试作废，重跑计为新 attempt；范围内的在飞子 SOP 运行被取消（313-320, 332-335）。
- 运行回 `running` 继续调度；由于打回发生在收尾写定之前，过期的「图失败」收尾会被忽略（`internal/engine/node_outcome.go:304-318, 338-341`）。

## 产物契约

`ArtifactContract`：名称、工作区相对路径、mediaType（默认 text/markdown）、required（`internal/domain/workflow.go:94-101`）。契约可在角色与节点两处声明，节点同名/同路径契约细化角色契约（`internal/engine/node_outcome.go:168-184`、`internal/engine/node_execute.go:697`）。

- **前置注入**：契约编进节点任务书的交付物清单与提示词「Required artifact contract」段（相对路径、run 作用域在运行根），并给出多仓库工作区布局（代码改动写仓库子目录、SOP 交付物写运行根）（`internal/engine/prompt.go:197-223, 245-269`、`internal/engine/node_execute.go:742`）。
- **后置校验**：`validateArtifactOutputs` 在门禁之前执行——门禁可以检查已声明的文件，但不能用来补造缺失交付物；required 缺失、路径不安全、非普通文件、超过 1 MiB（`maxArtifactBytes`）即失败；`repositories` 作用域逐仓库各校验一份（`internal/engine/artifacts.go:19, 233-269`、`internal/engine/node_outputs.go:30-37`）。
- **收集**：有契约按契约收；无契约节点把执行输出收为 `result.md`；每个可写仓库额外自动收集 `repository-patch`（工作区 git 改动摘要类产物）（`internal/engine/artifacts.go:279-363`）。失败路径按尽力模式冻结已产出产物供审计与重试（205-231）。
- **错位收回**：run 作用域节点把写到宿主检出目录或嵌套路径的契约文件收回工作区（同名搜索限深 4 层、≤1 MiB、跳过 .git/node_modules/.agentflow），宿主泄漏且未被 git 跟踪的副本删除（111-203）。
- **下游交接**：`materializeInputs` 选取「直接前驱 + 祖先（排除 repository-patch）」的产物，按 (node, repository, name, path) 去重取最新 Attempt/CreatedAt，物化为 `.agentflow/inputs/<上游节点>/[<仓库>]/<名称>` 只读文件（0o444）并生成清单（含路径/sha256/字节数，正文不进提示词）；`repository-patch` 特殊处理——本运行自持工作区时不重复应用，提示用 git status/diff 读取，legacy unified diff 才会应用（25-107, 365-402）。
- 执行机器模式（Runner 上报输出）下，产物校验、登记与 gate result 读取都以机器上报的文件集为准，控制面不再读工作区（`internal/engine/node_execute.go:511-547`、`internal/engine/node_outputs.go:42-60`）。

## 角色 AgentDefinition

角色是跨 SOP 与对话复用的单元（`internal/domain/agent.go:64-97`），全部可配维度：

| 维度                               | 说明                                                                                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`                           | 单一自由文本简报（身份、任务、顺序、限制）；引擎在其上包裹角色名、交付物、门禁与重试段（70-75）                                                                                                   |
| `rules` / `skills` / `mcpServers`  | 规则清单、Skill 资产、外部 MCP server 绑定                                                                                                                                                        |
| `platformMcp`                      | 独立开关：把保留的 `agentflow-platform` MCP（平台公共操作）作为工具注入该角色每次调用（79-83, 62）                                                                                                |
| `knowledgeBase`                    | 绑定只读知识库 MCP，上游凭据留在平台，角色只拿短时效项目级 token（84-87）                                                                                                                         |
| `hooks`                            | 角色级生命周期脚本（SessionStart/UserPromptSubmit/PreToolUse/PostToolUse/Stop；shell/python、超时、run/repositories 作用域），公共子集编译进 Claude Code/Codex/CodeBuddy 原生 hook 配置（99-113） |
| `executorId` / `model` / `effort`  | 执行器与模型/思考强度覆盖；effort 取值按 CLI 各自的等级表校验（12-23, 39-52）                                                                                                                     |
| `loop`                             | 自纠错策略（见下节）（115-124）                                                                                                                                                                   |
| `interventions`                    | 人工介入点；`after_execution`/`before_publish` 由引擎强制为 required manual 门禁，`before_execution`/`on_failure` 显式预留给远端 worker（126-135、`internal/engine/node_execute.go:702-706`）     |
| `artifactOutputs` / `verification` | 角色级产物契约与门禁清单                                                                                                                                                                          |

执行器解析：`agent.executorId` > `node.executorId` > 默认 `codebuddy`；角色的 model/effort 覆盖执行器目录默认；遗留执行器 ID 按其 provider kind 映射到内置 CLI，不复用旧二进制与参数（`internal/engine/node_execute.go:189-224`）。同一角色在同一工作区检出中共享控制目录，CLI 调用按角色互斥排队（`lockAgentInvocation`）（711-716）。

提示词组装顺序：模板渲染 → `{{artifacts}}` 占位替换/追加上游产物清单 → 追加契约段 → 失败反馈模板（Loop 轮次）→ 中断续跑指令（保留 CLI session）→ `submit_gate_result` 强制说明 → 仓库准备兜底前缀（`internal/engine/node_execute.go:736-761`）。CLI 会话丢失（部署/换机后 resume 报 "No conversation found" 等）时丢弃恢复目标、整节点重来（1168-1206）。

## 自纠错 Loop

Loop 属于角色而非节点：在**单次节点执行、同一沙箱工作区内**迭代，`AgentLoopPolicy{Enabled, MaxIterations, ExitCondition, OnExhausted, FeedbackPrompt}`（`internal/domain/agent.go:115-124`）。保存时启用状态的 Loop 限 `MaxIterations` 1–12，空 `ExitCondition` 规范化为 `all_gates_pass`（`internal/repo/catalog.go:47-55`）；`ExitCondition` 是声明性字段，引擎不按其分支——迭代退出条件事实上是「产物契约与门禁全过」（`internal/engine/node_execute.go:909-1005`）。

迭代循环（`internal/engine/node_execute.go:615-620, 707-710, 820-1015`）：

1. 每轮先清运行态 `GateResult` 与工作区 gate result 文件，防止旧终态串轮（822-835）。
2. `runOnce(feedback)` 调用 CLI；执行器未返回 result 但工作区有产物时容忍继续（836-843）。
3. 读取并校验 `submit_gate_result`，应用终态到失败管线（见「submit_gate_result」节）。
4. 仓库兜底校验 → 错位产物收回 → 产物契约校验 → command/mr 门禁顺序执行（909-1005）。
5. 本轮失败且门禁策略为 `loop` 且未到 `maxIterations`（`max(1, Loop.MaxIterations)`）时，把错误文本作为 `loopFeedback` 注入下一轮提示词；否则跳出自修正（1006-1014）。默认反馈模板要求「在同一工作区内修正，只重做失败部分」（743-748）。
6. 耗尽收场：`OnExhausted=human` 且 `maxIterations > 1` → 节点转 `waiting_approval`（「自修正次数已耗尽，转人工判断」）；否则走失败路径（1053-1065）。

迭代超过一轮或失败时写 `loop-retro` 产物（`.agentflow/loop-retro-<node>.md`）留档复盘（`internal/engine/observability.go:188-210`）。

## 子 SOP

`type=sop` 节点启动一条子运行并等待其终态（`internal/engine/sop_node.go:18-155`）：

- **嵌套与环**：嵌套上限 6 层（`maxSOPNesting`）。`guardSOPCycle` 沿 `ExecutionContext.ParentRunID` 逐级上溯父运行链，拒绝引用链上任一同名流程、链上环、超深（14, 157-187）；定义期校验已先拒绝直接自引用（`internal/engine/workflow_graph.go:192-198`）。
- **工作区共享**：子运行继承父的仓库检出上下文与工作区（`WorkspaceRunID` 指向同一运行），子流程的代码改动直接落在父工作区，不经远端传递；子运行自己的执行机上绑定继承自父（62-86）。
- **中断重接**：父节点记录 `ChildRunID`；父被部署/暂停/接管中断而子仍在跑时，恢复后重接既有子运行并沿用其结果，而非重启子流程；节点被 RefreshRunSOP 改指其他流程后，旧子运行若仍存活被取消（47-61）。
- **等待与取消**：200ms 轮询子运行状态；父运行显式取消时级联取消子运行（228-254）。
- **输入交接**：子运行 input = 父 input + 祖先（相对 SOP 节点）产物名交接清单（排除 repository-patch，重名去重）+ 本节点将发布的契约产物名声明，并要求「从这些交付物继续，不要重做前置 SOP」（189-216）。
- **产物回交**：`importChildArtifacts` 按节点契约名过滤子运行产物，重名（子节点返工后重复发布）取 `CreatedAt` 最新；任一契约名缺失即节点失败（「子 SOP 没有交出产物」）；导入产物生成基于 (父运行, 节点, attempt, 子运行, 名称) 的稳定 sha256 ID（256-307）。群组交接上下文（GroupSOPHandoff 摘要/transcript）不算交付物（268-270）。
- 子运行非 `succeeded` 终态 → SOP 节点失败（116-119）；子产物保存失败不重跑子运行（`internal/engine/node_outcome.go:89-93`）。

## 门禁的定义与校验

`VerificationGate{id, name, mode, stage, commands, required, onFailure, executionScope}`（`internal/domain/workflow.go:10-20`）。三种模式：

- **command**：在声明作用域跑 shell 命令列表。`mode` 留空但有命令视作 command；command 门禁必须声明 `executionScope ∈ {run, repositories}`（`internal/domain/verification.go:17-23, 79-109`）。保存时旧的无作用域门禁自动拆分：git 类命令（含 `git `/`.git/`/`$(git`）进 repositories 伴生门禁（ID 追加 `-git`、名称加「· Git 检查」），其余进 run 门禁；仓库作用域命令中的运行根相对路径改写为 `$AGENTFLOW_WORKSPACE/...`（25-55, 120-197）。
- **manual**：无命令；`required` 的 manual 门禁在节点产物与命令门禁全过后把节点置 `waiting_approval`（操作集见 [run-approval-recovery.md](./run-approval-recovery.md)）（`internal/engine/node_execute.go:1067-1076, 1094-1098`）。
- **mr**：无命令；由引擎查询托管平台核验（见下）。

门禁来源：`agent.verification` + 必选 `interventions`（after_execution/before_publish 转为 required manual 门禁）；每条门禁的有效 onFailure 按回退链解析（`internal/engine/node_execute.go:699-706`）。

## 门禁的执行

**command 门禁**（`internal/engine/node_execute.go:929-1005`）：

- 多条命令合并为单个 shell 脚本执行（保留多行控制流），多命令时前置 `set -e` 保持 fail-fast（1229-1245）。
- 命令相对产物契约自动绑定：裸 `grep/rg` 补契约文件名；`git diff --quiet` 自动追加契约路径与固定排除项的 `:(exclude)` pathspec（防止遗留被跟踪副本导致清洁度门禁误报）；`ALL_GREEN=true`/`NEED_HUMAN=true` 结论 grep 锚定为整行匹配（防止报告引用结论词被当作结论）（`internal/engine/gate_bind.go:11-119`）。
- 作用域执行 `executeForTargets`：run 作用域在工作区根执行一次（注入 `AGENTFLOW_WORKSPACE/EXECUTION_SCOPE/WORK_BRANCHES` 清单）；repositories 作用域逐仓库顺序执行、任一失败即停，注入 `AGENTFLOW_REPOSITORY_ID/NAME/DIR/WORK_BRANCH/BASE_BRANCH` 并 cd 到该检出（`internal/engine/execution_scope.go:44-59, 89-162`）。
- 失败输出截取末 2 KB 作细节；失败按该门禁 onFailure 收场（`internal/engine/node_execute.go:989-1003`）。
- Agent 绑定执行机器时，门禁命令派发到该机器在同一任务工作区执行，与 CLI 输出同址（463-469, 787-791）。

**mr 门禁**（`internal/engine/gate_mr.go`）：语义为「每个可写仓库的工作分支在远端携带新提交（Ahead > 0）时，托管平台必须存在从该工作分支到目标分支、且携带推送 tip 的 MR：开放 MR 的 head 等于 tip（或平台未报 head），或已合入 MR 的 head 等于 tip；本轮推送前早合入的 MR 不算」（31-39, 73-77）。实现：先用 `mrPendingCommand`（git ls-remote + rev-list 计数）读远端 tip 与 ahead 数（14-18, 131-143）；ahead 为 0 跳过；随后按运行执行上下文（项目 + 推送凭据）查询平台 MR 并做覆盖判定（40-85, 88-118）。托管平台不支持自动核验、未配置工蜂项目或查询失败时标记 `errMRUnverifiable`，门禁失败策略被强制改为 `human` 转人工确认——这类问题不是 Agent 再迭代能修的（22, 61-72, 80-84；`internal/engine/node_execute.go:948-955`）。

**门禁与终态的顺序**：产物契约校验 → mr/command 门禁，全部通过后才轮到 required manual 门禁等待人工（`internal/engine/node_execute.go:923-1005, 1067-1101`）。Agent 终态为 `rework/fail/human` 时短路产物校验与 command 门禁（客观证据未运行），并留显式遥测注明跳过数量，便于审计区分「证据没跑」与「证据跑了但失败」（887-906）。

## submit_gate_result 结构化终态

Agent 节点（`requiresSubmit`）以 MCP 工具调用提交唯一终态，而非解析文本（`internal/engine/node_execute.go:684-686, 756-758`）：

- **工具实现**：随命令分发的 `agentflow-gate-mcp` 二进制，stdio JSON-RPC MCP 单工具服务器；结果文件路径经 `AGENTFLOW_GATE_RESULT_PATH` 注入，写到工作区 `.agentflow/gate-results/<节点>/attempt-<n>.json`；`O_EXCL` 独占创建，二次调用返回 "gate result already submitted"（`internal/gatemcp/server.go:61-86, 112-136, 223-250`、`internal/engine/gate_submit.go:25-27`、`internal/engine/node_execute.go:770-772`）。
- **结构**：`decision ∈ {pass, rework, fail, human}` + `reason`（必填）+ `actionRequired`（human 时必填）+ `summary` + `findings[]`（title 必填）。双侧同一套上限：reason/actionRequired/summary ≤ 4000 字符，findings ≤ 50 条，title ≤ 500、severity ≤ 64、evidence ≤ 4000（工具侧 schema 与校验 `internal/gatemcp/server.go:37-58, 142-221`；引擎复读校验 `internal/engine/gate_submit.go:44-80`）。
- **强制注入**：提示词尾部追加「必须提交节点终态」说明段，`rework` 选项按 `rejectTo` 有无给出不同措辞（无返工目标时明确「不可选择，需要终止请选 fail」）；只有工具调用成功节点才算完成（`internal/engine/gate_submit.go:107-128`）。
- **未提交处理**：CLI 正常结束但未读到 gate result 时，若节点有可恢复 session ID，带专用标记重试一次（要求从原会话立即补交、不重做任务）；仍无或无会话可恢复 → `failedAction=human`，节点转 `waiting_approval`（`internal/engine/node_execute.go:844-879`）。
- **终态应用**（`internal/engine/gate_submit.go:86-105`）：`pass` 放行进入产物与门禁校验；`rework` 无 `rejectTo` 时降级为 fail（避免误导性的「上游返工」错误），有目标时按 reject 路由打回；`fail` 终止；`human` 转 `waiting_approval`（消息带上 `actionRequired`）。结果整份存入 `NodeRun.GateResult` 供追溯（`internal/domain/run.go:164-183`、`internal/engine/node_execute.go:880-886`）。

## 运行评测（runeval）回写

运行到达终态后可发起一次 LLM 评测并一键回写编排参数（`internal/httpapi/run_eval.go`）：

- **准入**：仅终态运行；发起人须配置个人 CodeBuddy API Key；仅支持 CodeBuddy 模型（其他引擎 ID 直接 400）；同一运行同时只允许一个在途评测；进程内并发上限 2、单次 10 分钟超时（19-22, 80-143, 434-479）。
- **事实构建**：run 级用量/工具调用/产物/事件计数、逐节点 facts（attempt/rework/用量/耗时/错误）、工具重复排行（计数 ≥3 或失败 ≥2 才入选，取前 12）、重复错误前 12、`reject/retry/rework` 事件的 ping-pong 标记、遥测 digest（≤400 条，消息截 200 字符，run input 截 800）（`internal/runeval/facts.go:13-20, 22-117, 222-252`）。
- **可编辑目录**：快照节点的重试参数与角色的 prompt（截 400 字符）+ 门禁清单，作为模型建议的目标目录（`internal/runeval/facts.go:270-304`、`internal/domain/run_eval.go:133-158`）。
- **评分**：六维加权——控制流健康 25 / 耗时与等待 20 / 工具浪费 20 / Token 效率 15 / 错误恢复 10 / 交付完整 10；准入线默认 70 分；模型给的 dimensions 分被服务端按权重重算为总分，`passed = score >= threshold`（`internal/domain/run_eval.go:38-47, 239-267`、`internal/runeval/prompt.go:40-76`）。提示词只允许输出一个 JSON，建议动作白名单 `update_node / upsert_gate / remove_gate / append_task_prompt`，并禁止整份重写 SOP、改边、删节点（`internal/runeval/prompt.go:11-38`）。
- **回写**（`internal/runeval/apply.go`）：`workflow.update_node` 可改 `maxAttempts`（≥1）/`maxReworks`（≥0）/`onFailure`（仅 fail/reject）/`retryStrategy`（70-104, 219-229）；`agent.upsert_gate` 默认落为 command+required 门禁并按 ID upsert，`remove_gate` 按 ID 删除（106-174）；`append_instructions/append_task_prompt` 幂等地追加进角色 prompt（28-33, 54-68）。应用到共享/跨项目定义时先克隆出项目副本（ID 后缀 `-<projectID>`、名称加「评测副本」）并把工作流节点指向副本，不污染源定义（`internal/httpapi/run_eval.go:299-404`、`internal/runeval/apply.go:231-238`）。

## 预览构建与归档

**契约**：`PreviewContract` 冻结进运行快照（`enabled/kind/executorId/model/sourcePath/indexFile/spaFallback/retentionSec`）；当前仅支持 `static` 与 CodeBuddy CLI；`sourcePath` 默认 `dist`、不得含 `..` 或绝对路径；入口默认 `index.html`；保留期默认与上限均 30 天（`internal/domain/preview.go:45-60, 118-145, 147-165`）。

**合成节点**：契约 static 时由 `AttachPreviewBuild` 保证存在 `af-preview-build` 节点（保存、启动、运行中刷新三个入口都会执行；非 static 契约则剥离该节点）——用户未放置时追加到全部 success 出边汇点之后；`StripPreviewBuild` 负责移除（`internal/domain/preview_build.go:34-58, 131-147`、`internal/engine/run_start.go:93`、`internal/engine/run_ops.go:848`、`internal/httpapi/catalog.go:1083,1100`）。节点形态：`type=agent`、角色 `af-preview-builder`、executor=codebuddy、run 作用域、产物契约 `frontend-preview=<source>/<index>`（required）、`onFailure=fail`、`retryStrategy=targeted_fix`、`MaxAttempts=2`、`MaxReworks=1`（60-78）；角色自带 Loop（MaxIterations=2、OnExhausted=fail）（80-97）；构建提示词要求相对资源根（Vite `base:'./'` 等）、禁止 dev server、非前端工程不得编造站点（107-129）。

**执行与跳过**：节点执行时检测工作区是否前端工程（执行机器上报 facts 优先，否则本地探测）；非前端则节点直接置 succeeded 并登记 `preview.skipped`，业务交付不受影响（`internal/engine/node_execute.go:554-568, 1133-1159`、`internal/preview/service.go:426-459`）。

**归档时机**：构建节点一成功即发布预览（后续 demo 确认等人工门禁等待期间就能打开）；运行成功收尾时 `BeginFinalization` 兜底（`internal/engine/node_execute.go:1110-1131`、`internal/engine/node_outcome.go:368-375`、`internal/preview/service.go:78-87`）。归档前以 `WorkspaceCleanupNotBefore` 扣住工作区清理，完成或失败后释放（`internal/preview/service.go:171-175, 346-382`）。

**归档实现**：`ArchiveDir` 只收普通文件（拒绝 symlink/device/socket/FIFO/hardlink），文件名排序后写规范化 tar（USTAR、mtime 归零、0644/0755）再 zstd 压缩，边写边对压缩流做 SHA-256——哈希即 CAS 键 `ContentKey`（`internal/preview/archive.go:24-101, 110-220`）；入口文件必须存在否则失败（58-60）。存储 `Store` 生产实现把 tar.zst 放 MySQL，任意 API 实例可服务同一运行（`internal/preview/store.go:18-33`）；新构建替换已 ready 的包，旧 blob 引用计数归零后删除（`internal/preview/service.go:119-144, 164-170`）。归档互斥：DB 租约（`ClaimPreviewArchive`/`MarkPreviewReadyIfArchiving` CAS）+ 进程内去重防并发（217-267, 369-375）。执行机器模式下由 Runner 打包上传：一次性 token + 过期时间 + 大小上限，上传流经 `InspectTarZst` 全量复检（成员类型/数量/解压尺寸/入口存在性、逐成员尺寸核对）后才入库（180-212, 294-344、`internal/preview/archive.go:238-309`）。

**数值上界**（`internal/preview/config.go:11-23, 40-75`）：默认单包 20,000 文件 / 压缩 100 MiB / 解压 500 MiB；硬上限 50,000 文件 / 500 MiB / 2 GiB（环境变量可调但被钳制在硬上限内）；保留期默认与上限 30 天；归档超时 15 分钟；预览会话 TTL 30 分钟。

## 数值上界一览

| 上界             | 值                                                                                               | 超限收场                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SOP 嵌套层数     | 6（`internal/engine/sop_node.go:14`）                                                            | 启动子 SOP 直接失败「SOP 嵌套超过 6 层」                                                                                                                    |
| 循环引用         | 禁止（自引用 + 父链环检测）                                                                      | 定义校验 / 启动时失败（`internal/engine/workflow_graph.go:192-198`、`internal/engine/sop_node.go:157-187`）                                                 |
| 节点自动重试     | `maxAttempts`，有效下限 1                                                                        | 耗尽后按 onFailure 收场（`internal/engine/node_outcome.go:97`）                                                                                             |
| 上游返工预算     | `maxReworks`，有效下限 1                                                                         | Agent rework 判定耗尽预算转人工决策；普通打回拒绝并报 rework limit reached（`internal/engine/node_outcome.go:60-77`、`internal/engine/run_ops.go:299-303`） |
| Loop 迭代        | 1–12（保存校验），执行取 `max(1, ...)`                                                           | 耗尽按 `onExhausted`（human 转 waiting_approval，否则失败）（`internal/repo/catalog.go:47-55`、`internal/engine/node_execute.go:707-710, 1053-1065`）       |
| 单个产物文件     | 1 MiB                                                                                            | 契约校验失败（`internal/engine/artifacts.go:19, 260-264`）                                                                                                  |
| gate result 字段 | reason/actionRequired/summary 各 4000 字符，findings ≤50（title 500/severity 64/evidence 4000）  | 工具侧与引擎侧双重拒绝（`internal/gatemcp/server.go:142-221`、`internal/engine/gate_submit.go:71-78`）                                                      |
| runeval          | 并发 2、单次 10 分钟、digest 400 条、工具重复/错误各 12 条                                       | 排队超时记失败；事实截断（`internal/httpapi/run_eval.go:19-22, 445-452`、`internal/runeval/facts.go:13-20`）                                                |
| 预览归档         | 20k 文件 / 100 MiB 压缩 / 500 MiB 解压（硬上限 50k / 500 MiB / 2 GiB），保留 30 天，归档 15 分钟 | 超限归档失败；到期过期删除（`internal/preview/config.go:11-23, 40-75`）                                                                                     |
