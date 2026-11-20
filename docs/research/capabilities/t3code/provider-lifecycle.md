# T3Code Provider 生命周期：安装、更新与账号授权

源码基线为 `D:/GitHub/T3Code` 的 `main` 提交 `6ef2c05410b43a06eea6493a0dc66c1c92f5592f`（2026-11-17）。本文覆盖 Provider 的可执行文件发现与解析、托管安装（managed installation）、按安装器所有权划分的更新决策与执行、各家账号授权流（Codex ChatGPT handoff、Antigravity profile 隔离、Claude/Codex HOME 布局）以及凭据存储模型。Driver 运行时行为与协议适配归 [provider-adapters.md](provider-adapters.md)，安装引导的桌面交互不在本文范围。

## 总体结构

生命周期职责分三层：

- **安装服务**（`apps/server/src/provider/`）：`CodexInstallation.ts` 与 `AntigravityInstallation.ts` 各自实现下载、校验、版本目录与指针管理；`providerInstallation.ts` 是面向 RPC 的门面，只放行 Codex（`setupMode: "managed"`）与 Antigravity 两类实例。
- **维护能力解析**（`packages/provider-core/src/server/maintenanceResolver.ts`）：以「谁安装了这份可执行文件」为核心，把解析出的路径与所有权证明翻译成 `ProviderMaintenanceCapabilities`——包含更新命令（`command`/`executable`/`args`/`lockKey`/`env`）、npm 包名、最新版本查询通道与 manual-only 降级信息（`packages/provider-core/src/server/maintenance.ts:4-31`）。
- **更新执行**（`apps/server/src/provider/providerMaintenanceRunner.ts`）：拿到 capabilities 后做兼容性检查、互斥排队、运行安装器命令并验证结果。

`ProviderInstallState` 的阶段为 `idle`/`downloading`/`extracting`/`verifying`/`succeeded`/`failed`/`cancelled`，其中前三个视为「运行中」（`apps/server/src/provider/CodexInstallation.ts:180-181`）。

## 可执行文件发现与版本读取

### 通用解析入口

`resolveProviderMaintenanceCapabilitiesEffect` 是所有 Driver 共用的入口：配置了非空 `binaryPath` 时，用实例环境（PATH/Path/path/PATHEXT，`packages/provider-core/src/server/maintenanceResolver.ts:57-64`）执行 `resolveCommandPath` 做 PATH 探测，再对结果做 `realPath` 解析符号链接，得到 `{ binaryPath, resolvedCommandPath, realCommandPath, env, platform }` 解析上下文；`binaryPath` 为空或解析失败时传 `null`，各 Driver 退化为 manual-only（`packages/provider-core/src/server/maintenanceResolver.ts:1242-1276`）。所有权判定同时看 `resolvedCommandPath`（保留 launcher 链接）与 `realCommandPath`（穿透到真实文件）。

子进程探测统一走 `runProbe`：10 秒超时、stdout 上限 256 KiB、stderr 排空防管道阻塞、非零退出码即丢弃输出（`packages/provider-core/src/server/maintenanceResolver.ts:39-41,391-432`）。解析结果按实例缓存 1 小时，`fresh: true` 强制失效重算（`packages/provider-core/src/server/maintenanceResolver.ts:45,1278-1289`）。

### Codex 的本地发现

Codex 托管模式的解析顺序是**本地优先、托管兜底**：`resolveLocal` 失败才走 `resolveManaged`（`apps/server/src/provider/CodexInstallation.ts:522-525`）。本地发现规则（`apps/server/src/provider/CodexInstallation.ts:476-521`）：

1. 在 Server 进程环境中 PATH 探测 `codex`；`realPath` 落在托管目录内的排除（视为托管安装）。
2. `hasCodeModeHost` 检查相邻的 `codex-code-mode-host`：名字是 `volta-shim`/`mise`/`aqua-proxy` 的 launcher 直接通过；Windows 上非 `.exe` 后缀或存在 `.bunx`/`.shim` 标记文件视为 launcher；POSIX 上 `#!` 开头视为脚本；否则要求同目录存在非空的 `codex-code-mode-host` 且带可执行位（`apps/server/src/provider/CodexInstallation.ts:434-474`）。
3. 以 `realPath:size:mtime:ino` 指纹缓存探测结果，避免重复拉起进程（`apps/server/src/provider/CodexInstallation.ts:475,494-516`）。
4. 版本读取运行 `codex --version` 并匹配 `^codex-cli (\d+\.\d+\.\d+)$`，再运行 `codex app-server --help` 确认可作为 app-server 启动，整体 5 秒超时；版本还须通过兼容性清单（`apps/server/src/provider/CodexInstallation.ts:500-518`）。

### Antigravity 的发现

Antigravity 的解析顺序是**自定义路径 > 托管指针 > PATH**（`apps/server/src/provider/AntigravityInstallation.ts:379-423`）：

- 自定义 `binaryPath` 展开 `~` 后逐 PATH 条目解析（`commandCandidates` 按条目解析，使缺少 harness 兄弟文件的条目能落到后续条目，`apps/server/src/provider/AntigravityInstallation.ts:356-377`）。
- 托管安装读 `active.json` 指针。
- PATH 上依次探测 `agy_acp_server`（原生双文件）与 `agy`（CLI）。

外部可执行文件须满足：真实文件且带可执行位；路径位于 `versions/<64位十六进制>` 目录内的重新按托管记录校验（`fromExternal`，`apps/server/src/provider/AntigravityInstallation.ts:311-346`）；`agy`/`antigravity` CLI（1.5.0+ 内嵌 harness，以 `agy acp` 提供 ACP）不需要 harness 兄弟文件，其余可执行文件必须与 `localharness_external` 同目录成对出现（`apps/server/src/provider/AntigravityInstallation.ts:163-174`）。

## 托管安装

### 门面与适用范围

`ProviderInstallation` 服务只接受 Codex 与 Antigravity 实例，其余 Driver 报「不支持托管安装」（`apps/server/src/provider/providerInstallation.ts:86-94`）。Codex 还要求 `setupMode === "managed"`（`apps/server/src/provider/providerInstallation.ts:109-115`）；`start` 与 `remove` 这两个 `managedOnly` 操作进一步要求实例未设置自定义 `binaryPath`（Codex 允许字面量 `"codex"`），否则提示清空路径后再托管（`apps/server/src/provider/providerInstallation.ts:116-123`）。`cancel` 与 `subscribe` 不受此限制。

安装过程独立于请求生命周期：`start` 返回带 `operationId` 的状态后，工作在服务 scope 内继续；Antigravity 安装成功后还会在后台触发该实例的模型刷新（`apps/server/src/provider/providerInstallation.ts:139-176`）。`subscribe`（客户端观察安装状态）时在后台触发一次 `checkForUpdate`，且受全局 `enableProviderUpdateChecks` 设置控制（`apps/server/src/provider/providerInstallation.ts:189-206`）。

`remove` 会把所有实例配置的 `binaryPath`（及其 PATH 解析结果）作为保护区传入，安装服务拒绝删除被自定义路径引用的托管目录（`apps/server/src/provider/providerInstallation.ts:208-241`；`apps/server/src/provider/CodexInstallation.ts:881-892`）。

### Codex 托管安装

- **安装位置**：`{serverBaseDir}/tools/codex/<version>/`，指针为 `tools/codex/active.json`，内容为 `{"version": "..."}`（`apps/server/src/provider/CodexInstallation.ts:199-200,289`）。
- **版本目录不可变**：目录内必须存在 `codex-package.json`（layoutVersion 1、version、target、entrypoint）与 `.install-complete.json`（version/target/sha256），两者均以 8 KiB 为记录大小上限（`apps/server/src/provider/CodexInstallation.ts:46-56,233-246`）。文件级校验要求 `bin/codex`、`bin/codex-code-mode-host`、`codex-path/rg` 存在、非空且（POSIX）带可执行位（`apps/server/src/provider/CodexInstallation.ts:262-277`）。
- **发布来源**：内置固定表（当前 0.166.0，覆盖 darwin/linux/win32 × x64/arm64 六个目标，附 SHA-256 与字节数，`apps/server/src/provider/CodexInstallation.ts:69-112`）；上游更新每小时查询 npm `@openai/codex/latest`，再到 GitHub release 的 `codex-package_SHA256SUMS` 取对应目标校验和，npm 版本还须通过兼容性清单才会被提供（`apps/server/src/provider/CodexInstallation.ts:40-41,326-351`）。
- **下载校验**：SHA-256 流式校验、大小与固定字节数一致（上游发布无字节数时上限 1 GiB）、45 分钟超时、进度按 250 ms 节流发布（`apps/server/src/provider/CodexInstallation.ts:42-43,637-679`）。
- **解包安全**：Windows 上通过 `cliArchiveTarCommand` 避免误用 MSYS tar；先 `tar -tzf`/`-tvzf` 列表检查——条目不超过 10000、仅普通文件与目录、拒绝反斜杠/绝对路径/`..`/盘符（`apps/server/src/provider/CodexInstallation.ts:689-707`）。
- **原子激活**：校验与验证通过后先写 `.install-complete.json`，把 runtime 目录 `rename` 为版本目录（Windows 上因 Defender 句柄残留重试 10 × 100 ms），随后在托管目录内的临时目录写新 `active.json` 并 `rename` 到位，激活段不可中断，失败时旧指针不受影响（`apps/server/src/provider/CodexInstallation.ts:583-613,721-735`）。
- **运行验证**：安装后运行 `codex --version` 核对版本字符串，90 秒超时（`apps/server/src/provider/CodexInstallation.ts:546-568`）。
- **运行租约**：`acquire` 在信号量内解析并累加租约计数，会话持有期间 `remove` 被拒绝（`apps/server/src/provider/CodexInstallation.ts:202-204,392-408,875-880`）。
- **启动时恢复**：初始化时清理超过 24 小时的 `.install-*`/`.active-*` 暂存目录（大于 45 分钟下载上限的余量）、优先复用本地 Codex、校验 active 指针；若已装版本低于内置 pin 则自动触发 `start` 升级（`apps/server/src/provider/CodexInstallation.ts:37,922-965`）。

### Antigravity 托管安装

- **安装位置**：`{serverBaseDir}/tools/antigravity-acp/{platform}-{arch}/versions/<releaseId>/`，指针 `active.json` 为 `{"releaseId": "..."}`（`apps/server/src/provider/AntigravityInstallation.ts:200-208`）。`releaseId` 对原生 zip 是 SHA-256，对 CLI 包是 SHA-512 的前 64 个字符，保持既有记录的 64 字符目录名约定（`apps/server/src/provider/AntigravityInstallation.ts:547-549`）。
- **双形态产物**：原生 zip（`agy_acp_server` + `localharness_external` 两成员，名称与字节数固定）与 Antigravity CLI 1.5.0+（`agy`/`antigravity` 单文件，Windows 为裸 exe，其余为 tar.gz 内单个可执行文件）（`apps/server/src/provider/antigravityRelease.ts:1-14`；`apps/server/src/provider/antigravityCliRelease.ts:14-20,39-58`）。
- **发布来源**：CLI manifest 每小时从 Google 的更新器 manifest 端点拉取（10 秒超时），解析时强校验版本 ≥ 1.5.0、SHA-512 格式、URL 必须位于 `storage.googleapis.com/antigravity-public/antigravity-cli/<version>-` 前缀之下；Linux 按是否存在 musl 库选择 `_musl` 目标（`apps/server/src/provider/antigravityCliRelease.ts:4-5,22-28,39-52`；`apps/server/src/provider/AntigravityInstallation.ts:930-952`）。
- **安装前置**：要求本机有 Node 运行时（浏览器抑制 helper 依赖）；linux-arm64 先以 `getconf PAGESIZE` 预检内核页大小，大于 4 KiB（如 Asahi/RPi5）直接拒绝（`apps/server/src/provider/AntigravityInstallation.ts:551-570`）。
- **磁盘上界**：以 `statfs` 检查剩余空间 ≥ 下载上限 + 可执行上限 + 256 MiB 余量（CLI 路径为 512 MiB + 512 MiB + 余量，原生 zip 按固定字节数）（`apps/server/src/provider/AntigravityInstallation.ts:55-58,624-639`）。
- **下载校验**：SHA-256（zip）或 SHA-512（CLI）流式校验；identity 响应校验 content-length，gzip 传输编码时跳过该检查（dl.google.com 会压缩 zip）（`apps/server/src/provider/AntigravityInstallation.ts:654-712`）。
- **解包安全**：CLI tar 包必须只含一个普通文件命名的可执行成员，流式提取受 512 MiB 上限（`apps/server/src/provider/AntigravityInstallation.ts:715-759`）；zip 必须恰好两个成员、名称与固定字节数匹配、拒绝目录/加密/非 store-deflate 压缩、逐成员限长（`apps/server/src/provider/AntigravityInstallation.ts:761-830`）。POSIX 上 `chmod 0755`；darwin-x64 需在哈希校验后 ad-hoc 重签名（Google 的 Intel 构建缺 JIT entitlement）（`apps/server/src/provider/AntigravityInstallation.ts:834-865`）。
- **运行验证**：在临时 profile 中真实拉起 ACP，`initialize` 必须回报预期的 agentInfo 名称与版本、协议版本 1 或 2、`loadSession`/`resume`/`auth.logout` 能力以及 `oauth-personal` 认证方式，90 秒超时（`apps/server/src/provider/AntigravityInstallation.ts:447-542`）。验证器同时识别 IPv6 缺失与页大小不匹配的具体错误信息。
- **激活与并发**：指针激活与 Codex 同构（临时目录 + `rename`，不可中断）；`rename` 冲突时按既有版本记录仲裁（`apps/server/src/provider/AntigravityInstallation.ts:576-608,894-918`）。租约按版本目录记入 `Map`，`remove` 前要求无运行中操作且租约清空（`apps/server/src/provider/AntigravityInstallation.ts:210,425-445,1098-1103`）。

### 版本选择策略

`selectManagedRelease` 是两个托管安装共用的选择规则：全新安装取内置 pin；已有安装只在「已知更新的发布」中择优；没有更新已知的 发布时返回 null，此时 `start` 重新验证已装运行时而不是降级（`apps/server/src/provider/managedRelease.ts:10-29`）。Antigravity 的 `start` 同样在已装 CLI 版本高于 manifest 版本时复用已装版本仅做验证（`apps/server/src/provider/AntigravityInstallation.ts:994-1001`）。被兼容性清单撤回（withdrawn）的版本：Codex 在提供与保留两侧过滤（`apps/server/src/provider/CodexInstallation.ts:313-323`）；Antigravity 在解析、激活与 manifest 刷新三处拒绝（`apps/server/src/provider/AntigravityInstallation.ts:225-245,954-957`）。

## 更新决策：按安装器所有权

### 决策链

`resolvePackageManagedProviderMaintenance` 按固定顺序判定所有权（`packages/provider-core/src/server/maintenanceResolver.ts:779-1013`）：

1. Claude 在 Windows 上位于 winget 目录 → manual-only（winget 的 `claude update` 会静默退出 0 而不更新）（`maintenanceResolver.ts:799-807`）。
2. Claude 在 Windows 上位于 Chocolatey 目录（`chocolatey/bin` 或 `lib/claude-code/tools`，或 `ChocolateyInstall` 前缀）→ manual-only，展示 `choco upgrade claude-code`，最新版本经 `choco search --exact --limit-output` 查询（包目录仅管理员可写，未提权的服务器无法 upgrade）（`maintenanceResolver.ts:284-308,808-832`）。
3. mise 声明的工具 → 走 mise 所有权规则（见下）。
4. Nix store 路径 → manual-only（只读存储）（`maintenanceResolver.ts:273-275,840-843`）。
5. MacPorts 前缀内且 `port provides` 认领 → manual-only，展示 `sudo port upgrade <name>`（`maintenanceResolver.ts:1093-1110,844-852`）。
6. Vite+ 全局 shim 目录 → `vp i -g <pkg>`（`maintenanceResolver.ts:884-907`）；此前的 `shimMode: "system_first"`（`vp env off`）shim 会被跟踪穿透到 PATH 上的下一个同名命令（`maintenanceResolver.ts:731-777`）。
7. bun 全局目录 → `bun i -g <pkg>@latest`（`maintenanceResolver.ts:908-921`）。
8. pnpm 全局目录 → `pnpm add -g [--allow-build=<pkg>] <pkg>@latest`，pnpm ≥ 10.4 才加 `--allow-build`（`maintenanceResolver.ts:922-941`）。
9. yarn 全局目录 → `yarn global add <pkg>@latest`（`maintenanceResolver.ts:943-952`）。
10. Volta 包镜像存在 → `volta install <pkg>@latest`（`maintenanceResolver.ts:953-962`）。
11. npm 全局前缀可证明 → `npm install -g --prefix <prefix> --allow-scripts=<pkg> <pkg>@latest`（`maintenanceResolver.ts:964-999`）。npm 证明优先于外层 Homebrew keg——Homebrew 装的 Node 下的全局包仍归 npm。
12. Homebrew keg（Cellar/CaskRoom）→ `brew upgrade [--cask] <name>`，且要求同前缀的 `brew --prefix` 自证（`maintenanceResolver.ts:1001-1068`）。
13. 都不匹配时回退：路径含 `/node_modules/` 或 Driver 声明 `requiresCommandPath` 时 manual-only，否则用自带 updater（`maintenanceResolver.ts:854-883`）。

自带 updater 的启用条件：Driver 为 native update 声明了 `isCommandPath` 时，路径命中且其下没有 npm 全局前缀才用 native（一个 native 外观的 launcher 仍可能指向 npm 安装）（`maintenanceResolver.ts:869-876`）。

### 所有权证明的实现方式

| 安装器          | 证明方式                                                                                                                                                                                                                                                                                                                                    | 引用                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| mise            | 路径含 `/mise/installs/`（排除其下的 node）或 `/mise/shims/`、`/mise/command-wrappers/`；或可执行文件本身是 mise；或包装脚本含 `mise x/exec`（≤16 KiB 才读取）                                                                                                                                                                              | `maintenanceResolver.ts:258-270,1071-1086`                                                          |
| mise 可升级     | shim 名等于工具名、`mise which` 解析结果与运行二进制一致、`mise ls --json --installed` 的 `install_path` 覆盖该二进制、且存在 `active: true` + `requested_version: "latest"` 的安装；非 shim 启动还要求路径位于 `latest/` 链接之下（固定版本路径会继续运行被剪掉的二进制，保持 manual-only）；升级命令用 `mise ls` 全量列表反查的配置工具名 | `maintenanceResolver.ts:620-725`                                                                    |
| Volta           | `~/.volta/tools/image/packages/<pkg>` 存在，且 shim 是 `volta-shim` 或内容为 `volta run %~n0 %*`（Windows）/`volta run "$(basename $0)"`（POSIX）的包装脚本                                                                                                                                                                                 | `maintenanceResolver.ts:1112-1135`                                                                  |
| Chocolatey      | 路径正则或 `ChocolateyInstall` 环境变量前缀（shim 不是符号链接，realpath 无法证明）                                                                                                                                                                                                                                                         | `maintenanceResolver.ts:284-299`                                                                    |
| winget (Claude) | 固定路径正则                                                                                                                                                                                                                                                                                                                                | `maintenanceResolver.ts:277-282`                                                                    |
| Homebrew        | `cellar                                                                                                                                                                                                                                                                                                                                     | caskroom`keg 模式 + keg 前缀下存在`bin/brew`（或 PATH 上的 brew）且 `brew --prefix` 与 keg 前缀一致 | `maintenanceResolver.ts:340-360,1020-1068` |
| npm 全局        | realPath 中 `/lib/node_modules/<pkg>/` 的父目录（mise 工具目录类似 npm 布局，非 node 工具的排除）；Windows 上 npm shim 旁存在 `node_modules/<pkg>/package.json`                                                                                                                                                                             | `maintenanceResolver.ts:321-338,1137-1162`                                                          |
| Grok 脚本安装   | 二进制名 `grok-*` 位于 `downloads/`，或 `bin/grok` 同家园存在 `downloads/` 目录；据此推导 `GROK_HOME`                                                                                                                                                                                                                                       | `packages/provider-grok/src/server/driver.ts:92-111`                                                |

### 各 Driver 的更新定义

| Driver                                  | npm 包                                    | 更新路径与说明                                                                                                                                                                                                                   | 引用                                                                                                                                                                                                          |
| --------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code                             | `@anthropic-ai/claude-code`               | 自带 `claude update`，仅认 XDG 版本目录路径（`requiresCommandPath`）；mise 工具 `claude`；native 最新版本按 `autoUpdatesChannel`（latest/stable，读配置目录与托管设置）查询下载通道                                              | `apps/server/src/provider/Drivers/ClaudeMaintenance.ts:21-45,47-101`                                                                                                                                          |
| Codex                                   | `@openai/codex`                           | 自带 `codex update`，仅认 standalone 包路径；更新器 env 设 `CODEX_HOME` 为可执行文件所属 home；mise 工具 `codex`；native 最新版本查询 `releases.openai.com/codex/channels/latest`                                                | `apps/server/src/provider/Drivers/CodexDriver.ts:85-103,105-120`                                                                                                                                              |
| OpenCode                                | `@opencode/cli`（v2）/`opencode-ai`（v1） | 自带 `opencode upgrade --method curl`，仅认 `~/.opencode/bin` 安装路径，env 设 `HOME` 指向安装目录；mise 仅 v2 允许 upgrade（v1 会被 mise 拉过 2.x 共享数据库迁移线）                                                            | `packages/provider-opencode/src/server/driver.ts:116-136`                                                                                                                                                     |
| Pi                                      | `@earendil-works/pi-coding-agent`         | 自带 `pi update --self`，无路径限制（npm/node_modules 之外都可用）；mise 工具 `pi`                                                                                                                                               | `packages/provider-pi/src/server/driver.ts:45-51`                                                                                                                                                             |
| Grok                                    | `@xai-official/grok`                      | 自带 `grok update`；env 注入 `npm_config_allow_scripts`（npm 12 会拦 postinstall 却退出 0）并显式清除 `npm_config_user_agent`（npx 启动的 server 会把它带进子进程，干扰 Grok 判定安装方式）；mise/cask/Nix 交给各自规则或 manual | `packages/provider-grok/src/server/driver.ts:57-127`                                                                                                                                                          |
| Antigravity / Kiro / Cursor / Fx / Muse | —（或专用通道）                           | Kiro、Cursor、Fx 为 manual-only；Muse 有独立维护模块（mise + 自有版本比较）；Antigravity 更新走托管安装器而非命令更新                                                                                                            | `packages/provider-kiro/src/server/driver.ts:38`；`packages/provider-cursor/src/server/driver.ts:47`；`packages/provider-fx/src/server/driver.ts:41`；`packages/provider-muse/src/server/maintenance.ts:1-40` |

定向版本安装（`canInstallVersion`）仅对 lockKey 匹配 `npm-global:`/`bun-global`/`pnpm-global`/`vite-plus-global`/`yarn-global`/`volta` 的安装器可用，实现方式是把命令中的 `<pkg>@latest` 替换为 `<pkg>@<version>`（`maintenanceResolver.ts:166-194`）。pnpm 11 的 `minimumReleaseAge` 会把 `@latest` 解析成更旧的发行版且退出 0，因此 pnpm 更新总是改写为精确版本号（`maintenanceResolver.ts:196-206`）。

### 最新版本查询与缓存

优先用「安装器自己的答案」：npm/pnpm `outdated -g`（再以 `ls -g` 兜底）、bun `outdated -g` 表格解析、Vite+ 经 `vp env current` 定位其 Node 的 npm 后用 `npm pack --dry-run` 解析发行版文件名、mise `latest <tool>`、brew `info --json=v2`、choco `search`、Claude/Codex 各自的发布通道（`maintenanceResolver.ts:449-588,710-716,1056-1065`）。这些通道失败时回退 npm registry `/latest`（4 秒超时）（`maintenanceResolver.ts:1356-1369`）。查询结果按「包名」与「安装器通道 key（含环境哈希）」双键缓存：命中缓存 1 小时、未命中 1 分钟，并用 in-flight Deferred 去重并发查询（`packages/provider-core/src/server/ProviderLatestVersions.ts:11-12,41-78`；`maintenanceResolver.ts:1385-1414`）。版本对比产出 `versionAdvisory`（`current`/`behind_latest`/`unknown`），manual-only 的落后给出「用安装它的工具更新」提示与 `manualCommand`（展示用，T3Code 不执行）（`maintenanceResolver.ts:1291-1354`）。快照只在实例启用、已安装且版本已知时才解析最新版本（`maintenanceResolver.ts:1440-1445`）。

### 更新执行（runner）与互斥上界

`ProviderMaintenanceRunner.updateProvider` 的流程（`apps/server/src/provider/providerMaintenanceRunner.ts:424-723`）：

1. 取实例 capabilities，无 update 即拒绝。
2. `withCommandLock`：同一实例（targetKey `instance:<id>`）已有更新在跑则报错排队，同一 `lockKey`（即包管理器位置，如 `npm-global:<prefix>`、`mise`）的更新串行执行（`providerMaintenanceRunner.ts:341-367,691-697`；`apps/server/src/provider/providerMaintenanceCommandCoordinator.ts:38-54`）。
3. 拿到锁后**重验所有权**（`fresh` 重解析），`lockKey` 变化则失败——防止缓存期间可执行文件被替换（`providerMaintenanceRunner.ts:489-504`）。
4. 兼容性检查：更新目标版本按 ModelManifest 判定，`broken`/`unsupported` 拒绝；定向版本还须等于推荐版本（`providerMaintenanceRunner.ts:506-547`）。
5. 非定向更新先做 pre-refresh，已是最新的直接成功返回（`providerMaintenanceRunner.ts:549-583`）。
6. 找出共享同一 `lockKey` 的其他实例，`ProviderInstallationGate.update` 先占住这些实例的 turnstile、排空在跑的 provider 工作、阻止新工作进入，再运行更新命令（`providerMaintenanceRunner.ts:585-596`；`apps/server/src/provider/ProviderInstallationGate.ts:7-14,47-70`；多实例按排序加锁防死锁）。
7. 命令执行：30 分钟超时（native updater 下载约 300 MB 二进制无进度输出，中途 kill 会留下被当作已安装的截断文件）、stdin 关闭、stdout/stderr 各限 10 KiB、进度每秒采样且单行截断 200 字符、无换行的长输出只保留 4 KiB 尾部、ANSI 光标控制符归一处理（`providerMaintenanceRunner.ts:44-54,110-231`）。Windows 批处理 shim 经 `resolveSpawnCommand` 走 shell 分发。
8. 失败原因优先取 stderr/stdout 中最后一条含 error/fail 的行（`providerMaintenanceRunner.ts:268-282`）。
9. 成功后重解析 capabilities、失效最新版本缓存、刷新快照重算 advisory；无法确认版本或仍落后时返回 `unchanged` 而非 `succeeded`（`providerMaintenanceRunner.ts:617-667`）。
10. 请求中断时把状态写为 failed（除非已写终态），避免 running 状态悬空（`providerMaintenanceRunner.ts:699-713`）。

OpenCode 更新成功但本地 server 仍在跑旧版本时，提示重启本地 OpenCode server（`providerMaintenanceRunner.ts:98-108`）。

## 账号授权流

### Codex ChatGPT（托管模式）

`makeCodexChatGptAuth` 实现完整的 OAuth 2.0 + PKCE 流程（`apps/server/src/provider/CodexChatGptAuth.ts:514-809`）：

- **端点固定**：发现文档 `https://auth.openai.com/.well-known/openid-configuration`，校验 issuer 与各端点同源（`CodexChatGptAuth.ts:39-41,190-217`）。
- **回调**：本地 loopback HTTP server 监听 `127.0.0.1` 随机端口，redirect URI 严格为 `http://127.0.0.1:<port>/auth/callback`；也支持客户端回调模式（由前端代收）。回调页带 nonce 的 CSP、`no-store` 与 `no-referrer`（`CodexChatGptAuth.ts:546-599,786-808`）。
- **防重放**：32 字节随机 state 与 nonce、64 字节 PKCE verifier（S256）；state 与 code 由 `codexCallbackUrl` 校验归属（`CodexChatGptAuth.ts:535-539,601-626,653-676`）。
- **客户端注册**：首次以 `dynamic_agent_client` + `agent_name_hint` 动态注册，之后复用保存的 `oaiapp_` 前缀 client_id；注册记录含 redirectUri、subject、email、sharingEnabled（`CodexChatGptAuth.ts:72-91,604-626`）。
- **身份验证**：id_token 以 RS256/ES256 对 JWKS 验签（JWKS 缓存 10 分钟、未知 kid 重取一次）、比对 nonce 与 subject——同一注册内换了账号会被拒绝并提示走「不同账号」入口（`CodexChatGptAuth.ts:218-267,707-747`）。
- **必需授权**：scope 必须含 `chatgpt.tokens.use.direct`，缺失时保存注册但不激活连接（`CodexChatGptAuth.ts:40,754-784`）。
- **多账号**：会话记录按 `clientId` 保存多条（accessToken/refreshToken/expiresAt/earliestRefreshAt/scopes/subject/email/idToken/issuer），注册记录保存多 profile 并暴露为 `chatgpt-profile:<clientId>` 方法（最多展示 30 个）；未完成的注册可单独删除（`CodexChatGptAuth.ts:51-67,927-961,985-1023`）。
- **令牌刷新**：过期前 60 秒内刷新，尊重服务端 `earliest_refresh_at`（未到且未过期则继续用旧令牌）；刷新 20 秒超时；refresh 错误分类处理（失效类错误清除该连接并要求重登，`invalid_client` 提示配置问题，授权码过期时保存注册以便重连）（`CodexChatGptAuth.ts:444-508,821-883`）。
- **登出**：调用 revocation endpoint，最多重试 3 次（250 ms/1 s 退避、5xx 才重试），远端无法确认时保留本地清除并提示用户在 ChatGPT 设置里断开（`CodexChatGptAuth.ts:884-918`）。
- **会话绑定**：`profileKey` 是 clientId+subject+idToken 的 SHA-256，用于把运行中的会话绑定到启动时的账号身份，避免把身份令牌放进 argv（`CodexChatGptAuth.ts:810-820,826-830`）。

刷新与多进程互斥由两层锁保证：进程内按凭据 key 的信号量，以及基于 `proper-lockfile` 的跨进程文件锁（锁 `<key>.bin`，stale 120 秒、每 10 秒续期、80 × 500 ms 重试，锁妥协时中止任务）（`apps/server/src/provider/CodexChatGptSessionLock.ts:22-44`；`CodexChatGptAuth.ts:179-184`）。

托管 Codex 进程不落 auth.json 令牌，而是通过 `CodexManagedTokenBroker` 按需取令牌：Windows 用随机命名管道、POSIX 用 0700 临时目录内 ≤100 字节路径的 Unix socket（校验父目录属主与权限）；连接上限 32、并发任务上限 16（`apps/server/src/provider/CodexManagedTokenBroker.ts:20-23,44-96`）。

### ChatGPT handoff 与导入

`chatGptHandoffSubscribe`（WS 方法，`apps/server/src/ws.ts:2662-2663`）执行一次**不落盘**的代理登录：`subscribeChatGptHandoff` 为该流程构造内存版 secret store（`create`/`getOrCreateRandom` 直接 die——handoff 不创建持久秘密），并以输入中的目标 `environmentId` 作为环境身份（影响 `ext_agent_host_id` hostId），成功后导出 `ChatGptTransferredProfile`（注册记录 + 凭据）作为流的最终状态（`apps/server/src/provider/CodexChatGptHandoff.ts:11-70`；`packages/contracts/src/providerSetup.ts:236-250`）。目标环境通过 `chatGptImportProfile` 导入：校验 issuer 一致、必需 scope、未过期、id_token 验签且 subject/email 与 profile 匹配、不与已存注册冲突，然后停掉该实例的运行会话再落盘（`apps/server/src/provider/CodexChatGptAuth.ts:1059-1115`；`apps/server/src/ws.ts:2660-2661`）。配套的 `chatGptReconnectProfile` 返回已存 profile（含 idTokenHint）供重连（`CodexChatGptAuth.ts:1026-1041`）。

### Codex HOME 布局与 shadow home

`resolveCodexHomeLayout` 把 Codex 配置解析为两种模式：`direct`（共享 home 即生效 home）与 `authOverlay`（配置了 `shadowHomePath`，生效 home 是影子目录）（`apps/server/src/provider/Drivers/CodexHomeLayout.ts:49-72`）。默认实例 `codex` 不设 shadow；其他实例的 shadow 默认落在 `stateDir/providers/codex/<instanceId>/shadow`（`apps/server/src/provider/CodexManagedHome.ts:6-20`）。实例未配置 `homePath` 时，实例环境的 `CODEX_HOME` 作为共享 home（`apps/server/src/provider/Drivers/CodexDriver.ts:192-196`）。

`materializeCodexShadowHome` 建立共享/私有条目矩阵：已知共享目录（sessions、archived_sessions、sqlite、shell_snapshots、worktrees、skills、plugins、cache、logs、mcp-oauth-locks、thread-writer-locks 等）与共享根下的其他条目（除私有与影子本地条目）在影子 home 内建符号链接指向共享 home；`auth.json`/`auth.lock`/`models_cache.json` 是影子私有真实文件，`auth.json` 若是指向共享 home 的符号链接直接报错（`CodexHomeLayout.ts:18-41,350-445`）。可替换的共享运行时条目（如 shadow 首启先建的锁目录）会被替换为链接，但 `thread-writer-locks` 内仍有 `.lock` 文件时保留等待下次 setup（`CodexHomeLayout.ts:262-284`）。生效 home 通过 `CODEX_HOME` 传给 Codex 进程；驱动还监听 `auth.json` 变化（`codex login`/`logout` 在 T3Code 之外改写它）以刷新快照（`CodexDriver.ts:404-412`）。

### Claude 授权

Claude 不做代管登录：home 解析顺序为配置 `homePath` > 继承的 `CLAUDE_CONFIG_DIR` > `~/.claude`（`apps/server/src/provider/Drivers/ClaudeHome.ts:15-31`）。设置自定义 home 时用 `CLAUDE_CONFIG_DIR` 而不是改 `HOME`——改 HOME 会让 macOS Keychain 凭据不可见（`ClaudeHome.ts:33-46`）。进程环境剔除 Claude Code 宿主会话变量（`CLAUDECODE`、`CLAUDE_CODE_SESSION_ID` 等 12 项）与 `ELECTRON_RUN_AS_NODE`，并设置 `CLAUDE_CODE_ENTRYPOINT=t3-code`（`ClaudeHome.ts:50-88`）。订阅登录由用户在本机运行 `claude auth login`，签名失败消息指引用户执行（`ClaudeHome.ts:168-177`）。

### Antigravity 授权与 profile 隔离

每个 Antigravity 实例有独立 profile：目录为 `stateDir/providers/antigravity/<sha256(instanceId)>`（哈希避免大小写不敏感文件系统上的冲突），运行时临时目录为 `stateDir/antigravity-tmp/<哈希前 12 字符>`（`apps/server/src/provider/antigravityAuthSupport.ts:179-190`）。`prepareAntigravityProfile` 的隔离与准备（`antigravityAuthSupport.ts:304-452`）：

- `GEMINI_HOME` 指向 profile 目录，凭据/hooks/MCP 全部与用户真实 `~/.gemini` 隔离；用户技能目录从真实 `~/.gemini` 以符号链接（Windows junction）带入（`antigravityAuthSupport.ts:244-302`）。
- 环境清洗：剔除 `GEMINI_API_KEY`、`GOOGLE_APPLICATION_CREDENTIALS`、`GOOGLE_CLOUD_PROJECT` 等 21 个会干扰判定的变量（含 `BROWSER`、`ELECTRON_RUN_AS_NODE`、`CHROME_CRASHPAD_PIPE_NAME`）（`antigravityAuthSupport.ts:61-81,196-233`）。
- 四种认证方式：`oauth-personal`（Google 账号）、`oauth-business`（Gemini Enterprise，需 GCP project+location）、`gemini-api-key`、`agent-platform`（API key 或 GCP project+location）；密钥方式分别注入 `GEMINI_API_KEY`/`GOOGLE_API_KEY`，GCP 对写在 settings.json 而非环境（环境中 `GOOGLE_API_KEY` 优先级更高会覆盖）（`antigravityAuthSupport.ts:100-139,207-213`）。
- profile 的 `settings.json` 只写 `auth.type`（及可选 `gcp`），不存任何凭据——原生 logout 据此只清除所选方式的凭据（`antigravityAuthSupport.ts:141-154`）。
- 浏览器抑制：`BROWSER` 指向以 Node 运行的一段 helper 脚本，把 Antigravity 要打开的授权 URL 以标记行打到 stderr 供拦截；helper 上线前用预检 URL 验证输出（30 秒超时）（`antigravityAuthSupport.ts:54-59,336-423`）。
- 目录权限 0700；Linux 上探测系统 CA bundle 并设置 `SSL_CERT_FILE`（`antigravityAuthSupport.ts:356-375,425-442`）。
- 启动参数：CLI 形态为 `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp`；原生双文件形态在 Linux 加 `--uid=`、并设 `ANTIGRAVITY_HARNESS_PATH`（`antigravityAuthSupport.ts:454-495`）。

OAuth 登录流（`apps/server/src/provider/AntigravityAuth.ts`）：运行时 stdout 中的 `Open the following link to authenticate the ACP server: <url>` 前缀行与浏览器 helper 的标记行都会被拦截；URL 严格校验必须位于 `https://accounts.google.com/o/oauth2/v2/auth`、redirect_uri 为 `http://127.0.0.1:<≥1024 端口>/`、单值 state ≤512 字符（`antigravityAuthSupport.ts:497-532`；stdout 行上限 16 MiB，`antigravityAuthSupport.ts:37,576-581`）。每个实例同时只允许一个授权流（由发起的客户端会话拥有，其他客户端只见「正在进行」的脱敏状态）；流 5 分钟过期，启动 90 秒/无响应 30 秒分级提示（`AntigravityAuth.ts:33-47,102-115,386-433`）。远程用户可粘贴完整 redirect URL，经 `validateAntigravityCallbackUrl` 校验（state 单值匹配、code 或 error 恰一个、iss 为 accounts.google.com）后由服务端转发到 loopback（10 秒超时）（`apps/server/src/provider/antigravityCallback.ts:12-62,64-113`）。登出走 ACP 的 `logout` 能力（90 秒超时），版本不支持时提示升级（`AntigravityAuth.ts:486-562`）。订阅资格（SUBSCRIPTION_REQUIRED）与凭据被拒等错误有专门文案（`AntigravityAuth.ts:117-141`）。

## 凭据存储与安全边界

- **存储后端** `ServerSecretStore`：T3Code 数据目录下的 secrets 目录（权限 0700），每个秘密是一个 `<name>.bin` 文件（权限 0600）。写入走「临时文件 + rename」，`create` 走 `link` 发布——并发读者永远不会看到半写的秘密；`getOrCreateRandom` 会修复历史遗留的 0 字节秘密（加信号量防误删他方创建的 key）；`remove` 幂等（`apps/server/src/auth/ServerSecretStore.ts:155-346`）。
- **绑定命名** `ProviderCredentialStore`：以 `sha256("<driver 长度>:<driver><bindingId>")` 派生文件名 `provider-auth-<hash>`，使任意绑定 ID 无法逃逸或超出文件名限制（`apps/server/src/provider/ProviderCredentialStore.ts:6-23`）。
- **ChatGPT 凭据**：每个 Codex 实例两个绑定——`codex-chatgpt`（会话/令牌记录）与 `codex-chatgpt-registration`（客户端注册 profile）；内容为 JSON（含 access/refresh token），仅存于上述 secrets 目录（`CodexChatGptAuth.ts:169-174`）。运行中的托管 Codex 进程经私有 IPC 向 broker 取令牌，不落 `auth.json`。
- **实例环境中的密钥引用**：实例可配置带 secret 引用的环境变量，注册表解析后以值传入，未解析的引用在合并环境时跳过（`packages/provider-core/src/server/instanceEnvironment.ts:7-33`；Windows 上变量名统一大写并删除同名继承项，保证配置值胜出）。
- **Provider 自有凭据**：Antigravity 的 OAuth 令牌在实例私有 `GEMINI_HOME/antigravity-acp/acp_token.json`（`antigravityAuthSupport.ts:380`），Claude/Codex 非托管模式的登录态在各自 HOME 的 `auth.json`；这类 Driver 的授权状态快照标记 `credentialOwner: "provider"`（`AntigravityAuth.ts:569`）。
- **授权流的安全边界**：回调页 CSP/no-store、state/nonce/PKCE、id_token 验签与 subject 连续性、Antigravity 授权 URL 与粘贴回调的白名单校验、浏览器 helper 的路径字符预检（拒绝 `;`/`:`/换行/NUL/`%s` 注入，`antigravityAuthSupport.ts:340-350`）。
