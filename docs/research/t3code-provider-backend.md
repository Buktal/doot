# T3 Code Agent 后端能力

源码基线为 `6ef2c05410b43a06eea6493a0dc66c1c92f5592f`。四个 Driver 为 Claude、Codex、OpenCode、Pi。OpenCode 由一个 Driver 按原生版本选择 1.x 或 2.x Adapter。能力以该提交的声明、调用与测试为准。 [内置 Driver][drivers] · [OpenCode 版本路由][oc-select]

## 进程、账号与能力探测

T3 Code 按 `instanceId` 装配 Driver。实例提供状态快照、工作目录扫描、编排 Adapter、提交信息或线程标题等文本生成，以及可选的授权服务。四个 Driver 均允许多实例。实例的环境变量覆盖宿主环境，Windows 按不区分大小写的变量名合并。多实例配置可引用同一原生账号。Claude 与 Codex 根据原生历史目录计算 continuation identity，OpenCode 与 Pi 默认按实例区分。 [Driver 契约][driver] · [文本生成契约][text-generation] · [环境合并][instance-env] · [默认身份][continuation-identity] · [Claude Driver][claude-driver] · [Codex Driver][codex-driver] · [OpenCode Driver][oc-driver] · [Pi Driver][pi-driver]

| Adapter      | 进程与账号                                                                                                                                                                                                                                                              | 状态和目录探测                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude       | `@anthropic-ai/claude-agent-sdk` 绑定用户的 `claude` 可执行文件并接管子进程启动。每个运行会话按需打开自己的 SDK `Query`，按线程、权限模式和工作目录复用或重开。`homePath` 覆盖 `CLAUDE_CONFIG_DIR`，默认 `~/.claude`。历史文件操作按配置目录选择宿主调用或隔离 worker。 | 先运行 `--version`，再用不发送提示的 SDK Query 读取初始化结果。账号、命令、支持的模型和可选额度从探测与目录合成，工作目录另读 skills 和命令。自定义 `ANTHROPIC_BASE_URL` 有单独的授权类型。 [SDK 启动][claude-spawn] · [外部 CLI 路径][claude-binary] · [查询复用][claude-reuse] · [配置目录][claude-home] · [隔离 worker][claude-sdk-fork] · [能力探测][claude-probe] · [状态和目录][claude-status] |
| Codex        | `effect-codex-app-server` 通过 stdio 启动用户的 `codex app-server`，同一运行会话按原生 thread/turn ID 路由多个线程。用户 CLI 路径可直接继承 `CODEX_HOME`。可选 shadow home 隔离 `auth.json`、`auth.lock` 和模型缓存，继续共享原生历史目录。                             | 初始化返回版本，`account/read` 提供账号状态，探测还读分页模型目录、`skills/list`、配置和额度。只有确认路由使用原生账号时才探测该账号额度。模型目录与工作区 skills 分开获取。 [进程启动][codex-launch] · [实例接法][codex-driver] · [账号目录][codex-home] · [目录共享][codex-shadow] · [状态探测][codex-probe] · [工作区扫描][codex-workspace]                                                       |
| OpenCode 1.x | 通过 `@opencode-ai/sdk/v2` 的 HTTP 客户端调用原生 1.x 服务。每个运行会话的客户端绑定工作目录。本地路径启动带端口的 `opencode serve` 并管理子进程，配置 URL 时连接外部服务，可用 Basic Auth。                                                                            | 本地 `--version`，外部 HTTP 探测。1.x 状态要求至少 `1.14.19`。目录发现用 HTTP 读取 provider/模型、agent、skill、command。 [版本探测][oc-version] · [版本下限][oc1-status] · [客户端及启动][oc1-server] · [服务连接][oc1-connect] · [清单读取][oc1-inventory]                                                                                                                                         |
| OpenCode 2.x | 通过 `@opencode/client/effect`、`@opencode/protocol` 和 `@opencode/schema` 访问新版 HTTP API 与 SSE。一个实例共享本地 `serve`，为其生成随机口令，运行会话持有借用引用。外部 URL 则复用验证后的连接。原生请求带目录位置，目录级清单独立缓存。                            | 由本地版本或远端 API 探测选中。连接经 `server.info()` 验证，`provider.list` 和 `model.list` 提供模型目录；工作目录扫描读取 command/skill，并可等待目录更新事件。 [SDK 依赖][oc-package] · [口令环境][oc2-password] · [认证与连接][oc2-server] · [SSE 解析][oc2-sse] · [目录清单][oc2-catalog] · [工作区扫描][oc2-workspace]                                                                          |
| Pi           | 通过换行分隔的 JSON RPC 启动用户的 `pi --mode rpc`，每个运行会话持有一条子进程连接。使用用户安装的 Pi、原生配置和凭据。工作目录移交时可另开进程，在目标目录分叉原生历史。                                                                                               | `--version` 状态检查要求至少 `0.84.3`。`get_state`、`get_available_models`、`get_commands` 提供当前模型、可用模型和命令，模型清单可反映扩展与凭据。探测失败时可用 `auth check --no-refresh` 诊断选中模型的凭据。 [进程启动与目录][pi-launch] · [RPC 帧][pi-rpc] · [会话目录][pi-home] · [模型清单][pi-inventory] · [版本检查][pi-version] · [凭据诊断][pi-status]                                    |

依赖体积与 CLI 分发是不同的约束。Claude SDK 仍是 Server 的 JavaScript 依赖，T3 Code 用包管理覆盖和桌面打包排除其平台二进制。Pi Server 包声明宿主契约、Provider Core、共享工具与 Effect 等代码依赖，注入扩展从用户的 Pi 安装解析扩展 API 和 TypeBox。源码中的后台探测设置 `MISE_OFFLINE=1`，运行会话仍可调用安装型 shim；OpenCode 在本地无缓存时会为用户主动开始的会话或文本生成探测一次在线环境。Doot 的用户自备 CLI 路径需要对正常启动和探测都约束可执行文件解析，安装型 shim 会改变这项承诺。 [Claude SDK 依赖][server-deps] · [二进制覆盖][claude-overrides] · [桌面打包][claude-packaging] · [Pi 依赖][pi-package] · [Pi 扩展入口][pi-extension] · [后台探测][probe-env] · [OpenCode 在线回退][oc-online]

## Adapter 契约与会话

`ProviderAdapterV2` 提供能力读取、选项切换规划和作用域内的 `openSession`。运行会话提供事件流、`ensureThread`、`resumeThread`、`startTurn`、`steerTurn`、`interruptTurn`、请求回复、快照、回滚、分叉，以及可选的恢复轮次、压缩、改标题、后台任务控制和 MCP Apps 操作。独立持久化的应用线程、应用轮次、执行尝试与原生引用支持能力不同的 Agent。五个 Adapter 都声明可创建空线程、会话中切换模型、原生线程 ID、线程分叉和回滚，以及完整历史或增量交接。只有 Codex 声明强原生 turn ID。Codex 和 OpenCode 2.x 声明一个运行会话可挂多个线程，并可在会话内切换权限模式。其余运行会话为单线程，变更权限模式可能重启后恢复。 [Adapter 契约][adapter] · [会话切换策略][transition] · [Claude 能力][claude-caps] · [Codex 能力][codex-caps] · [OpenCode 1.x 能力][oc1-caps] · [OpenCode 2.x 能力][oc2-caps] · [Pi 能力][pi-caps]

| Adapter      | 新建与恢复                                                                                                                                                     | 分叉、回滚与快照                                                                                                                                                                                                                                                                                                                                                                            |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude       | 先分配原生 session UUID，首轮用 `sessionId` 打开。已存在的会话用 `resume`，可携带持久化的 `resumeSessionAt`。原生已经落盘的终端会话也能导入后恢复。            | 独立 `readThreadSnapshot` 明确失败。回滚关闭活跃查询并更新 `resumeSessionAt` 对应的历史游标，回到未开始状态可换 UUID。原生 `forkSession` 支持 `upToMessageId`，会记录 SDK 重映射后的消息头。允许从运行中源线程的既有边界分叉，执行分叉的本地 Query 仍受活跃轮次检查。 [线程与恢复][claude-session] · [Query 标识][claude-query] · [回滚与分叉][claude-history] · [运行中源分叉][fork-guard] |
| Codex        | `thread/start`、`thread/resume`、`thread/read` 用强原生引用；加载后可插入历史和额外上下文。                                                                    | `thread/fork` 可从线程、历史轮次或子 Agent 分叉；需要裁剪的历史分叉和实际回滚要求 `historyMode=paginated`。`thread/revert` 操作前会恢复未加载的线程。`thread/read` 读取含 turns 的快照。 [会话与注入][codex-session] · [快照、回滚与分叉][codex-history] · [截断协议][codex-revert]                                                                                                         |
| OpenCode 1.x | 原生 `session.create/get/messages`，以 session ID 与用户消息边界恢复。                                                                                         | `session.fork` 支持根线程和子 Agent。回滚会从目标消息边界建立原生分叉、读回并校验截断结果，并将绑定指向新 session ID。读取快照使用 `session.get/messages`。 [会话][oc1-session] · [快照][oc1-snapshot] · [回滚与分叉][oc1-history]                                                                                                                                                          |
| OpenCode 2.x | `session.create/get`；恢复时可 `session.move` 更换工作目录。支持同一运行会话切换 Agent 或模型。                                                                | `session.fork` 可指定历史边界，子 Agent 分叉未声明支持。`session.revert.stage({ files: false })` 与 `commit` 实施会话回滚。若暂存后失败会清理，文件由 T3 检查点负责。快照从历史和原生 session 生成。 [会话与切换][oc2-session] · [回滚协议][oc2-revert] · [快照、回滚与分叉][oc2-history]                                                                                                   |
| Pi           | 原生会话以 `sessionFile` 为标识，使用 `new_session`、`switch_session` 或启动参数 `--session`。在工作目录切换时考虑 session header，模型和思考级别用 RPC 切换。 | 快照读 `get_messages` 的活跃分支。分叉、回滚用 `get_entries` 找边界，再 `fork`，将 native ref 绑定到新 session 文件。回滚需排空原生事件并重新确认会话所有权。 [会话注册][pi-session] · [模型切换][pi-model] · [快照、回滚与分叉][pi-history]                                                                                                                                                |

T3 本地原生历史导入的来源限定为 Claude、Codex、Pi。Pi 导入绑定的是文件路径，解析结果还按原生分支收敛。OpenCode 运行时的 `resumeThread` 走 Adapter，会话导入属于另一个入口。 [导入来源][import-sources] · [导入原生引用][import-native] · [历史扫描][import-scanner]

## 轮次、输出和后台工作

五个 Adapter 均声明开始、终态、打断、活动轮次引导和应用管理的排队。`queue_after_active` 由 T3 保存待发消息，原生引导则由各 Adapter 发送并确认。Codex、OpenCode 1.x/2.x 允许编排采用中断后重启引导。Claude 的活动引导会影响正在运行的工具，Codex 声明压缩中可引导。项目运行模式、交互模式、按序发送和继续运行均由编排策略决定。 [引导分派][command-policy] · [引导派发][turn-control] · [Claude 能力][claude-caps] · [Codex 能力][codex-caps] · [OpenCode 1.x 能力][oc1-caps] · [OpenCode 2.x 能力][oc2-caps] · [Pi 能力][pi-caps]

恢复原生会话与接续中断轮次分别走 `resumeThread` 和 `resumeTurn`。Claude、Codex 和 OpenCode 两代提供 `resumeTurn`，通过同一 Adapter 的启动入口传恢复输入。Pi 支持加载历史和发送新消息，其运行会话未实现 `resumeTurn`。T3 会优先重新发送确定未提交的输入，已提交的输入则按 Adapter 能力接续。 [Claude 接续入口][claude-compact] · [Codex 接续入口][codex-turn] · [OpenCode 1.x 接续入口][oc1-session] · [OpenCode 2.x 接续入口][oc2-session] · [Pi 会话方法][pi-turn-entry] · [接续策略][manual-resume]

| Adapter      | 原生输入、流式输出与附件                                                                                                                                                                                                                                                                                       | 子 Agent 和根轮次后的事件                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude       | SDK 异步提示队列发送和引导，`interrupt` 停止轮次，支持 `/compact`。`stream_event` 的文本和思考块增量与完整工具结果归并；有计划、待办和提议方案事件，工具输出与计划文本无单独的增量声明。图像为 Base64 原生块，PDF 按字节及页数预算转成 document 块，其他内容可提供文件路径或抽取文本。                         | 从 SDK `task_started`、`task_progress`、`task_notification`、`parent_tool_use_id` 维护任务归属；缓存落在根轮次之外的唤醒消息并向编排申请继续。声明无子 Agent 原生线程 ID、通用等待、关闭和分叉，活跃 Query 上有 `stopSubagent`/`stopTask`，也有按任务 roster 标记等待的方法。 [活动引导][claude-steer] · [压缩入口][claude-compact] · [流式分析][claude-stream] · [附件预算][claude-attachments] · [后台任务状态][claude-bg] · [唤醒归属][claude-wake] · [停止后台任务][claude-stop-task] |
| Codex        | `turn/start`、`turn/steer`、`turn/interrupt`，订阅 assistant、reasoning、工具输出、计划等增量与 `turn/completed`。图像用 data URL，其他可读附件加路径到文本中。Adapter 提供压缩，另有原生目标命令及状态更新。                                                                                                  | 原生协作工具和子线程提供生命周期、等待、关闭及分叉；审批可来自子 Agent。根轮次完成后仍跟踪迟到的子轮次、空转或后台工具及原生目标。 [原生提交][codex-start] · [引导][codex-turn] · [打断][codex-interrupt] · [流式通知][codex-stream] · [原生终态][codex-complete] · [附件输入][codex-attachments] · [协作事件][codex-subagent] · [后台活动][codex-bg] · [目标操作][codex-goals]                                                                                                           |
| OpenCode 1.x | `session.promptAsync` 提交输入，`session.abort` 停止，`session.summarize` 压缩。根据 `message.updated`、`message.part.*`、`session.idle/error` 翻译文本、推理、工具和终态。受格式与大小限制的图像/PDF 用 `file:` URI，其他附件提供路径。                                                                       | `session.parentID`、task 工具调用和 session 忙闲状态确定子 Agent/后台工作归属。支持等待、分叉和子 Agent 审批。没有通用关闭方法。没有应用轮次的根会话事件先缓冲，再交给继续运行流程。 [提交与压缩][oc1-turn] · [流式事件][oc1-stream] · [附件][oc1-attachments] · [子 Agent][oc1-subagent] · [后台事件][oc1-bg]                                                                                                                                                                            |
| OpenCode 2.x | 通过 `session.prompt` 提交并跟踪原生 inbox，原生 `session.execution.*` 表达开始和终态，`session.interrupt` 停止，独立 API 压缩。SSE 翻译 `session.text.*`、`reasoning.*`、工具和 jobs，保留完整工具输出。只在本地连接附有效图片 `file:` URI，外部连接的附件通过文本传送路径提示。原生 goal 从 `2.2.5` 起启用。 | 从 session、job、inbox 及子 Agent 生命周期分配归属。支持等待和子 Agent 审批。Adapter 提供 `stopTask`/`awaitBackgroundTasks`，通用子 Agent 关闭和分叉未声明支持。处理根结束后子任务写回、迟到的结束事件及断流恢复。 [原生提交][oc2-turn] · [流式事件][oc2-stream] · [附件][oc2-attachments] · [目标检测][oc2-goal] · [后台事件][oc2-bg] · [任务控制][oc2-ctrl]                                                                                                                             |
| Pi           | `prompt` 支持 `streamingBehavior: "steer"`，`abort` 停止，`compact` 压缩。消费 `message_update`、`tool_execution_*` 和 `agent_settled`。图像是 `images` 数组中的 Base64 数据，其他内容可通过路径提示。停止前尝试 `clear_queue`，旧版本可能拒绝该命令。                                                         | 从扩展的 `subagent` 工具结果和 `subagent-async` widget 投影子 Agent 生命周期，无独立原生线程 ID、等待、关闭或分叉。若扩展触发无应用轮次的 `agent_start`，Adapter 缓冲事件并申请继续。 [流式事件][pi-stream] · [附件][pi-attachments] · [引导][pi-steer] · [压缩][pi-compact] · [旧版队列清理][pi-clear] · [扩展子 Agent][pi-subagent] · [后台唤醒][pi-wake]                                                                                                                               |

## 权限、结构化问题与 MCP

权限模式在编排层解析，适配器映射到各自的权限机制。审批、结构化输入、MCP elicitation 和提议方案可进入同一请求投影，原生回复由持有回调的会话接收。五个 Adapter 均声明 live-only，且 `pendingRequestsSurviveRestart=false`。恢复时可把符合条件的结构化问题改成普通消息回答，失去原生回调的其余请求被取消或标为不可恢复。 [运行模式][policy] · [请求绑定校验][request] · [启动恢复][recovery-requests] · [恢复投影][recovery-resolution]

- **Claude。** 原生 `default`、`acceptEdits`、`auto`、`bypassPermissions` 和 `plan` 与 T3 模式对应，实际能否 bypass 还受原生设置控制。`canUseTool` 挂命令、读取、编辑审批，`AskUserQuestion`、`ExitPlanMode`、`onUserDialog`、`onElicitation` 接入交互。计划捕获通过拒绝当前 `ExitPlanMode` 保留等待。未声明 apply-patch 和子 Agent 审批。CLI 权限规则或安全校验可直接拒绝，适配器保留拒绝来源。SDK 通过 `setMcpServers` 注入内部 MCP，能力声明支持动态工具回调；MCP Apps 依赖 CLI 协商三个能力，运行模式及原生 permission rules 仍约束交互调用。 [权限模式][claude-policy] · [审批回调][claude-approval] · [用户问题][claude-questions] · [Dialog 与 elicitation][claude-dialog] · [MCP 注册][claude-mcp] · [Apps 协商与规则][claude-apps]
- **Codex。** 逐轮传 `approvalPolicy`、`approvalsReviewer`、`sandboxPolicy`。supervised、自动同意编辑、Auto、full access 对应不同沙箱与审批人，full access 仍可承接浏览器等原生提问。原生 JSON-RPC 审批包括 command、file change、权限请求和兼容 apply-patch；`item/tool/requestUserInput` 与 `mcpServer/elicitation/request` 承接结构化问答。每个原生 thread 配置自己的 MCP，声明支持动态工具回调，并实现 Apps 的工具清单、调用和资源读取。 [运行策略][codex-policy] · [审批][codex-approval] · [权限与 elicitation][codex-elicitation] · [结构化输入][codex-questions] · [按线程注入][codex-mcp] · [MCP Apps][codex-apps]
- **OpenCode 1.x。** 用有序的原生权限规则表达 deny/ask/allow，覆盖命令、读取、编辑、patch 和目录范围，子 Agent 在最早的权限安装窗口也受限制。`permission.asked`、`question.asked` 与 `permission.reply/question.reply` 配对，批准范围映射 `once/always/reject`。本地连接在会话打开时 `mcp.add`，外部连接沿用服务器自己的配置。能力声明没有动态工具回调。 [权限规则][oc1-policy] · [请求事件][oc1-stream] · [原生回执][oc1-request] · [回复枚举][oc1-reply] · [MCP 注册][oc1-mcp]
- **OpenCode 2.x。** 权限规则可随会话更新。原生 permission/form 请求可来自子 Agent，回复通过 `permission.reply`、`form.reply/cancel`；被拒时也可写入原生 synthetic 消息。`supportsMcpTools` 和动态回调标为 `false`，实际在本地连接每轮准备阶段按线程注册/移除 T3 MCP，规则只放行所属线程的命名空间。老于 `2.2.6` 的版本有新注册工具就绪等待。外部连接跳过该注册。 [权限规则][oc2-policy] · [请求回复][oc2-request] · [后台请求][oc2-pending] · [能力对象][oc2-caps] · [MCP 注册][oc2-mcp]
- **Pi。** 权限 enforcement 标为 `client-boundary`。T3 始终注入 Pi 公共 `tool_call` 阻断 hook，supervised 对非只读工具发 `ctx.ui.confirm`，自动同意编辑模式对指定编辑工具自动通过。无单独读文件或 patch 审批，未声明子 Agent 审批。`extension_ui_request` 的 `confirm` 对应审批，`select/input/editor` 对应问题，按原生 ID 发 `extension_ui_response`。MCP 用 T3 注入扩展的 HTTP bridge，Pi 支持 `registerMcpServer` 时还能延迟暴露工具。 [能力对象][pi-caps] · [扩展启动][pi-launch] · [权限和 MCP hook][pi-hook] · [请求接入][pi-ui] · [请求回复][pi-request] · [凭据作用域][pi-mcp-env]

## 用量与失败

- **Claude** 从 SDK stream/result 归集 token 和失败详情，从 `rate_limit_event` 发布额度及重置时间，状态探测还能独立刷新额度。SDK `result` 可能带 `subtype: success` 和 `is_error: true`，终态仍按错误处理。 [流式用量][claude-stream] · [额度通知][claude-limits] · [错误归类][claude-errors] · [状态探测][claude-status]
- **Codex** 消费原生 token 与 quota 通知；首个请求遇到 429 时可读取 `account/rateLimits/read`。结合错误通知和终态区分重试、额度、传输错误，保留原生详情。 [用量通知][codex-limits] · [错误归类][codex-errors]
- **OpenCode 1.x/2.x** 从 step 或 execution 事件统计 token，识别错误、重试与终态。1.x 的 OpenCode Go 额度查询依赖本地凭据。2.x 读新版 workspace usage-limit 接口，旧路径回退受端点是否支持以及是否是本地连接约束。 [1.x 用量事件][oc1-usage] · [1.x 错误终态][oc1-stream] · [Go 额度][oc1-limits] · [2.x 用量事件][oc2-stream] · [2.x 额度接口][oc2-limits] · [2.x 本地回退][oc2-limits-fallback]
- **Pi** `get_session_stats` 读取 token，日志扫描可统计缓存、推理和费用。原生 retry、压缩、`agent_settled`、进程退出各有明确的状态归并，模型凭据通过 Pi 本身诊断。 [会话用量][pi-tokens] · [历史用量][pi-usage] · [重试与终态][pi-retry] · [RPC 退出处理][pi-rpc] · [凭据诊断][pi-status]

## T3 Code 编排与持久化

- **会话所有权。** `ProviderSessionManager` 按运行会话 ID 管理作用域，按所选实例取 Adapter，依据 capability 判定多线程附着。它消费 Adapter 事件并广播订阅，对没有轮次订阅的请求和后台事件也可入库，用后台活跃状态推迟空闲释放。MCP 内部凭据按应用线程签发和注销，会话切换保留仍关联的凭据。 [会话打开与绑定][session-open] · [事件泵][session-events] · [空闲释放][session-idle] · [MCP 凭据][session-mcp]
- **命令与副作用。** 编排接收命令，`EventSink` 在同一 SQLite 事务提交领域事件、投影、命令回执与 outbox，并在提交后发布。`EffectWorker` 按租约调度启动、引导、停止、审批回复、检查点等副作用。Provider 事件入库时使用应用线程、原生引用和执行尝试来保持归属与重试状态。事件日志有保留窗口，落后游标可恢复到持久化投影快照。 [事务和回执][event-sink] · [副作用租约][worker] · [副作用处理][worker-handlers] · [事件归一与持久化][event-ingest] · [快照与增量重连][durability]
- **后台、恢复和交接。** Provider 原生回调、活跃工作与应用排队状态独立记录。唤醒信号由 `ProviderContinuationService` 检查当前绑定后重新进入应用排队；服务重启后按是否原生已接收、是否有检查点或待续副作用对账。原生分叉或恢复不可用时，编排可用受预算限制的历史、摘要及交接恢复任务，新会话按原生能力注入或拼入输入。 [继续运行][continuation] · [重启对账][recovery] · [分叉回退][fork-guard] · [恢复回退][resume-fallback] · [交接交付][handoff]
- **工作区检查点。** Git 文件快照、原生会话快照和应用投影快照各有独立所有权。`CheckpointCaptureService` 记录基线和轮次检查点。回滚服务校验目标和工作区隔离，先请求 Adapter 回滚历史，再按选项恢复文件并更新绑定和投影。Pi 未声明嵌套检查点作用域。 [检查点捕获][checkpoint] · [回滚校验与执行][rollback] · [Pi 能力][pi-caps]
- **回放验证。** `ProviderReplayHarness` 以录制的协议交互替代真实进程或连接，挂载正式 Adapter、Orchestrator 和 SQLite，运行确定性场景并检查投影、协议请求和磁盘结果。Claude 录制并回放 `claude-agent-sdk.query` 层的 SDK 消息、请求回调和控制方法，CLI 子进程原始 stdio 帧由 SDK 持有。四个 Driver 各有回放入口，OpenCode 测试按 fixture 选择 1.x 或 2.x。场景覆盖审批、历史分叉与回滚、活动引导、子 Agent 和无根轮次的唤醒。另有 OpenCode 2 专项版本和协议测试。 [回放 Harness][replay] · [Fixture 校验][replay-fixtures] · [Claude 回放][claude-replay] · [Query 替身][claude-replay-sdk] · [Claude 录制脚本][claude-record] · [Codex 回放][codex-replay] · [OpenCode 回放][oc-replay] · [Pi 回放][pi-replay] · [OpenCode 2 专项][oc2-tests]

[drivers]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/builtInDrivers.ts#L33-L45
[oc-select]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/driver.ts#L143-L195
[driver]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-core/src/server/driver.ts#L27-L125
[instance-env]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-core/src/server/instanceEnvironment.ts#L7-L32
[claude-driver]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/Drivers/ClaudeDriver.ts#L91-L172
[codex-driver]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/Drivers/CodexDriver.ts#L154-L222
[oc-driver]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/driver.ts#L253-L297
[pi-driver]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/driver.ts#L77-L152
[claude-spawn]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L1544-L1609
[claude-reuse]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L12694-L12817
[claude-home]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/Drivers/ClaudeHome.ts#L15-L45
[claude-sdk-fork]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L1937-L1999
[claude-probe]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/ClaudeProvider.ts#L489-L596
[claude-status]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/ClaudeProvider.ts#L706-L906
[codex-launch]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L1770-L1814
[codex-home]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/Drivers/CodexHomeLayout.ts#L32-L71
[codex-shadow]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/Drivers/CodexHomeLayout.ts#L403-L450
[codex-probe]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/CodexProvider.ts#L729-L809
[codex-workspace]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/Drivers/CodexDriver.ts#L324-L350
[oc-version]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/versionProbe.ts#L31-L184
[oc1-status]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/status.ts#L848-L871
[oc1-server]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/OpenCodeRuntime.ts#L569-L661
[oc1-connect]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/OpenCodeRuntime.ts#L815-L859
[oc1-inventory]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/OpenCodeRuntime.ts#L862-L893
[oc-package]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/package.json#L51-L60
[oc2-password]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/OpenCode2Server.ts#L41-L54
[oc2-server]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/OpenCode2Server.ts#L117-L175
[oc2-sse]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/OpenCode2Client.ts#L133-L200
[oc2-catalog]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/openCode2Catalog.ts#L10-L71
[oc2-workspace]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/driver.ts#L400-L443
[pi-launch]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L487-L565
[pi-rpc]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/rpc.ts#L207-L407
[pi-home]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/usage.ts#L128-L186
[pi-inventory]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/status.ts#L185-L297
[pi-version]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/status.ts#L518-L548
[pi-status]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/status.ts#L352-L393
[server-deps]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/package.json#L38-L56
[claude-overrides]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/pnpm-workspace.yaml#L147-L155
[claude-packaging]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/scripts/build-desktop-artifact.ts#L985-L994
[pi-package]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/package.json#L23-L39
[pi-extension]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/mcpExtensionSource.ts#L1-L20
[probe-env]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-core/src/server/snapshotProbe.ts#L119-L126
[oc-online]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/driver.ts#L298-L318
[adapter]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-core/src/server/ProviderAdapter.ts#L698-L827
[transition]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderSessionTransitionPolicy.ts#L47-L88
[claude-caps]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L513-L607
[codex-caps]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L261-L354
[oc1-caps]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L114-L207
[oc2-caps]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L128-L218
[pi-caps]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L105-L197
[claude-session]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L13948-L14055
[claude-query]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L2223-L2232
[claude-history]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L14365-L14522
[fork-guard]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderTurnStartService.ts#L1212-L1313
[codex-session]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L7902-L8047
[codex-history]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L8709-L8884
[codex-revert]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/CodexThreadRevert.ts#L1-L40
[oc1-session]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L3601-L3688
[oc1-snapshot]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L3400-L3483
[oc1-history]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L4281-L4419
[oc2-session]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L4680-L4912
[oc2-revert]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L4127-L4163
[oc2-history]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L5276-L5410
[pi-session]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L2944-L3048
[pi-model]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L3111-L3194
[pi-history]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L3698-L3966
[import-sources]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/contracts/src/agentSessions.ts#L5-L9
[import-native]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/project/AgentSessionImporter.ts#L289-L326
[import-scanner]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/project/AgentSessionScanner.ts#L478-L595
[command-policy]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/CommandPolicy.ts#L93-L191
[turn-control]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderTurnControlService.ts#L417-L500
[claude-steer]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L13646-L13767
[claude-compact]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L14055-L14062
[claude-stream]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L10646-L10749
[claude-attachments]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L3019-L3193
[claude-bg]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L13887-L13946
[claude-wake]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L9773-L9847
[claude-stop-task]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L14187-L14316
[codex-start]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L7555-L7599
[codex-turn]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L8049-L8128
[codex-interrupt]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L8544-L8568
[codex-stream]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L4833-L4914
[codex-complete]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L7288-L7305
[codex-attachments]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L3652-L3713
[codex-subagent]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L5506-L5537
[codex-bg]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L7855-L7900
[codex-goals]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L7611-L7716
[oc1-turn]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L3875-L3979
[oc1-stream]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L3003-L3186
[oc1-attachments]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/OpenCodeRuntime.ts#L414-L459
[oc1-subagent]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L1472-L1554
[oc1-bg]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L2880-L3003
[oc2-turn]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L4601-L4657
[oc2-stream]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L2774-L2945
[oc2-attachments]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L4243-L4267
[oc2-goal]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L834-L863
[oc2-bg]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L3261-L3454
[oc2-ctrl]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L5056-L5167
[pi-stream]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L2287-L2366
[pi-attachments]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L3212-L3236
[pi-steer]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L3493-L3542
[pi-compact]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L715-L740
[pi-clear]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L1731-L1757
[pi-subagent]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L1455-L1654
[pi-wake]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L2238-L2286
[policy]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/RuntimePolicy.ts#L144-L218
[request]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/RuntimeRequestService.ts#L78-L140
[recovery-requests]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts#L306-L337
[recovery-resolution]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts#L666-L691
[claude-policy]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L3282-L3392
[claude-approval]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L12279-L12401
[claude-questions]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L12173-L12278
[claude-dialog]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L12401-L12580
[claude-mcp]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L1600-L1644
[claude-apps]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L919-L1022
[codex-policy]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L737-L788
[codex-approval]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L5857-L5996
[codex-elicitation]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L6000-L6144
[codex-questions]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L6214-L6334
[codex-mcp]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L1500-L1554
[codex-apps]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L7776-L7846
[oc1-policy]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L648-L738
[oc1-request]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L4207-L4265
[oc1-reply]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/OpenCodeRuntime.ts#L462-L494
[oc1-mcp]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L1045-L1084
[oc2-policy]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L419-L458
[oc2-request]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L5187-L5266
[oc2-pending]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L2437-L2530
[oc2-mcp]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/adapter.ts#L4269-L4349
[pi-hook]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/mcpExtensionSource.ts#L341-L439
[pi-ui]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L1763-L1922
[pi-request]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L3614-L3695
[pi-mcp-env]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/mcpInjection.ts#L266-L321
[claude-limits]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L10452-L10516
[claude-errors]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L4470-L4512
[codex-limits]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L4929-L5018
[codex-errors]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L6339-L6410
[oc1-usage]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/adapter.ts#L214-L283
[oc1-limits]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/usageLimits.ts#L87-L156
[oc2-limits]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/v2/usageLimits.ts#L68-L145
[oc2-limits-fallback]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/driver.ts#L469-L505
[pi-tokens]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L1011-L1048
[pi-usage]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/usage.ts#L54-L124
[pi-retry]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L2436-L2538
[session-open]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderSessionManager.ts#L2982-L3129
[session-events]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderSessionManager.ts#L2797-L2899
[session-idle]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderSessionManager.ts#L1465-L1548
[session-mcp]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderSessionManager.ts#L554-L638
[event-sink]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/EventSink.ts#L799-L863
[worker]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/EffectWorker.ts#L895-L988
[worker-handlers]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/EffectWorker.ts#L454-L611
[event-ingest]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderEventIngestor.ts#L746-L807
[durability]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/internals/overview.md#L45-L77
[continuation]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderContinuationService.ts#L181-L266
[recovery]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts#L396-L515
[resume-fallback]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderTurnStartService.ts#L1495-L1617
[handoff]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ContextHandoffDelivery.ts#L20-L148
[checkpoint]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/CheckpointCaptureService.ts#L63-L130
[rollback]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/CheckpointRollbackService.ts#L297-L397
[replay]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/testkit/ProviderReplayHarness.ts#L194-L319
[replay-fixtures]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/testkit/ProviderReplayFixtures.ts#L113-L166
[claude-replay]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/testkit/ClaudeReplayFixtures.integration.test.ts#L38-L48
[claude-replay-sdk]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts#L810-L866
[claude-record]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/scripts/record-claude-agent-sdk-replay-fixture.ts#L495-L549
[codex-replay]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/testkit/CodexReplayFixtures.integration.test.ts#L13-L21
[oc-replay]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/testkit/OpenCodeReplayFixtures.integration.test.ts#L15-L31
[pi-replay]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/testkit/PiReplayFixtures.integration.test.ts#L1-L10
[oc2-tests]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/OpenCode2AdapterV2.test.ts#L1487-L1571
[claude-binary]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L2320-L2329
[continuation-identity]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-core/src/server/driver.ts#L92-L104
[text-generation]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-core/src/server/textGeneration.ts#L117-L141
[pi-turn-entry]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L3261-L3304
[manual-resume]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderTurnStartService.ts#L1628-L1647
