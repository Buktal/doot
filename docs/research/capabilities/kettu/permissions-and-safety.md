# Kettu 审批与安全边界

源码基线为 `f5fc36b7e820e79683c411b28f0f671fff3dd6a2`（2026-11-19）。Kettu 无容器沙箱：它的安全边界由三层组成——agent-host 内的审批面（PendingRequest 与各类用户卡片，agent 的每个高风险动作都要经过用户或作用域规则）、main 进程的权限面（IPC sender 校验、frame guard、web permission 白名单、CSP、导航与请求封锁），以及 main 与 agent-host 之间的附件授权（grant）握手。AGENTS.md 把这些列为不可协商项与测试必覆盖的安全边界。[安全规则][agents-security]

## 审批中枢：PendingRequest 生命周期

所有协议的审批最终都汇到 host 提供的 `SessionTarget.requestPermission(request, signal)`（返回 `PermissionAnswer`），driver 契约中它与 `apply` 并列为反向接口。[目标契约][connection-target] 宿主侧每会话维护 `permissions: Map<string, PendingRequest>`（`src/agent-host/sessions.ts:636`）；PendingRequest 记录 requestId、工具条目 id、选项、多问（questions）、plan 标志、elicitation 表单、`outsideTurn`/`nonBlocking` 语义与 `answer` 回调（`src/agent-host/sessions.ts:594-607`）。

`requestPermission` 的流程（`src/agent-host/sessions.ts:8844-8976`）：

1. 先把请求的 mapper 输出落进线程（`applyOutput`），工具卡片先于审批出现；会话已关闭或用户已请求取消则直接回 `cancelled`。
2. routine（自动运行）与 task（步骤）两类来源有作用域自动应答：`routineAnswer`/`stepAnswer`（`src/agent-host/sessions.ts:8806-8842`）对作用域允许的动作直接回 `allow_once`，并把 `permissionResult.by` 记为 `routine` 或 `task`；plan 与 MCP elicitation 一律留给用户。
3. 其余挂入 `permissions`，向线程发 `entry.update`（写 `permission` 字段与选项），会话状态置 `awaiting_permission`（`nonBlocking` 请求不改状态，`src/agent-host/sessions.ts:8944-8945`），并按来源发 attention 通知或 routine/task 等待标记。
4. 用户应答走 `permissions.respond`（host 方法，`src/agent-host/host.ts:2750-2764`，参数在 `src/agent-host/validate.ts:1967-1984` 校验：`optionId`/`answers`/`values` 三者恰给其一）。`respond`（`src/agent-host/sessions.ts:9070-9139`）校验选项存在、note 仅随支持 note 的选项、elicitation 表单必须以 `values` 提交而非选项（`src/agent-host/sessions.ts:9113-9115`），然后把结果写入 `permissionResult`、记入 `answered`（谁答的：窗口或哪台设备），同一请求重复应答抛 `not_found`/`ALREADY_ANSWERED`（`src/agent-host/sessions.ts:9080-9085`）。`answered` 每会话最多保留 50 条（`ANSWERS_KEPT`，`src/agent-host/sessions.ts:781`）。
5. `settlePermission`（`src/agent-host/sessions.ts:8979-9004`）清 pending、落结果、`stopWaiting` 在无阻塞请求时把状态还原为 `running`/`ready`（`src/agent-host/sessions.ts:9062-9068`）。

PendingRequest 没有宿主侧的用户等待超时——它活到 driver 的 AbortSignal abort 或轮次结束为止。清理入口 `clearPermissions(result, keepNonBlocking)`（`src/agent-host/sessions.ts:9010-9060`）：轮次正常结束落 `cancelled` 但保留 nonBlocking 请求（`src/agent-host/sessions.ts:7849`）；用户取消同理（`src/agent-host/sessions.ts:8315,8336`，协议要求被取消轮次的 pending 请求答 `cancelled`）；会话关闭落 `cancelled`（`src/agent-host/sessions.ts:10227`）；agent 进程退出落 `withdrawn`（`src/agent-host/sessions.ts:5488`）。AbortSignal abort 时请求落 `withdrawn` 并以 abort 原因 reject（`src/agent-host/sessions.ts:8892-8915`）。`clearPermissions` 还统一把同一会话挂着的浏览器新站点、设备、应用首用、setup 卡落成 `timeout`（`src/agent-host/sessions.ts:9020-9057`）。`outsideTurn` 请求（如 Codex 轮次结束后才提出的 plan）应答后由 `afterAnswer` 在下一个 tick 续排队列（`src/agent-host/sessions.ts:9137-9150`）。

## ACP 审批流

ACP driver 在 SDK client 上挂 `session/request_permission` handler（`src/agent-host/acp/connection.ts:413-452`）：未知会话的请求一律回 `outcome: 'cancelled'`（注释明言 "Never approve without the user"，`src/agent-host/acp/connection.ts:414-419`）；Antigravity 的 MCP 工具请求按其自动放行表直接选 `allow_once`（`src/agent-host/acp/connection.ts:420-428`，怪癖适配归 agent-protocol-adapters.md）。其余把 `toolCall` 映射为工具卡片与选项（select UI 伪装成 permission request 的识别在此层），调 `target.requestPermission`，把答案还原为 `selected: optionId` 或 `cancelled`。ACP 的 elicitation（`client/elicitation/create`，`src/agent-host/acp/connection.ts:453-468`）只接受登录流程中的 URL 页请求，其余一律 `decline`——URL elicitation 打开的是网页，避免借协议打开本机程序。Antigravity 的 plan 审批是 `nonBlocking` 请求的实例：driver 传入永远不会 abort 的 signal，宿主在轮次结束时替它结算（`src/agent-host/acp/connection.ts:1088-1098`）。

## Claude 审批流

Claude driver 经 SDK 的 `canUseTool` hook 接审批（`src/agent-host/claude/connection.ts:1006-1007,1965-1990`）：每个工具调用先映射为 Kettu 选项再调 `ask`（`src/agent-host/claude/connection.ts:1997-2047`）。`AskUserQuestion` 走问题卡分支，`ExitPlanMode` 走 plan 分支（附 plan 原文），其余工具由 `permissionOptions` 生成选项（`src/agent-host/claude/permissions.ts:181-203`）：`allow-once`、`allow-with-updates`（"总是允许"，其名称如实描述 suggestions 将改动的规则与落点，`src/agent-host/claude/permissions.ts:115-150`）、`reject`。答案经 `permissionResult` 还原为 SDK 的 allow/deny，plan 答案附带 `setMode` 把会话切到所选模式（`src/agent-host/claude/permissions.ts:232-258`）。subagent 的审批挂在父会话卡片上，期间父线程显示等待（`src/agent-host/claude/connection.ts:1978-1994`）。

Claude 特有的防线是对"总是允许"建议的 command-safety 过滤：`safeSuggestions` 把 shell 规则中会删除、提权或运行隐藏命令的建议剔除，因此 `rm -rf x && pnpm dev` 只会提议记住 `pnpm dev`（`src/agent-host/claude/permissions.ts:70-84`，判定见 `unsafeRule` 54-64：含 `*` 的规则一律不安全，前缀规则用 `unsafeCommandPrefix`）。MCP elicitation（`elicit`，`src/agent-host/claude/connection.ts:2120-2203`）同样只放行 web URL（`src/agent-host/claude/connection.ts:2130-2133`），表单字段无法呈现则直接 decline；URL 页打开后卡片停在 in_progress，直到服务器报完成（`pageDone`，`src/agent-host/claude/connection.ts:2205-2211`）。

## Codex 审批流

Codex driver 把 `codex app-server` 的五类审批请求收敛在 `onRequest`（`src/agent-host/codex/connection.ts:1357-1409`）：`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`、`item/tool/requestUserInput` 与 MCP elicitation；未知线程的请求按方法回预置拒绝值（`src/agent-host/codex/connection.ts:1366-1371`，拒绝值表 `src/agent-host/codex/approvals.ts:566-580`）。命令审批 `commandApproval`（`src/agent-host/codex/approvals.ts:185-232`）把 Codex 的 decision 列表映射为选项；请求未带 decision 时构造默认集 accept/acceptForSession/execpolicy amendment/network amendment/decline/cancel（`src/agent-host/codex/approvals.ts:166-183`）。`acceptForSession` 与 `acceptWithExecpolicyAmendment`（前缀放行规则）只有在命令通过 command-safety 检查时才成为选项（`src/agent-host/codex/approvals.ts:103-164`）：`unsafeSessionCommand` 识别 `zsh -lc '...'` 形态并检查内层脚本，无法解析即视为不安全（`src/agent-host/codex/approvals.ts:86-100`）。`item/permissions/requestApproval` 映射为 turn/session 两种作用域的权限放行，卡片工具类型恒为 `other`，routine 作用域永不自动答它（`src/agent-host/codex/approvals.ts:265-299`）。

Codex 的问题分阻塞与非阻塞两种：`item/tool/requestUserInput` 生成阻塞问题卡（`src/agent-host/codex/approvals.ts:310-370`）；`request_user_input_async` 生成 `nonBlocking` 问题卡，Codex 不等答案，driver 把用户答案以 `approval: true, now: true` 的消息 steer 进运行中的轮次，或在没有轮次时作为新轮次发出（`src/agent-host/codex/connection.ts:1176-1191`，卡片构造 `src/agent-host/codex/approvals.ts:383-448`）。Codex 的 plan 提案同样是 `nonBlocking`（`src/agent-host/codex/connection.ts:1276-1323`）。

## command-safety：命令判定规则

`src/agent-host/command-safety.ts` 回答一个问题：这条命令是否属于"永不默认放行"的一类——删除、改权限、停进程/停机，或运行文本未显示的东西。立场写在文件头：无法确信可读的输入一律判不安全，因为错判"安全"会把规则持久化，错判"不安全"只让用户多点一次允许（`src/agent-host/command-safety.ts:1-4`）。三种导出：`unsafeCommand`（整条命令）、`unsafeCommandPrefix`（形如 `pnpm dev:*` 的前缀规则）、`unsafeArgvPrefix`（exec policy 的 argv 前缀规则，要求每个词都是无 shell 元字符的普通词）（`src/agent-host/command-safety.ts:84-102`）。

解析层 `commandSteps`（`src/agent-host/command-safety.ts:17-82`）按 `&&`、`||`、`;`、`|` 切步、按 POSIX 或 PowerShell 引号规则去引号；任何它不能完全理解的东西返回 null 即判不安全：变量/命令展开（`$`、反引号、`!`）、子 shell 与分组、重定向与 glob、后台 `&`、行中断、未闭合引号、控制字符，以及语法字符集合 SYNTAX（`src/agent-host/command-safety.ts:10`）。

判定层 `unsafeStep`（`src/agent-host/command-safety.ts:122-130`）先跳过变量赋值：只有传值型变量进了白名单（`PLAIN_VARIABLE`，`src/agent-host/command-safety.ts:115-116`，如 CI/NODE_ENV/PORT/LANG 等），PATH、HOME、LD_PRELOAD、GIT_*、NODE_OPTIONS 之类能改变命令加载或执行对象的赋值直接判不安全。

首词判定（`unsafeArgs`，`src/agent-host/command-safety.ts:354-396`）按词表分派：

- DESTRUCTIVE（`src/agent-host/command-safety.ts:132-192`）：rm/dd/mkfs/diskutil 到 chmod/chown、sudo、kill/shutdown 及其 PowerShell 对应物。
- OPAQUE（`src/agent-host/command-safety.ts:195-273`）：无法判定其运行对象的命令——eval/exec/source、ssh、strace/gdb、flock/parallel、shell 选项类（export/alias/set），到 PowerShell 的 iex/start-process。
- SHELLS/SCRIPTS/PYTHON（`src/agent-host/command-safety.ts:275-307`）走解释器规则 `unsafeInterpreter`（`src/agent-host/command-safety.ts:402-410`）：只有第一个参数是脚本文件名才安全（`-m` 后的模块名对 Python 同理），任何选项开头、URL 形态或 `/dev|/proc` 路径都不安全；`--version` 单独放行。
- WRAPPERS（`src/agent-host/command-safety.ts:309-320`）按各自认识的选项剥壳后递归检查内层命令（`unwrap`，`src/agent-host/command-safety.ts:413-454`）；`xargs` 因会把输入并进命令词而按 open 前缀处理（`src/agent-host/command-safety.ts:366-367`，`xargsCommand` 457-501，`-I` 直接判不安全）。
- 包管理器表（`src/agent-host/command-safety.ts:323-330`）：npm exec/x/explore、pnpm/yarn exec/dlx、uv/pipx/poetry run 按包名递归（`unsafePackageManager`，`src/agent-host/command-safety.ts:525-542`）；pnpm/yarn 的其他子命令会作为二进制或 PATH 命令运行，同样递归判定；`npx/pnpx/bunx/uvx` 剥掉版本号后递归（`unsafeRunner`，`src/agent-host/command-safety.ts:517-523`）；bun/deno 各有专门规则（`src/agent-host/command-safety.ts:544-565`）。
- 特判命令：git（`unsafeGit`，`src/agent-host/command-safety.ts:637-678`）——全局选项只放行白名单（`-c` 可定义 alias/pager/fsmonitor 故不放行，638-643）；子命令只有只读或只追加类（GIT_OPEN，584-616，含 `add`/`commit`）安全，`--force` 类旗标拒绝（617,647），fetch/ls-remote 的 `--upload-pack`、grep 的 `--open-files-in-pager`、branch/tag/remote/stash/worktree 的非常规形态全部拒绝；find 看 FIND_ACTIONS（`-delete/-exec/...`，336-346）；rsync 看 `--del/--remove-*/--rsh` 等；tar 看 `-I/-F/--use-compress-program/--to-command/--remove-files`（`unsafeTar`，507-514）；awk 看是否含 `system/getline/|/>`（379-383）。

消费方共两处：Claude 的规则建议过滤（`src/agent-host/claude/permissions.ts:62-63`）与 Codex 的命令审批选项（`src/agent-host/codex/approvals.ts:88,139`）。

## Computer use 的应用与操作审批

Computer use 的策略面在 `src/agent-host/computer/policy.ts`，按"driver 报告的进程身份"匹配而非 agent 声称的名字（文件头 1-4）。应用身份 `appIdentity`（`src/agent-host/computer/policy.ts:29-37`）：macOS 取 bundle id、其余平台取可执行文件名，都没有才退回小写应用名。四类永不触碰的应用各有一份身份表与应用名表：password_manager、system、terminal、browser（`IDS` 40-152、`NAMES` 155-208，覆盖 macOS/Windows/Linux 三平台的常见品名）；Kettu 自身进程按 pid 与身份集合（`SelfApp`）屏蔽（`blockedApp`，`src/agent-host/computer/policy.ts:219-227`）。屏蔽由 service 在每次调用时执行：`run` 的顺序是 turn 资格 → blocked 应用 → 拒绝的快捷键 → 拒绝的菜单项 → 首用审批 → 用户接管等待（`src/agent-host/computer/service.ts:403-475`）。`computer_list_apps` 也把屏蔽应用标为 `not available`（`src/agent-host/computer/service.ts:848-865`）。

操作层面的硬拒绝：会退出应用、注销、锁屏、强制退出、清空废纸篓的快捷键（macOS 一组、Win/Linux 一组，`src/agent-host/computer/policy.ts:253-270`，规范化后匹配 `refusedShortcut` 288-290）；同样语义的菜单项文本（含中文条目"退出/关机/清倒废纸篓"等，`REFUSED_MENU` 292-312，`refusedMenuItem` 315-323）。

首次使用某应用要用户批准（`approve`，`src/agent-host/computer/service.ts:764-779`）：设置里 `allowedApps` 全局放行；会话内 `granted`/`denied` 记忆本次会话的答案；否则发卡等待，`COMPUTER_APP_WAIT_MS` 120 秒超时（`src/shared/computer-use.ts:72`，计时 `src/agent-host/computer/service.ts:781-789`）；答 `always` 经宿主写回设置（`host:computer-app-allow`，`src/agent-host/host.ts:714-716`）。线程侧的 `computer_app` 卡与应答见下节。运行中的上界：用户接管应用时调用最多等 `CONTROL_WAIT_MS` 45 秒（`src/shared/control.ts:66`，用于 `src/agent-host/computer/service.ts:450`）；对计算机的持有空闲 2 分钟自动释放（`HOLD_IDLE_MS`，`src/agent-host/computer/service.ts:41`）；setup（开关关闭或 macOS 辅助/录屏权限缺失）等 5 分钟、每 1.5 秒轮询（`COMPUTER_SETUP_WAIT_MS`/`COMPUTER_SETUP_POLL_MS`，`src/shared/computer-use.ts:85-87`）。资格门槛：只有用户从本机桌面窗口发出的轮次才允许使用 computer use（`computerRefusal`，`src/agent-host/sessions.ts:2255-2265`；接线 `src/agent-host/computer/service.ts:412-413`）。macOS 系统权限的申请动作（accessibility/screen-recording）走 `computer:request-permission` IPC（`src/main/ipc.ts:955-960`），属 OS 授权而非审批策略。

## 设备、应用与新站点的卡片审批

非工具类的用户决定不进 PendingRequest，而是"线程卡片 + attention + awaiting_permission + 首答有效 + 重复应答 ALREADY_ANSWERED + 超时落 timeout"的统一模式，各自挂在会话的专用映射上（origins/apps/setups，`src/agent-host/sessions.ts:640-648`）。设备工具 `device_*` 在会话首用某设备时走此流程：`access` 先查全局允许表（`state/device-access.json`，`DeviceAccessStore`，条目上限 500、id 格式受限，`src/agent-host/devices/access.ts:12-66`）与会话内允许集合，都没有才发卡（`src/agent-host/devices/tools.ts:508-541`）；`DEVICE_ACCESS_WAIT_MS` 120 秒（`src/shared/device-agent.ts:92`），`always` 写入全局允许表。线程侧 `deviceAccessAsked` 落 `device_access` 卡并带 `expiresAt`（`src/agent-host/sessions.ts:1864-1907`），`answerDeviceAccess` 首答有效（`src/agent-host/sessions.ts:1909-1927`），撤回会话级允许由 `devices.revokeAccess` 落 `revoked` 标记（`src/agent-host/sessions.ts:1929-1946`）。设备调用的执行兜底超时是 `DEVICE_CALL_TIMEOUT_MS` 240 秒 + 5 秒（`src/agent-host/devices/tools.ts:543-555`，常量 `src/shared/device-agent.ts:90`）。

应用首用卡（computer use）：service 的 ask 经宿主接线落 `computer_app` 卡（`src/agent-host/host.ts:714-716`，`computerAppAsked` `src/agent-host/sessions.ts:2278-2302`）；窗口或设备应答先过 `answerComputerApp`（首答有效、重复抛 ALREADY_ANSWERED，`src/agent-host/sessions.ts:2342-2361`），宿主再把它送回 service 的等待（`src/agent-host/host.ts:3027-3033`）。浏览器新站点卡：agent 的页面要打开新 origin 时落 `browser_origin` 卡（`browserOriginAsked`，`src/agent-host/sessions.ts:1786-1812`），`ORIGIN_WAIT_MS` 120 秒（`src/shared/browser.ts:37`），`browserOriginSettled` 落决策并标注谁答的（`src/agent-host/sessions.ts:1820-1860`），`answerOrigin` 提供同样的首答/重复校验（`src/agent-host/sessions.ts:2229-2249`）；决策从窗口经 `browser:answer-origin` IPC 进入（`src/main/ipc.ts:951-953`）。会话终结时 `clearPermissions` 把所有未决卡统一落 `timeout`（`src/agent-host/sessions.ts:9020-9057`）。同类卡片还有 MCP 服务器声明、项目 hooks、记忆写入、问题报告与市场发布（`src/shared/agent-host.ts:1605-1639` 的应答方法族：`devices.answerAccess`、`computer.answerApp`、`sessions.answerProjectMcp/Hooks/Report/Memory`），机制相同，本文不展开。

## main 与 agent-host 之间的附件授权（grant）

renderer 无权直接把文件路径交给 agent：拖入或粘贴的路径经 main 的 `grantPaths` 换成 grant 列表，随 `host:grant` 发给 agent-host；host 把 grant 交给附件存储后立即回 `host:granted`，main 才向 renderer 返回（`src/agent-host/host.ts:1878-1883`）。main 侧 `GrantRequests` 为每个请求设 5 秒超时（`GRANT_TIMEOUT_MS`，`src/main/agent-host.ts:153,347-350`），宿主应答、超时或宿主进程消失都会结算等待（`src/main/grant-requests.ts:5-39`，`failAll` 在宿主下线时拒绝全部在途 grant）。

## main 进程的 IPC sender 校验

`handle()`/`on()` 是所有 IPC handler 的唯一入口（`src/main/ipc.ts:184-213`），每个调用先过两道门：

- `isTrusted`（`src/main/ipc.ts:133-144`）：senderFrame 必须是主帧、sender 不是两个 overlay、帧 URL 是应用自己的页面（`isRendererUrl`，仅 `index`/`tray`，`src/main/renderer.ts:53-56`）、frame guard 未 revoke、且属于一个 BrowserWindow。
- `mayUse`（`src/main/ipc.ts:175-182`）：overlay 页一律拒绝（各自只经自己的 preload 通道通信并自校验）；菜单栏 panel 页只允许 `PANEL_CHANNELS` 列出的 8 个频道（`src/main/ipc.ts:160-169`）。panel 归属由窗口判定，因为页面可用 `history.pushState` 改 URL。

帧未提交时调用被推迟到全部帧 commit 后再判定，且保持来电顺序（`whenSettled`，`src/main/ipc.ts:150-156`，依赖 frame guard 的 `framesSettled`，`src/main/subframes.ts:156-160`）。参数一律按不可信输入集中校验，校验函数有长度上限与格式约束：会话 id 1-256 字符（`src/main/ipc.ts:224-235`）、tab id 必须是 main 发放的 `t<数字>`（238-243）、浏览器 URL 仅 http/https 且 ≤8192 字符（266-280）、路径必须绝对且无 NUL（371-378）等。契约类型集中在 `IpcInvokeContract`/`IpcSendContract`（`src/shared/ipc.ts:216,506,559`），renderer 只经 sandboxed preload 的 `contextBridge.exposeInMainWorld('kettu', api)` 拿到窄化方法（`src/preload/index.ts:1,397`）。

frame guard（`watchSubframes`，`src/main/subframes.ts:54-143`）是 sender 校验的另一半：应用页面自己不创建子帧，任何子帧只允许是它用 `artifact:open` 打开的 artifact origin——新分支帧 5 秒内未提交首文档即 revoke（`COMMIT_TIMEOUT_MS`，`src/main/subframes.ts:7`，计时 94-106），帧中帧即 revoke（115），提交到非本页打开的 artifact origin 即 revoke（130-132）；主帧重新加载且无子帧时恢复信任（137-141）。revoke 后 `isRevoked` 为 true，IPC 与 web permission 同时拒绝该窗口，三个宿主进程的端口一并撤回（`src/main/index.ts:1021-1032`）。

## Electron 权限面：web permissions、CSP、导航与请求封锁

web permission 只有一张白名单：`clipboard-read`、`clipboard-sanitized-write`、`local-fonts`，且仅主帧、仅应用自己的页面（`src/main/permissions.ts:6-10,27-36`）；computer use 持有期间额外放行无摄像头/麦克风的 `media`（屏幕捕获）请求（`src/main/permissions.ts:35`）。`restrictPermissions`（`src/main/permissions.ts:44-75`）同时装 request 与 check 两个 handler，frame guard 不信任的帧（revoked 或 pending）什么都拿不到；USB/HID/串口设备经 `setDevicePermissionHandler` 永远拒绝（73-74）。装配在 `src/main/index.ts:188-192`（own-url 判定为 `index` 页，frame 判定复用 `isRevoked || hasPendingFrame`，capturing 来自当前 computer hold）。屏幕捕获内容由 main 决定：`setDisplayMediaRequestHandler` 只把持有会话正在用的那个窗口给主帧 own 页（`src/main/computer-use.ts:119-149`）。

CSP：应用三页各带 meta CSP——主窗口允许 `frame-src kettu-artifact:` 与 `img-src kettu-media:`（`src/renderer/index.html:7-9`），tray 与 computer-overlay 更紧（`src/renderer/tray.html:7-9`、`src/renderer/computer-overlay.html:7-9`）；AGENTS.md 规定不得无理由放宽，并要求 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`（`AGENTS.md:104-110`；主窗口 webPreferences 实况 `src/main/window.ts:243-249`）。

导航与新窗口：主窗口 `setWindowOpenHandler` 一律 deny，仅当 `mayOpenWindow`（目标不是 artifact URL、聚焦帧不在 artifact 内）时允许外开系统浏览器（`src/main/window.ts:265-268`，判定 `src/main/artifacts/guards.ts:186-188`）；`will-navigate` 只放行 index 页，其余转系统浏览器（`src/main/window.ts:270-274`）。

请求过滤共用一个汇聚点 `refuseRequests`（`src/main/request-filter.ts:11-22`；Electron 每个 session 只有一个 `onBeforeRequest`，后设覆盖前设，故全部取消型规则聚合于此）。三个使用方：

- 浏览器分区策略（`BrowserPolicy.install`，`src/main/browser/policy.ts:91-103`）：所有 web permission 拒绝、下载阻止、UA 去 Electron 标识（72-74）、请求取消——`file:`、`kettu-*` scheme 与本机 artifacts 服务端口不可达（`isForbiddenRequest`，`src/main/browser/policy.ts:8-21`）。顶层导航仅 http(s) 与空文档（`isAllowedNavigation`，24-26），`file:/javascript:/data:` 等 scheme 永不在顶层打开（`isNeverOpened`，56-69）。本地开发主机（localhost/127.0.0.1/`*.localhost`/`*.test`）免审批直接放行（`isLocalHost`，39-48）——这是浏览器面唯一的免卡策略。
- artifact 请求过滤（`filterArtifactRequests`，`src/main/artifacts/guards.ts:48-56`）：artifact 页只能请求自己 origin、`data:`、`blob:` 与固定 CDN 列表；声明了外出读取能力的 strict artifact 连 CDN 也没有（判定 `mayRequest`，`src/main/artifacts/policy.ts:50-68`，CDN 表 `src/shared/artifact-policy.ts:8-16`）。
- 媒体协议（`src/main/media.ts:184-191`）：`kettu-media:` 资源只有应用自己页面的帧可取。

artifact 页自身的纵深：响应头带 per-origin CSP（`artifactHeaders`，`src/main/artifacts/policy.ts:36-45`；策略文本 `src/shared/artifact-policy.ts:18-40`，strict 版去掉全部 CDN）与全禁强力特性的 Permissions-Policy（`src/shared/artifact-policy.ts:47-65`）；窗口代理把流量固定到黑洞端口、仅 CDN 与 loopback 直连，WebRTC 连接因此无法绕过请求过滤（`WINDOW_PROXY`，`src/main/artifacts/policy.ts:25-33`）。`kettu-artifact` 是注册为 standard/secure/supportFetchAPI 的 privileged scheme（`src/main/artifacts/protocol.ts:43-46`），每个 artifact 的 origin 是其 id 的 SHA-256 前 26 位十六进制（`src/main/artifacts/origins.ts:13-15`，校验 23-29）。`guardArtifactFrames`（`src/main/artifacts/guards.ts:116-183`）在页面策略之外补第二道：子帧导航目的地只许自己 origin 与继承该 origin 的空文档（`will-frame-navigate` preventDefault，120-125；`mayNavigate` 63-66），漏网的 http(s) 导航作为 `ArtifactBlockedEvent` 报给页面让用户确认（127-139），应用快捷键经 `before-input-event` 转发主进程（141-147），并 1 秒轮询捕捉进程已停的 artifact 帧（`STOPPED_POLL_MS`，`src/main/artifacts/guards.ts:11,149-179`）。

等待上界一览：PendingRequest 无宿主侧超时（随轮次/abort 撤销）；新站点/设备/应用首用卡各 120 秒；computer setup 卡 5 分钟；接管等待 45 秒；computer hold 空闲释放 2 分钟；附件 grant 握手 5 秒；frame commit 窗口 5 秒；artifact 停止检测轮询 1 秒；设备调用 240 秒。

[agents-security]: AGENTS.md#L100-L110
[connection-target]: src/agent-host/connection.ts#L65
