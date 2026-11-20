# Kettu 宿主进程架构与控制面

源码基线为 `f5fc36b7e820e79683c411b28f0f671fff3dd6a2`（2026-11-19）。Kettu 的进程模型是「一个控制进程 + 四个 utility host」：桌面形态下控制进程是 Electron main，四个宿主是 Electron utility process；daemon（`kettu run`）形态下控制进程是纯 Node CLI 进程，四个宿主由 `child_process.fork` 启动同一批宿主 bundle。main 只承担窗口、托盘、通知、浏览器页面和系统集成，agent 会话、终端、移动设备与远程访问分别跑在 agent host、terminal host、device host、remote host 四个宿主进程里，崩溃互不牵连。本文只写进程拓扑、通道协议、监督与接管，并深入终端宿主与日志诊断两个子系统；agent 协议适配归 agent-protocol-adapters.md，会话生命周期归 sessions-and-tasks.md，远程访问的配对与中继归 remote-access-and-daemon.md。

## 进程拓扑与启动顺序（桌面形态）

桌面形态的进程树：Electron main（`src/main/index.ts`）之下挂 renderer（多窗口页面）、三个常驻封装类持有的 utility process，以及按设置启停的 remote host utility process。

- main 在 `start()` 里按序构造 `TerminalHost`、`DeviceHost`、`AgentHost` 三个封装类（`src/main/index.ts:385-393`、`src/main/index.ts:426`），构造只建对象不 fork；`RemoteHost` 封装类随后构造（`src/main/index.ts:677`）。
- agent host 在 IPC 处理器注册完、主窗口创建前显式启动（`src/main/index.ts:1046`）；terminal host 与 device host 是惰性的——首个窗口或配对设备要端口、或 agent host 转来第一次终端/设备工具调用时才 fork（`src/main/terminal-host.ts:29-30`、`src/main/device-host.ts:22-25`、`src/main/terminal-host.ts:139-141`、`src/main/device-host.ts:105-107`）。
- remote host 由 `setEnabled` 驱动一个 reconcile 循环启停（`src/main/remote-host.ts:262-265`），远程访问关闭时进程不存在。它没有 `channel`，是四个宿主里唯一不接 renderer 页面的（`src/main/remote-host.ts:751-755` 无 channel 字段；`src/main/utility-host.ts:33-37` 注释写明无页面的宿主无 channel 与 connectMessage）。

每个 utility process 由 `UtilityHost` 类用 `utilityProcess.fork` 启动（`src/main/utility-host.ts:190-223`），stdio 为 pipe，宿主自己写日志文件、stdout/stderr 由 main 逐行转发（`src/main/utility-host.ts:325-344`）。fork 后 main 立即发 init 消息与可选的 startMessages，再等 ready 消息（`src/main/utility-host.ts:217-222`）；20 秒无 ready 即 kill（`src/main/utility-host.ts:54`）。

agent host 进程入口是 Electron 专用的 `src/agent-host/index.ts`（唯一用 Electron API 的文件，`src/agent-host/index.ts:1-2`）：从 `process.parentPort` 收控制消息，把每个 `host:connect` 随附的 MessagePort 包成 `PortChannel` 交给宿主核心（`src/agent-host/index.ts:15-44`）。宿主核心 `startAgentHost`（`src/agent-host/start.ts:42-44`）收 init 后创建 `AgentHost` 实例，内部再起 worker_threads（线程存储与用量统计，路径由 init 的 `threadWorkerPath`/`usageWorkerPath` 指明，`src/main/agent-host.ts:57-60`、`src/agent-host/start.ts:67-70`）。状态文件全部加载完成才回报 `host:ready`（`src/agent-host/host.ts:1260-1300`），随后清理上一任遗留的 agent 进程（`src/agent-host/host.ts:1301`）。

## daemon 形态：Node fork 同四宿主

`kettu run` 是与桌面 app 同一套宿主代码的无窗口形态，仅支持 macOS 与 Linux（`src/daemon/main.ts:58`）。CLI 进程调 `startDaemon`（`src/daemon/main.ts:563-570`），后者持有 `Hosts`，其下是四个 `ForkedHost`：agent、terminal、deviceHost、remote（`src/daemon/hosts.ts:157-161`），各自 fork 独立 bundle `agent-host.cjs`、`terminal-host.cjs`、`device-host.cjs`、`remote-host.cjs`（`src/daemon/hosts.ts:201-348`）。

`ForkedHost` 与 `UtilityHost` 是同一监督语义的两种实现：同样的七态状态机（`src/daemon/forked-host.ts:17-24` 对照 `src/main/utility-host.ts:16-23`）、同样的 20s ready / 6s stop / 2s kill 时序（`src/daemon/forked-host.ts:33`）、共用 `RestartPolicy`（`src/daemon/forked-host.ts:87`）。差异有三：用 `child_process.fork` 且 `detached: true` 独立成进程组，Ctrl+C 只落到 daemon（`src/daemon/forked-host.ts:213-221`）；IPC 断开（daemon 被杀）时宿主自行 shutdown（`src/agent-host/node-main.ts:45`、`src/terminal-host/node-main.ts:51`）；每个接端口的宿主占用一个私有 socket——Windows 命名管道、其余平台 mkdtemp 目录里的 Unix socket——路径在宿主重启间复用，客户端拿着旧路径仍能连上新进程（`src/daemon/forked-host.ts:1-4`、`src/daemon/forked-host.ts:196-199`、`src/shared/socket-port.ts:254-264`）。

daemon 的启动顺序与桌面不同：先起 agent host，其 ready 后才起 remote host；agent host 起不来则远程访问不启动（`src/daemon/hosts.ts:351-357`）。terminal host 与 device host 按需：设备请求终端时先 `ready()` 再回 socket 路径（`src/daemon/hosts.ts:829-855`），agent 的工具调用同样先拉起再转发（`src/daemon/hosts.ts:779-826`）。daemon 强制 `remote.enabled = true`——它存在的目的就是服务设备（`src/daemon/daemon.ts:309-311`）；宿主运行在用户的 Node.js 上而非 Electron 二进制，init 里 `nodeRuntime` 为纯 node（`src/daemon/hosts.ts:214` 对照桌面 `src/main/agent-host.ts:375` 的 `ELECTRON_RUN_AS_NODE`）。

## 宿主监督与重启策略

`UtilityHost`/`ForkedHost` 共享一套崩溃预算：`RestartPolicy` 从 0.5 秒起指数退避（上限 30 秒），进程 healthy 运行 60 秒后清零；120 秒窗口内崩溃满 5 次即放弃，宿主进入 `failed` 态等待用户显式重启（`src/main/restart-policy.ts:9-15`、`src/main/restart-policy.ts:32-42`、`src/main/utility-host.ts:287-304`、`src/main/utility-host.ts:100-107`）。放弃时 main 向所有页面广播带 `failed` 标记的 reset（`src/main/utility-host.ts:289-295`、`src/main/utility-host.ts:315-323`）。每次启停事件记入不超过 100 条的历史供诊断（`src/main/utility-host.ts:57`、`src/main/utility-host.ts:346-350`）。

优雅停机统一为三段：发 shutdown 消息、等 6 秒、kill 后再等 2 秒，非 Windows 平台最后补 SIGKILL（`src/main/utility-host.ts:54-56`、`src/main/utility-host.ts:152-188`）。退出顺序由 QuitFlow/daemon 编排：先停 remote host（让设备先听到下线原因），它停完才停 agent host；terminal 与 device host 并行（`src/main/index.ts:801-809`、`src/daemon/hosts.ts:889-895`）。agent host 收到 `host:shutdown` 后按序停 routines、会话、agent 进程，flush 全部状态文件，回报 `host:stopped` 后退出（`src/agent-host/start.ts:254-264`、`src/agent-host/host.ts:2296-2343`）。daemon 形态的宿主在 init 与 ready 之间还垫了一层：socket 监听成功后才把 init 交给宿主核心，保证「回报 ready 即有端口可连」（`src/agent-host/node-main.ts:23-37`、`src/terminal-host/node-main.ts:27-43`）。

## 控制面通道协议（host-control）

main（或 daemon）与宿主之间的全部消息集中在一对跨形态类型里，文件头注明两种载体：桌面走 `utilityProcess` 消息，Node 走 fork IPC（`src/shared/host-control.ts:1-2`）。五对类型各管一宿主：`MainToHost`/`HostToMain`（`src/shared/host-control.ts:85-193`、`src/shared/host-control.ts:269-363`）、terminal（`src/shared/host-control.ts:365-394`）、device（`src/shared/host-control.ts:396-425`）、remote（`src/shared/host-control.ts:432-681`）。

- `host:init` 是每个宿主的唯一构造消息，携带 userDataPath、版本、平台、nodeRuntime（供宿主 spawn 用户 Node 程序）、worker 与 session-router 的 bundle 路径、settings（`src/shared/host-control.ts:87-105`）。桌面另有 `host:connect`（窗口或设备，端口随 transfer list 走，`src/shared/host-control.ts:106-109`）。
- main 到宿主的其余消息是设置推送（`host:settings`）、密钥与账号推送、以及带 `requestId` 的请求-应答对（busy、report、grant、artifact 五类）；宿主到 main 的消息里，`host:attention`/`host:waiting`/`host:badge`/`host:busy-changed` 是面向用户状态的事件流，`host:agent-processes` 上报 agent 进程树根（供崩溃后接管，`src/shared/host-control.ts:277`、`src/shared/host-control.ts:241-245`），`host:browser-call`/`host:device-call`/`host:terminal-call`/`host:market-call`/`host:trash-call` 是宿主反向请求 main 代为执行的能力调用（`src/shared/host-control.ts:329-354`）。
- 协议两侧都做手写校验：main 的 `AgentHost.receive` 对每个应答先过类型守卫再分发（`src/main/agent-host.ts:737-963`）；daemon 侧对不认识或不适用的消息显式忽略（`src/daemon/hosts.ts:1043-1057`）。

renderer 与宿主之间另有一层端口 RPC 信封：`request{id, method, params}` 进、`response`/`error`/`event` 出（`src/shared/port-rpc.ts:29-41`），错误码 17 种，涵盖参数校验、设备权限分级（`forbidden`、`terminal_not_allowed`）与宿主重启（`host_restarted`）等（`src/shared/port-rpc.ts:4-21`）。宿主内的 `PortHub` 负责校验、分发与广播（`src/agent-host/rpc.ts:152-163`、`src/agent-host/rpc.ts:198-210`）。

## MessagePort 分发与 socket 传输

桌面形态下每个连宿主的页面拿一条独立 MessagePort：页面在 preload 里发 `<channel>:connect` IPC（`src/preload/ipc.ts:59-82`），main 转给封装类（`src/main/ipc.ts:975-977`）；`UtilityHost.handOff` 建 `MessageChannelMain`，port1 连同 `connectMessage(windowId)` 发给宿主，port2 经 `<channel>:port` 发给页面（`src/main/utility-host.ts:306-313`）。宿主崩溃或重启时所有客户端收到 `<channel>:reset`；页面尚未就绪的连接挂进 pending，ready 后统一补发端口（`src/main/utility-host.ts:110-130`、`src/main/utility-host.ts:242-244`）。窗口销毁或子框架被撤销时 main 主动 `revoke` 收回端口（`src/main/utility-host.ts:132-136`、`src/main/index.ts:1021-1027`）。

preload 的 `PortClient` 生活在隔离世界、不把裸端口交给页面（`src/preload/port-client.ts:1-2`）：请求排队、按方法限时、reset 后丢弃在途请求并转入 `reconnecting` 重新要端口，`failed` 时直接拒绝新请求（`src/preload/port-client.ts:71-84`、`src/preload/port-client.ts:174-188`）。连接状态四态：`connected`/`reconnecting`/`resuming`/`failed`（`src/shared/port-rpc.ts:36-41`）。

daemon 形态没有 MessagePort，传输换成 socket 上的帧协议：每条消息 4 字节大端长度加 JSON；含 ArrayBuffer 的消息把长度最高位置 1，正文改为「JSON（缓冲区置 null 并附路径表）+ 逐个长度加字节」，由接收端按路径还原（`src/shared/socket-port.ts:1-5`、`src/shared/socket-port.ts:51-68`、`src/shared/socket-port.ts:77-123`）。单消息上限 256 MB（`src/shared/socket-port.ts:15`）。`PortChannel`/`ControlChannel` 两个接口把这两种载体抽象成同一形状（`src/shared/port-channel.ts:5-17`），宿主核心代码不感知载体；Node 形态下设备连接先过 `identifyPort` 识别是否合法的 `host:connect` 再交宿主（`src/agent-host/node-main.ts:35-37`）。remote host 拿其他宿主的端口靠向 main 请求-应答：`remote-host:open-port`/`open-terminal-port`/`open-device-port`/`open-host-port` 四种请求，桌面形态回传 MessagePort，Node 形态回传对端 socket 路径（`remote-host:terminal-socket`/`device-socket`，`src/shared/host-control.ts:487-491`；请求端见 `src/remote-host/index.ts:31-68`；daemon 应答见 `src/daemon/hosts.ts:919-931`）。

## 控制面职责分布

main 与 daemon 是宿主的「外置器官」：宿主进程内不做任何系统级或账号级 I/O，需要时反向请求。

- main 侧 `AgentHost` 封装（`src/main/agent-host.ts:337-338`）持全部在途请求的等待表，宿主一死即全部以失败结算，并清空媒体授权、service port、托盘徽标等派生状态（`src/main/agent-host.ts:1009-1034`）。
- 宿主反向调用按能力分流：browser 调用由 main 的 BrowserTools 在会话页面上执行（`src/main/agent-host.ts:966-1007`）；terminal/device 调用转发到对应宿主（`src/main/index.ts:467`、`src/main/index.ts:503-511`）；trash 调用只有 main 能做（`src/main/agent-host.ts:75-87`）；market 调用带账号访问令牌执行（`src/main/agent-host.ts:495-502`）。
- daemon 侧 `Hosts` 以同构方式响应同一协议，但把无窗口形态做不到的显式降级：browser 调用直接回 `unavailable`、trash 调用回「本机无可用回收站」（`src/daemon/hosts.ts:53`、`src/daemon/hosts.ts:1009-1022`）；terminal/device 调用由 daemon 中转，应答以 `terminal-result`/`device-result` 回灌 agent host（`src/daemon/hosts.ts:255-311`、`src/daemon/hosts.ts:779-826`）；attention/waiting/seen 转投 remote host 以驱动设备通知（`src/daemon/hosts.ts:1023-1037`）。
- 两侧都在 agent host 死后接管其进程树：宿主平时经 `host:agent-processes` 上报 agent 进程根，非清洁退出时 main/daemon 用 `stopTrees` 按 SIGTERM→2 秒→SIGKILL 清理遗留树（`src/main/agent-host.ts:1035-1049`、`src/daemon/hosts.ts:1063-1083`、`src/daemon/hosts.ts:62-63`）。

## 终端宿主

终端宿主（`src/terminal-host/`，15 个文件 2389 行）持有全部 PTY：用户的终端标签与 agent 的 `terminal_*` 调用落在同一批终端对象上，端口归组按项目的 canonical 路径（Windows 不分大小写，`src/terminal-host/projects.ts:10-13`），方法参数先过 `validate.ts` 的手写校验（`src/terminal-host/validate.ts:80`），shell 按平台与设置解析（`resolveShell`，`src/terminal-host/shell.ts:37`）。宿主的进程形态、惰性启动与 daemon 侧 `host:terminal-call` 转发见前文各节，此节写宿主内部的机制。

- 输出分发统一批处理：PTY 数据积攒进 pending，5ms 一拍 flush（`TERMINAL_FLOW.batchMs`，`src/shared/terminal-host.ts:115-123`），一拍内同时喂回放缓冲、流扫描器与全部窗口/设备端口（`src/terminal-host/terminals.ts:693-716`）。`OutputScanner` 只从流里读两样：程序以 OSC 0/2 设置的窗口标题与 shell 是否开启 bracketed paste（DECSET 2004）（`src/terminal-host/output-scanner.ts:1-9`）；标题在 Windows 上替代前台进程名（`src/terminal-host/terminals.ts:767-768`），bracketed paste 决定 agent 的命令能否整段插入（`src/terminal-host/terminals.ts:796-804`）。`ReplayBuffer` 保留每终端输出的最后 1 MiB 并对齐行首（`src/terminal-host/replay.ts:8-35`）：窗口或设备端口接上即拿快照整屏回填，reload 后恢复现场（`src/terminal-host/terminals.ts:307-313`、`src/terminal-host/terminals.ts:566`）。
- 流控照搬 VS Code pty host（MIT）的高低水位：按端口计未确认字符，任一端口落后超过高水位 100_000 即暂停 PTY，全部端口回到低水位 5_000 以内才恢复，输出永不跑赢最慢的窗口；端口消失即不再拖住 PTY（`src/terminal-host/flow.ts:5-9`、`src/shared/terminal-host.ts:117-119`；确认 `ack` 在 `src/terminal-host/terminals.ts:559-561`，端口移除在 `:611`，发送计数在 `:709`）。
- 口令等待检测：输出停止 300ms（`PASSWORD_CHECK_MS`，`src/terminal-host/terminals.ts:99`）后 `checkPassword` 只查光标所在的完整提示行（`src/terminal-host/terminals.ts:737-755`）。Windows 没有 tty mode，退化为按提示词匹配——password/passphrase/密码/口令后接冒号结尾（`src/terminal-host/password.ts:28-33`）；其余平台对 PTY 设备跑 `stty -a`（macOS `-f`、Linux `-F`，`src/terminal-host/password.ts:36-53`），echo 关而 canonical input 开即口令等待——sudo/ssh/git 读口令时正是这个组合，iTerm2 同法判定（`src/terminal-host/password.ts:1-4`、`src/terminal-host/password.ts:24-26`）。新输出立即清除等待标记，静默后重查（`src/terminal-host/terminals.ts:721-735`）。
- agent 工具面是 5 个 `terminal_*` 工具：`terminal_run/read/wait/input/stop`（`TERMINAL_TOOL_NAMES`，`src/shared/terminal-agent.ts:7-14`；声明与参数校验在 `src/agent-host/terminals/tools.ts:1-4`、`src/agent-host/terminals/tools.ts:40`——"用户看得见、可接管"），登记在 Kettu MCP 服务的 terminal 组（`src/agent-host/artifacts/service.ts:102`、`src/agent-host/artifacts/service.ts:117`），调用经 `host:terminal-call` 到终端宿主（`src/agent-host/host.ts:2225-2234`、`src/shared/host-control.ts:347`）。`terminal_wait` 按 exited/password/ended/idle/quiet/timeout 六种原因返回（`src/terminal-host/terminals.ts:459-495`；上限 `TERMINAL_WAIT_MS` 40s、静默判定 3s，`src/shared/terminal-agent.ts:81-83`）；会话自有终端的调用在口令等待期间同步等待，到 `CONTROL_WAIT_MS` 截止仍等则回答 `password`（`src/terminal-host/terminals.ts:504-514`）——口令只有用户能敲。
- 终端是 `SurfaceControls` 接管模型的第四个消费者（`src/terminal-host/terminals.ts:2`、`src/terminal-host/terminals.ts:169-173`，模型定义 `src/shared/control.ts:126`）：agent turn 使用终端期间，用户的键入只有 Ctrl+C 放行，程序等待口令时除外——那时只放行口令字符（`src/terminal-host/terminals.ts:315-322`）；Take over 经 `controls.takeOver`（`src/terminal-host/terminals.ts:324-328`）。用户对回复里 shell 代码块的 Run 也落在同一批终端：开一个从回复启动、归用户日常输入的终端（`src/shared/terminal-agent.ts:23-30`）。
- UI 面在 `src/renderer/src/features/terminal/`（9 个文件约 1600 行）：面板的标签、分栏与重命名（`terminal-panel.tsx`）、xterm 视图与本地字体（`src/renderer/src/features/terminal/terminal-view.tsx:164`、`xterm-registry.ts`、`local-fonts.ts`、`font-stack.ts`）、归属条 `OwnerBar`（agent 标记、启动说明与 Stop，`src/renderer/src/features/terminal/terminal-owner.tsx:29-32`）、放行键判定（修饰键、Ctrl+C 与 macOS Cmd 放行，其余被扣，`src/renderer/src/features/terminal/held-keys.ts:13-27`）。

## 崩溃接管链路（prepared-sessions.json 与 agent-processes.json）

接管有两条独立链路，分别针对「agent 侧遗留会话」与「遗留 agent 进程」。

prepared-sessions.json 针对会话。为「新会话」预先打开的 agent 会话（prepared session）在打开与关闭的瞬间同步写盘：`PreparedRecord{agentId, acpSessionId, cwd}` 存入 `state/prepared-sessions.json`（`src/agent-host/prepared.ts:13-17`、`src/agent-host/prepared.ts:36-45`）。写入点是 `runPrepare` 里 `newSession` 成功后的 `prepared.add`（`src/agent-host/sessions.ts:4597-4618`）；移除点是用户采纳、放弃或会话被拆下时的 `prepared.remove`（`src/agent-host/sessions.ts:4683-4705`）。新宿主启动时 `PreparedRecords.load` 读入前任遗留（`src/agent-host/host.ts:1278`、`src/agent-host/prepared.ts:58-61`），之后每个 agent 首次被使用时经 `takeLeftovers` 领取其遗留并逐条 `removeUnlisted`——在不开会话的情况下让 agent 自己删掉这些会话（`src/agent-host/sessions.ts:4601`、`src/agent-host/sessions.ts:4707-4713`、`src/agent-host/prepared.ts:84-89` 每个 agent 只发一次）。优雅停机时该文件随全量 flush 落盘（`src/agent-host/host.ts:2327`）。

agent-processes.json 针对进程。宿主 spawn 的每个 agent 进程根记录到 `state/agent-processes.json`，直到确认死亡才移除；宿主或整个应用崩溃、退出未等待时，下一任宿主读出并补杀（`src/agent-host/agent-trees.ts:1-3`、`src/agent-host/storage.ts:1315-1317`、`src/agent-host/agent-trees.ts:153`）。这条链在宿主侧是 `stopLeftovers`（ready 后执行，`src/agent-host/host.ts:1301`），在控制面侧是前节的 `host:agent-processes` + `stopTrees`。两条链路合起来保证：宿主任意时刻死亡，agent 进程与会话状态都不会成为孤儿——前者由控制面补杀，后者由下一任宿主向 agent 声明作废。

renderer 侧的接管体验由 reset 事件补齐：宿主重启后页面收到 `<channel>:reset`，PortClient 弃端口、在途请求以 `host_restarted` 拒绝、转入 reconnecting 重新领端口后整页状态重读（`src/preload/port-client.ts:174-188`、`src/shared/port-rpc.ts:36-39`）。

## 宿主日志与诊断

每个进程一份日志：main、四个宿主与 daemon 都经 `openProcessLog` 打开各自「一行一条 JSON 记录」的轮转日志文件，先脱敏再落盘，日志文件打开前的记录缓存待补写（`src/shared/log/process-log.ts:1-4`、`src/shared/log/process-log.ts:80`）。轮转按大小切 `name.log`、`name.1.log`…`name.<files-1>.log`，写入缓冲、退出时 `flushSync`（`src/shared/log/rotating-file.ts:1-2`）。脱敏器覆盖 Kettu 已知值、常见密钥形态与用户主目录路径，短于 8 字符的值不按值脱敏（`src/shared/log/redact.ts:1-7`）；运行中可动态增删脱敏值（`src/shared/log/process-log.ts:166-176`）。

- 请求日志把一次客户端调用缩成动作记录：方法名加参数里的 id、枚举与数字，文本一律只记长度；名字命中 key/token/secret/passw/credential 的参数值记为 omitted；超过 250ms 的慢应答与超过 64KiB 的大应答单独标记（`src/shared/log/requests.ts:1-3`、`src/shared/log/requests.ts:37`、`src/shared/log/requests.ts:89-91`、`src/shared/log/requests.ts:118-121`）。
- 调试模式给每个进程开 inspector：宿主在 init 环境带 `KETTU_INSPECT=1` 时自开 inspector 并回报地址，随后删掉该环境变量，避免被 agent 与 shell 继承（`src/shared/log/debug-inspector.ts:12`、`src/shared/log/debug-inspector.ts:38-47`）；调试运行把各 inspector 端口写进日志目录的 ports 文件，运行结束即删（`src/shared/log/debug-inspector.ts:61-83`）。
- main 侧收口在 `src/main/app-log.ts`（214 行）：启动最早打开 main 日志（`--verbose`/debug 直接 debug 级），崩溃转储只留本机、不上传（`src/main/app-log.ts:38-62`）；页面进程与子进程异常退出记入日志（`src/main/app-log.ts:98-112`）；自身页面的 console 警告与错误转写日志（`src/main/app-log.ts:126-134`）。
- 详细记录（verbose）是带时限的开关：`applyVerbose` 按设置的 `verboseUntil` 切级别与 verbose 记录、到点自动过期，并把变化推给 agent host（`src/main/app-log.ts:172-200`、`src/main/index.ts:913-917`）；设置页的清除经 `diagnostics:clear-verbose` 删掉 `verbose-` 前缀文件（`src/main/app-log.ts:201-210`、`src/shared/ipc.ts:267`）。daemon 的 `kettu logs`/`kettu verbose`/`kettu report` 命令归 remote-access-and-daemon.md 的 daemon 命令面一节，此处不重复。
- 用户动作记录：窗口把用户做了什么以 `ActionReport` 报给 main——只有 id、计数与开关，绝无文本（`src/shared/ipc.ts:79-84`）；main 侧 `src/main/action-records.ts` 把它当不可信输入过滤：名字须是点分小写段、至多 8 个字段、单值至多 128 字符、一批至多 100 条（`src/main/action-records.ts:1-14`），通道为 `diagnostics:actions`（`src/shared/ipc.ts:566`）。
- 问题报告的 bundle 由 `src/shared/log/report-bundle.ts` 打包：必带事实、指定时间段的日志记录与用户勾选的附加物；打包时每个文本文件再过一遍脱敏，用户审阅的内容即离开本机的内容（`src/shared/log/report-bundle.ts:1-3`）。

## 单实例锁

桌面与 daemon 各有一把锁，都在「每数据目录」粒度。

- 桌面用 Electron 单实例锁：main 在设置 userData 路径之后、`app.whenReady` 之前调 `app.requestSingleInstanceLock(lockData())`，失败即退出（`src/main/index.ts:137-150`、`src/main/index.ts:1079-1087`）。锁的载荷携带 debug 标记（`src/main/debug-mode.ts:60-68`）；第二实例触发的 `second-instance` 事件里，运行中的实例按载荷决定弹「确认调试重启」还是唤起主窗口（`src/main/index.ts:170-175`）。
- daemon 用 control socket 作锁：`claimControlSocket` 先向 socket 发 `status` 探测，若有 daemon 应答（拿到 pid）则抛 `AlreadyRunning(pid)`；无应答但端口被占则不动它；否则删掉被杀 daemon 残留的 socket 文件再监听，`EADDRINUSE` 同样视为已运行（`src/daemon/daemon.ts:112-133`、`src/daemon/daemon.ts:286-288`）。socket 文件 chmod 0600（`src/daemon/daemon.ts:295`），stop 流程把释放 socket 放在最后，防止停机窗口内新 daemon 与旧宿主并存（`src/daemon/daemon.ts:590-594`）。
- 这两把锁同时是线程存储单写者的保证：每数据目录至多一个 agent host 进程（桌面由单实例锁约束，daemon 由 control socket 约束），SQLite 之外没有应用级锁文件。

## 宿主数量与资源上界

| 项                             | 值                                                                 | 出处                                                                                    |
| ------------------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| utility host 数量              | 桌面 4（agent/terminal/device/remote），daemon 同 4                | `src/main/index.ts:385-426`、`src/daemon/hosts.ts:157-161`                              |
| 常驻宿主                       | agent host（两端启动即起）；remote host（桌面随设置，daemon 恒起） | `src/main/index.ts:1046`、`src/daemon/hosts.ts:351-357`、`src/daemon/daemon.ts:309-311` |
| 惰性宿主                       | terminal/device host（首个端口或首次工具调用）                     | `src/main/terminal-host.ts:139-141`、`src/main/device-host.ts:105-107`                  |
| 重启退避                       | 0.5 s 起指数退避，上限 30 s；healthy 60 s 清零                     | `src/main/restart-policy.ts:9-15`                                                       |
| 崩溃预算                       | 120 s 窗口 5 次，超限进入 `failed` 等用户重启                      | `src/main/restart-policy.ts:13-15`、`src/main/utility-host.ts:289-295`                  |
| ready 超时                     | 20 s 无 ready 消息即 kill                                          | `src/main/utility-host.ts:54`                                                           |
| 停机时序                       | shutdown 消息后等 6 s，kill 后 grace 2 s                           | `src/main/utility-host.ts:55-56`                                                        |
| 遗留 agent 树清理              | SIGTERM 后 2 s 补 SIGKILL                                          | `src/main/agent-host.ts:150-151`                                                        |
| 宿主事件历史                   | 至多 100 条                                                        | `src/main/utility-host.ts:57`                                                           |
| socket 单消息上限              | 256 MB                                                             | `src/shared/socket-port.ts:15`                                                          |
| 单个配对设备的端口并发         | 至多 8 个在途请求、256 个排队，超出按 `busy` 拒绝                  | `src/agent-host/rpc.ts:53-56`                                                           |
| 配对设备 / 已知主机 / 活动事件 | 1000 / 100 / 500                                                   | `src/main/remote-host.ts:57-59`                                                         |

未设上界、随使用增长的量：每窗口一条 MessagePort（窗口数决定端口数）、`host:agent-processes` 列表长度（随 agent 进程数）、daemon 侧 socket 目录数量（每宿主一个，随惰性宿主启用数）。agent 进程数量本身无宿主侧上限声明。
