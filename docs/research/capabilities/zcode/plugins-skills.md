# ZCode 插件与技能体系

ZCode（`zai-org/ZCode`，pnpm monorepo）是 AI 编程工作台，插件（plugin）是其唯一的能力安装单元：一个插件以 `plugin.json` 为清单，可同时贡献 MCP 服务、斜杠命令、技能、子代理、hooks、UI 页面与扩展（extension）代码。本文覆盖清单与贡献点、官方市场/CDN 分发、安装升级生命周期（含 Restorable Builtin）、extension host 进程模型、UI Plugin 机制、内置插件族、skills 发现与注入、跨端同步与外部 Agent 兼容导入。源码基线：commit `fec975905a2abd4c07e35c40d51fa097a2258ec9`（2026-11-13，v3.18.2 sync）。主题边界：MCP 服务与 hooks 细节、UI Plugin 的页面渲染与宿主 API 细节分别归 `mcp-hooks-commands.md` 与 `ui-workbench-rendering.md`，本文只写插件机制。

## 清单（plugin.json）与贡献点

- 清单查找按固定目录优先级：`.zcode-plugin/plugin.json`、`.claude-plugin/plugin.json`、`.codex-plugin/plugin.json`（`apps/zcode-cli/packages/adapters/src/plugins/index.ts:116-118`），三个生态的插件包共用一套 loader。
- 清单名 `name` 必须匹配 `^[a-z0-9][a-z0-9._-]{0,127}$`，插件稳定 id 为 `<name>@<marketplace>`（`apps/zcode-cli/packages/adapters/src/plugins/index.ts:125`、`apps/zcode-cli/packages/contracts/src/plugins/index.ts:246-250`）。
- 清单字段（`apps/zcode-cli/packages/contracts/src/plugins/index.ts:149-171`）：`name`（必填）、`version`、`description`、`author`、`homepage`、`repository`、`license`、`keywords`，以及贡献点键 `commands`、`agents`、`skills`、`hooks`、`mcpServers`、`ui`、`userConfig`、`dependencies`、`lspServers`、`outputStyles`、`settings`、`channels`。其中 `channels`、`lspServers`、`outputStyles`、`settings` 在当前 runtime 只是诊断性占位，出现时记 `plugin_unsupported_component` warning，不参与执行（`apps/zcode-cli/packages/adapters/src/plugins/index.ts:126`、`:445-457`）。
- `userConfig` 定义插件设置项：`default`/`description`/`title`/`required`/`sensitive`/`type`（string/number/boolean/directory/file），`sensitive: true` 的键写进 0600 私有文件而非 `config.json`（`apps/zcode-cli/packages/contracts/src/plugins/index.ts:61-68`；存储约定见 `docs/plugins/extension-host.md:1037`）。
- `skills` 声明语义：显式声明是完整入口清单，不再补扫未声明的默认 `skills/` 目录；空数组表示不加载技能；入口自身有 `SKILL.md` 时只加载自身，不隐式发现附属子目录（`docs/skills-product.md:76-79`、`apps/zcode-cli/packages/adapters/src/plugins/index.ts:663-665`）。
- `ui.surfaces[]` 声明 MCP Apps 面板入口：`{ id, title, server, resourceUri, availability }`，`availability` 第一版只接受 `"session"`，`resourceUri` 必须以 `ui://` 开头，运行时 server 名为 namespaced 的 `plugin:<name>:<server>`（`apps/zcode-cli/packages/contracts/src/plugins/index.ts:173-188`）。工具经 `_meta.ui.resourceUri` 与 `_meta.ui.surface` 挂接页面，页面用官方 `@modelcontextprotocol/ext-apps` SDK（插件仓库锁定页面 SDK 2.0.0、MCP 服务 SDK 1.29.0），不需要 ZCode 专用 SDK（`UI_PLUGIN.md:20`、`UI_PLUGIN.md:331`）。
- 扩展（extension）键是清单的顶层 `extension`，带 `engines.zcode`（只支持 `^x.y.z` 与精确版本）、`main`（入口，禁止 `../` 越界）、`activationEvents`（`onAvailable`/`onCommand:<id>`/`onView:<id>`）、`contributes.commands`、`contributes.views`、`grants`（权限档位）与 `protocols`；插槽条目写在清单顶层 `slots`（不在 `extension` 里）。一个插件最多一个扩展（`docs/plugins/extension-host.md:202-249`、`:1312-1320`）。
- 清单校验对未知顶层键宽容：CLI 解析时用展开保留未知键，加 `extension` 不影响其他组件；`extension` 键分两步校验——先只读 `engines.zcode`（缺失/格式错误判 `invalid`，版本不兼容判 `incompatible`），兼容后再严格校验整个对象（`docs/plugins/extension-host.md:200`、`:246-249`）。
- 卸载语义的依据之一是来源：插件 `source` 取 `"official" | "inline" | "cache"`（`apps/zcode-cli/packages/contracts/src/plugins/index.ts:27`）；市场来源配置支持 `url`/`github`/`git`/`npm`/`file`/`directory` 六种（`apps/zcode-cli/packages/contracts/src/plugins/index.ts:73-79`）。

## 市场与 CDN 分发

- 市场词汇（`CONTEXT.md:9-23`）：Official Marketplace（`zcode-plugins-official`）是唯一官方分发渠道，内容 = 内置插件 + CDN 插件；Builtin Plugin 随应用包分发、启动时播种进官方市场；CDN Plugin 经官方 CDN 以 sha256 校验的 zip 按需分发；其余一切来源（含 `claude-plugins-official`、git/URL/本地目录市场、inline 插件）归 Personal Source。
- 默认登记两个市场：官方市场目录来自 CDN `https://cdn-zcode.z.ai/zcode/official-plugin/marketplace.json`，Claude 官方市场来自 GitHub `anthropics/claude-plugins-official`（`packages/shared/src/plugin-marketplaces.ts:39-58`）。后者不是强依赖：刷新失败被 UI 按 id 静默处理，不作为错误提示（`packages/shared/src/plugin-marketplaces.ts:12-16`）。
- 官方市场目录在本地持久化为分片再合并：`bundled-marketplace.json`（启动 seed 写入）与 `cdn-marketplace.json`（商店刷新写入）各自独立持久化，合并发布为 `marketplace.json`；同名条目以可刷新的 CDN 分片为准，但只过滤合并目录、不删除内置缓存；分片写入与合并在目录文件锁内构成一次事务（`apps/zcode-cli/packages/adapters/src/plugins/official-marketplace.ts:7-9`、`:39-49`、`:75-98`）。
- CDN zip 源必须携带 sha256：缺省直接抛错，且必须为 64 位十六进制（`apps/zcode-cli/packages/adapters/src/plugins/marketplace.ts:1546-1547`、`:2627-2629`）；目录条目的 `source.sha256` 格式非法时整条跳过（`:551-554`）。图标等静态资产走 `https://cdn-zcode.z.ai/zcode/official-plugin/assets`（`apps/zcode-cli/packages/bootstrap/src/app/official-plugin-definitions.ts:69`）。
- 更新检测按「版本 pin」双轴比对：目录条目可能只有 `version`、只有 sha 或两者兼有，`comparePluginUpdate` 用 version 与 sha 两条轴决定是否有更新（`apps/zcode-cli/packages/bootstrap/src/plugins.ts:409-427`、`:464-473`；实现 `apps/zcode-cli/packages/adapters/src/plugins/version-compare.ts`）。
- 商店目录带展示性元数据（Store Listing）：显示名、i18n 描述、icon、分类、`publisherType: official | community`、作者、主页/隐私/条款、hero 图、示例提示词、`requiresPaidPlan`；listing 只影响呈现，不影响功能与安装门禁（`apps/zcode-cli/packages/contracts/src/plugins/index.ts:116-147`、`CONTEXT.md:39-56`、`:69-79`）。
- 带扩展的插件在目录条目上写 `componentTypes: ["extension"]` 与 `extensionSummary { engines, grants }`；App 用自己的 `EXTENSION_API_VERSION` 与 `engines.zcode` 比对：不兼容的新版不能装（安装按钮变「需要更新 ZCode」），已装插件的新版不兼容时不显示「有更新」、跳过「全部更新」，已装版本照常运行；兼容性只看版本号，不做能力判断（`docs/plugins/plugin-publishing.md:116-145`、`:210-213`）。
- Agent 会话侧的插件发现端口（`apps/zcode-cli/packages/bootstrap/src/plugin-discovery/`）对官方目录做节流后台刷新：10 分钟间隔、单次 10 秒超时，失败按 stale 处理；建议安装需用户逐次确认，安装卡片确认后 CLI 复核来源与作用域并在存储锁内写入（`apps/zcode-cli/packages/bootstrap/src/plugin-discovery/refresh.ts:1-2`、`port.ts:27-33`、`CONTRACT.md:1-3`）。

## 安装、升级与生命周期（含 Restorable Builtin）

- 设置页插件管理走 Window Host 薄服务：安装/卸载/更新/恢复/配置/重置配置/启停/市场增删刷全部转发给 CLI agent 进程，CLI 是插件清单、启用状态与 `userConfig` 的唯一事实源，host 无副本（`packages/services/src/plugins/plugins.ts:9-52`、`packages/services/src/plugins/pluginManagementService.ts:6-9`）。
- 管理动作词表：`install`、`uninstall`、`update`、`restore`、`configure`、`reset_config`、`enable`、`disable`、`source_add`、`source_remove`、`source_refresh` 等；支持 `dryRun`（不发遥测、不触发变更信号）与 `cancelPluginOperation`（`packages/services/src/plugins/pluginManagementService.ts:15-19`、`:89`、`:217-235`）。每次成功变更上报 `plugin_lifecycle` 遥测（action/result/duration/scope/version_after/publisher_type/remove_cache 等），并触发 `onMutationSucceeded` 信号让 extension host 重读插件清单（`:23-28`、`:125-171`、`:182-193`）。
- 卸载分两类。普通市场插件从 `installed_plugins.json` 删除记录（记录字段 id/marketplace/installPath，读侧要求 installPath 为绝对路径，`packages/services/src/plugins/installedPluginRoots.ts:10-16`、`:45-62`）；内置官方插件的「卸载」只在 user config 写 `suppressedBuiltins` 标记，发现层跳过被抑制的官方插件，Catalog/cache 资产保留（`apps/zcode-cli/packages/adapters/src/plugins/index.ts:206-212`、`apps/zcode-cli/packages/bootstrap/src/app/bundled-plugins.ts:276-277`）。
- Restorable Builtin（`CONTEXT.md:87-89`）：被卸载进入持久化抑制状态的内置插件，重启不得自动重新播种，仍出现在商店 Public Segment，「安装」入口执行干净恢复。实现上：`getPluginsOverview` 把 `suppressedBuiltins` 中命中的官方定义投影为 `restorableBuiltins`（商店信息直接取定义里的 listing seed，补 `componentTypes` 防「UI 插件」分类掉组；computer-use 的恢复入口额外要求 internal 特性开关）（`apps/zcode-cli/packages/bootstrap/src/plugins.ts:433-456`）；对被抑制内置插件直接调 `install` 会被改道到 `restoreBuiltinPluginCore`，复用恢复核心而不是把官方 cache 再写进 `installed_plugins.json`，避免破坏卸载/更新语义（`apps/zcode-cli/packages/bootstrap/src/plugins.ts:775-790`）。恢复/卸载删除授权记录，禁用不删（`docs/plugins/extension-host.md:1322`）。
- Orphaned Installed Plugin（`CONTEXT.md:91-93`）：来源被删除但安装目录与用户数据保留的插件仍可用、可启停、可卸载，只是来源重新添加前不能更新。市场目录读取只在「目标 Host 已显式 refresh/install 物化了同一 source」时才读 Host cache，同 id 不同 source fail closed（`apps/zcode-cli/packages/bootstrap/src/plugins.ts:392-398`）。
- 插件数据目录 `dataPath` 由 CLI 发现时算出（`<CLI 插件存储根>/data/<净化后的插件 id>`），与 MCP 的 `${ZCODE_PLUGIN_DATA}` 同值；卸载时由 CLI 按现有规则删除（`apps/zcode-cli/packages/contracts/src/plugins/index.ts:210`、`docs/plugins/extension-host.md:1522-1526`）。
- Session Reload 与 Plugin Readiness（`CONTEXT.md:33-35`）：安装后的自动重载等待当前工作安全结束，不重放上一条请求；安装成功、已启用、会话实例 ready 三者都不能独立证明插件就绪。
- 启用模型分三层：user 级 `enabledPlugins` 覆盖、插件自带 `defaultEnabled`（仅内容型插件适用，`apps/zcode-cli/packages/bootstrap/src/app/official-plugin-definitions.ts:44-47`）、工作区级覆盖。工作区级启用只控制 MCP、技能等按会话加载的组件，不激活扩展代码——扩展进程全 App 唯一，只认 user 级启用（`docs/plugins/extension-host.md:693-703`）。

## 扩展进程（extension host）

- 进程模型：全 App 唯一的扩展进程（Electron `utilityProcess`），不按插件隔离、不支持多窗口；Main 只管生命周期（parentPort 控制面），业务面由 Main 牵线一对 `MessageChannelMain` 后 Window Host 与扩展进程直连跑双向 `@zcode/rpc`，两个频道 `extension-host` / `extension-window`；Renderer 不直连扩展进程（`docs/plugins/extension-host.md:48-53`、`:64-83`、`:34-41`）。
- 数据归属：Window Host 读每个启用插件的 `plugin.json` 生成静态表（slots 条目、命令、视图、清单状态）推给 Renderer 与扩展进程；扩展进程只持运行状态与插槽动态值的贡献表（`gen`/`rev` 快照 + 增量），不读清单；插槽渲染 = 静态表 ⊕ 运行状态 ⊕ 动态值（`docs/plugins/extension-host.md:745-757`、`:803`、`:187`）。清单重读时机是插件清单变化与「重新加载扩展」，不监听文件变化（`:761`）。
- 插槽目录 `EXTENSION_SLOTS` 唯一定义，P2 共 5 个插槽，各带接受的 target 种类与每插件上限：`composer.status`（command，会话作用域，1 项）、`sidePane.launcher`（view，工作区，5 项）、`nav.primary`（view/surface，App，1 项）、`file.viewer`（view/surface，工作区，5 项）、`composer.mention`（command/tool，会话，3 项）（`docs/plugins/extension-host.md:880-888`）。插槽动态值上限 `text` 40 字符、`tooltip` 200 字符，按 app/工作区/会话作用域存放、逐字段合并，优先级会话 > 工作区 > App，只存在扩展进程内存里（`:262-265`）。
- 运行时 API：插件入口导出 `activate(ctx)` / 可选 `deactivate()`；`ctx` 分本地部分（`extension`、`log`、`commands`、`slots`、`views`）与能力部分（`workbench`、`env`、`models`、`context`、`settings`、`sessions`、`notifications`、`grants.request` 等）。所有注册与监听返回 `Disposable`，激活是事务：`activate` 期间注册先缓存、成功后一起生效，抛错或超 10 秒全部丢弃进入 `failed`（`docs/plugins/extension-host.md:301-362`、`:684-685`）。
- 能力表 `EXTENSION_CAPABILITIES` 是能力的唯一定义（id/kind/input/output/backend/grant/protocol），扩展调用一律经能力网关：查表 → 校验 → 清单档位声明检查（`not-declared`）→ 协议版本检查（`incompatible`）→ 用户授权检查（`not-granted`）→ 审计 → 分派（`docs/plugins/extension-host.md:383-423`、`:1149`、`:1206`）。
- 进程韧性：崩溃预算 5 分钟内最多自动重启 3 次（退避 1s/2s/4s），第 4 次崩溃停止；存活探测每 5 秒一次、连续 3 次无回应判卡死并计入预算；环境变量走白名单（不继承 Window Host 环境，防遥测凭据与 OAuth 泄漏），网络代理只认设置页；退出时 `deactivate` 共用 1 秒预算、1.5 秒强杀；命令中心提供「重新加载扩展」（计划重启不计崩溃预算）（`docs/plugins/extension-host.md:662-676`）。
- 会话操作（P3 起）：扩展是「与手机远控同级的完整客户端」，12 个写动作走 session-control facade + `bindClient`（`connectionId = extension-host:<gen>:<pluginId>`），4 个读走每代际一个的进程内连接作用域；写动作注入 `source {kind:"extension", pluginId}` 且拒绝其他入口伪造该来源；插件第一次建会话不指定项目时自动建插件项目（唯一目录 = `<dataPath>/workspace`）（`docs/plugins/extension-host.md:1141-1156`、`:1226-1228`、`:1240-1263`）。资源上限：每插件同时在途 wait ≤ 4、每插件 8 个会话订阅、全局 32 个镜像、单镜像 8 MiB、单事件 1 MiB（超出改推 `stale`）、`readRows` 每页 200 行、列表快照 1000 行截断（`:1183`、`:1272`）。P3e 起插件还能在插件项目内回答工具审批、回答提问、切换权限模式（`sessions.fullAccess` 档位单独立项，`:1412-1463`）。
- 授权与审计：授权记录在 `~/.zcode/v2/extensions/grants.json`（0600 原子写，卸载删除记录、禁用不删）；未授权时扩展照常激活、调用报 `not-granted`；启用第二个带代码扩展需确认（同进程无隔离，任何扩展可用已授予任一扩展的权限——按插件授权不是安全边界）；档位含义变宽时 `EXTENSION_SESSION_CONSENT_REVISION` 加一使旧授权回到待确认。审计日志 `~/.zcode/v2/extensions/audit/<日期>.jsonl` 保留 30 天，写操作每次一行，不记正文与路径（`docs/plugins/extension-host.md:1322-1348`、`:427-431`、`:1355-1357`、`:1437-1440`）。
- 版本与类型包：扩展 API 版本常量 `EXTENSION_API_VERSION`（P1 1.0.0 → P3e 1.4.0，`docs/plugins/extension-host.md:242`、`:1208`、`:1213`、`:1224`、`:1441`）；插件作者类型包 `@zcode-dev/plugin-api` 只有 `export type`、全部从 `@zcode/shared/extension-host` 与 zcode-protocol-v4 转出不手写第二份，四个子入口（根/`manifest`/`sessions`/`protocol-v4`），版本号与 `EXTENSION_API_VERSION` 被工程测试钉住相等（`packages/plugin-api/src/contract.ts:1-48`、`docs/plugins/extension-host.md:1359-1391`）。

## UI Plugin 机制

- UI Plugin 是普通插件加可交互页面：页面是 MCP Apps（官方 `@modelcontextprotocol/ext-apps`），业务数据由插件的 MCP 服务管理；注册、安装、启用、更新沿用普通插件流程，不需要单独 SDK（`UI_PLUGIN.md:18-20`）。
- 页面入口两种：工具结果带 `_meta.ui.resourceUri` 的内联页面，与清单 `ui.surfaces` 声明的会话侧栏面板（`UI_PLUGIN.md:24-25`、`:331`）。服务端必须实际注册 `ui://` 资源并返回 `text/html;profile=mcp-app`。
- Electron 沙箱复用 `packages/desktop/src/main/pluginSandbox/`：origin 与 partition 只由 `appIdentity`（按插件派生）决定，同一插件的页面共享存储、不同插件隔离；扩展视图复用同一沙箱，新增 `contentKind: "extension"` 且不填 `sessionId`（`docs/plugins/extension-host.md:516-518`、`:533`）。
- 作用边界：交互页面目前只用于桌面本地工作区；Web、手机远控与远程工作区保留普通 MCP 工具记录，不视为已支持交互面板；远程工作区的插件包在远端主机，本机扩展进程拿不到（`UI_PLUGIN.md:32`、`docs/plugins/extension-host.md:39`）。
- 资源与状态上界：HTML 资源上限 16 MiB、页面资源读取 8 MiB、初始工具结果 `structuredContent` 64 KiB / 页面元数据 16 KiB / `content` 32 KiB（超限字段省略并标记）、`widgetState` 快照合计 16 KiB 且只存宿主内存（`UI_PLUGIN.md:441`、`:160`、`:371`）。`widgetState` 是临时界面快照，不能当持久存储（`:436`）。

## 内置插件族（seed 与官方缓存）

- 官方插件定义集中在 `OFFICIAL_PLUGIN_DEFINITIONS`（17 项）：visualize 0.1.2、node-repl-host 0.7.0、android-emulator 0.1.1、browser-use 0.5.1、documents 0.2.2 / pdf 0.2.3 / presentations 0.2.2 / spreadsheets 0.2.2（四个 Office 插件由同一 map 生成）、image-search 0.1.1、ios-simulator 0.1.0、restore-legacy-sessions 0.1.0、plugin-creator 0.1.1、skill-creator 0.1.0、zcode-guide 0.3.0、design 0.7.2、computer-use 0.6.5、zcode-site 0.5.0（`apps/zcode-cli/packages/bootstrap/src/app/official-plugin-definitions.ts:128-531`）。
- 每项定义带 `version`、`rootCandidates`（入口旁候选目录）、`requiredSeedPaths`（缺任一项拒绝生成残缺缓存，防 seed 静默装出坏插件）、可选 `defaultEnabled`（仅内容型插件）、可选 `listing`（商店信息 seed，键名与 CDN 目录 schema 一致）、可选 `hostMcpServerNames`（宿主注入、不属于 manifest 的 MCP server，如 browser-use 与 computer-use 共用的 `node_repl`）、可选 `buildIdentityPath`（版本号不变但内容变化的构建身份）（`apps/zcode-cli/packages/bootstrap/src/app/official-plugin-definitions.ts:38-66`、`:214-240`、`:449-488`）。
- 默认启用集合有两处机械对照：bootstrap 侧从定义过滤 `defaultEnabled` 派生（`official-plugin-definitions.ts:537-541`），shared 侧手写 12 项并由单测对照（`packages/shared/src/plugin-marketplaces.ts:18-37`）。services 侧另有一份只含 5 项的子集清单（含旧聚合 id `document-skills`），注释要求与 definitions 保持一致但已与当前定义分叉（`packages/services/src/plugins/officialPluginCache.ts:6-18`）。
- seed 流程：启动时按 filesystem（入口旁目录）或 SEA（单文件可执行内嵌资源，前缀 `zcode-official-plugins/`）解析定义，在存储锁与每插件 seed 锁（共享 15 秒总预算）内把插件复制到 `cache/zcode-plugins-official/<name>/<version>/`：临时目录写入 → 校验可用性 → 写 `.zcode-plugin-seed.json` marker（记录版本、hash、buildIdentity）→ 原子替换（唯一 backup 目录、overlayfs EXDEV 特例先删后替）→ 并发赢家用 marker 二次检查直接复用（`apps/zcode-cli/packages/bootstrap/src/app/bundled-plugins.ts:39-42`、`:269-432`、`:755-811`、`:674-694`）。seed 顶层白名单固定 12 类目录（`.zcode-plugin`、`agents`、`commands`、`dist`、`docs`、`hooks`、`scripts`、`skills` 等），定义可加 `runtimeTopLevelPaths`（如 computer-use 的 `node_modules`）（`:44-61`、`:484`）。
- 降级与回退：seed 失败按 degraded 告警并回退到可用旧版本缓存（版本目录数字感知降序，跳过 `.backup`/`.seed-lock`/`.tmp-`）；但 android-emulator 与 computer-use 安全更新失败时宁可不注册也不用旧缓存（frame contract 随 wrapper 原子升级）（`apps/zcode-cli/packages/bootstrap/src/app/bundled-plugins.ts:719-753`、`:464-472`；扫描逻辑同 `packages/services/src/plugins/officialPluginCache.ts:53-59`、`:67-69`）。
- node-repl-host 是非面向用户的 seed 单元：无 skill、无 listing、不进市场，唯一职责是携带 Browser Use 与 Computer Use 共用的 `dist/mcp/server.js`，使任一能力插件单独启用都能拿到宿主（`official-plugin-definitions.ts:24-34`、`:174-193`）。

### 移动开发插件（android-emulator / ios-simulator）

两个官方插件把「model-driven 移动应用开发」投影为 skill + slash command + stdio MCP server 三件套：

- android-emulator（0.1.1，macOS/Windows；Linux 在 P0 明确不支持，`android_preflight` 报 unsupported host）：启用后加载 `.zcode-plugin/plugin.json`（元数据与 skill/command 路径）、`.mcp.json`（stdio MCP server）、`skills/android-dev/SKILL.md`（模型工作流）与 `commands/android-dev.md`（便捷 slash 命令）（`apps/zcode-cli/packages/android-emulator-plugin/README.md:11-16`、`:95-97`）。职能：无工程时创建最小 Kotlin + Jetpack Compose 应用；发现 Gradle roots/modules/variants/applicationId/APK 输出；Gradle wrapper 或 Gradle 构建；按 serial 复用已有设备/模拟器或新起 GUI 模拟器（`android_start_emulator` 不复用既有设备），install/launch/terminate/open URL/screenshot/logs 走 Android SDK 工具与 ADB；可选 UI 动作经 ADB + UI Automator（`README.md:58-65`、`:112-114`）。22 个 `android_*` MCP 工具（preflight/discover/create/build/build_and_run/设备与 AVD 生命周期/install/launch/terminate/open_url/screenshot/logs/ui_status…ui_keyevent）（`README.md:67-91`）。SDK 路径、默认 AVD、API level、build-tools、system image 变体/ABI、JDK 大版本经插件 userConfig 配置（`README.md:109-110`）。
- ios-simulator（0.1.0，仅 macOS，要求 `xcode-select` 的完整 Xcode 与已装 iOS Simulator runtime）：同样四件套（`.mcp.json` stdio + `skills/ios-dev/SKILL.md` + `commands/ios-dev.md`）（`apps/zcode-cli/packages/ios-simulator-plugin/README.md:11-16`、`:84-90`）。职能：无工程时创建最小 SwiftUI 应用；发现 project/scheme/bundle identifier；`xcodebuild` 为 iOS Simulator 构建；boot/show/install/launch/terminate/open URL/screenshot/logs 走 `simctl`；可选 UI 动作经隔离的 `idb` 后端（`README.md:52-59`）。19 个 `ios_*` MCP 工具（`README.md:61-82`）。
- 模型可见工具名经宿主归一化：server 名 `android-emulator`/`ios-simulator` 折叠为 `mcp__android_emulator__<tool>` 与 `mcp__ios_simulator__<tool>`，MCP server 侧仍实现原始工具名，宿主双向映射（`android-emulator-plugin/README.md:49-53`、`ios-simulator-plugin/README.md:48`）。SEA 构建会把官方插件清单改写为经内部 plugin host 从缓存目录拉起 MCP server、使用内嵌 Node 运行时；第三方插件不改写、保留自声明 `command`（`android-emulator-plugin/README.md:23-28`；seed 缓存与安全更新降级特例见上文「内置插件族」）。

## 技能（skills）：发现、注入与锁文件

- 技能是「`SKILL.md` 为核心的目录」，发现根每级双目录：`<base>/.zcode/skills`（原生，优先）与 `<base>/.agents/skills`（兼容别名，合并而非 fallback）；scope 分 `user`（home）与 `project`（工作目录及其 git worktree 上溯链），每根按 10 步进优先级（`apps/zcode-cli/packages/adapters/src/skills/roots.ts:8-11`、`:46-55`、`:74-96`、`:107-118`）。
- 发现根的汇合点：配置 `skills.roots`（extraRoots，按 project 作用域注入）+ 插件技能根（经插件发现产出、visualize 技能按门控过滤）+ bundled 技能根，全部并成 `extraResolvedRoots` 交给 Node skills adapter；`config.features.skill` 与 `config.skills.enabled` 双闸关闭时返回空（`apps/zcode-cli/packages/bootstrap/src/skills.ts:102`、`:108-139`）。用户/项目级停用走 `config.skillOverrides` 的 disabledPaths 过滤（`:9`、`:136`）。
- 优先级与覆盖（`docs/skills-product.md:83-89`）：Workspace > User > Extension，同名高优先级覆盖低优先级；Agent 对集合入口检查一层子目录，设置页保留分组目录遍历（`:79`）。会话启动只加载轻量元数据（name + description），不加载正文（`:81`）；激活后正文才进上下文（渐进披露）。
- 注入：上下文 Skills section 注入目标 `meta_user`，格式为按显示名排序的 `- <qualified name>: <description> (file: <path>)` 行；元数据预算默认 20000 字符、单条描述截 250 字符，超预算整体降级为仅名字 + 路径列表（`apps/zcode-cli/packages/core/src/context/sections/skills.ts:9-10`、`:30`、`:39-57`）。限定名 `qualifiedName` 为 `${pluginName}:${skill}`（插件技能带插件名空间，`apps/zcode-cli/packages/contracts/src/plugins/index.ts:261`），可裸名加载（`apps/zcode-cli/packages/core/src/context/sections/skills.ts:75-79`）。
- bundled-skills（内置技能包）：产品功能依赖的技能放在插件体系之外——`apps/zcode-cli/packages/bundled-skills/skills/`（当前只有 `dynamic-workflows`），不进商店、无启停开关、不可卸载、不进设置技能列表与 `$` 选择器，runtime 每次启动以 `source: "bundled"`、`scope: "system"` 发现（`apps/zcode-cli/packages/bundled-skills/README.md:3-10`）；开发/桌面直接读盘，SEA 启动时一次性解出到 `~/.zcode/cli/bundled-skills/<content-hash>/`（`:21-23`），任一文件缺失整包拒绝（`:27-29`）；发现汇入见 `apps/zcode-cli/packages/bootstrap/src/skills.ts:122-126`。
- `skills-lock.json`（仓库根）是开发期 vendoring 锁，不是运行时状态：记录 4 个从 GitHub 引入到 `.agents/skills/` 的外部技能（`agent-browser`、`ai-elements`、`dogfood`、`electron`），每项含 `source`（`vercel-labs/agent-browser` 等）、`sourceType: "github"` 与 `computedHash`（sha256）（`skills-lock.json:1-25`）。代码与脚本中没有它的运行时消费者。
- 数量上界：技能元数据注入的硬上界就是 20000 字符预算（超限降级不超发）；单技能描述 250 字符截断；无技能总数上限。

## 跨端同步与外部 Agent 导入

- 插件跨端同步走数据同步（data sync）通道，两类载体：inline 插件按目录整体同步（键为小写 `name@inline`），marketplace 插件走「来源镜像」——导出时按依赖闭包镜像本端 Personal Source 的本地目录类市场（生成镜像 `marketplace.json` + 插件文件，目录名由市场 id、manifest 内容与文件指纹派生），导入到对端后成为可用来源（`packages/services/src/plugin-sync/pluginSync.ts:11-34`、`packages/services/src/plugin-sync/pluginSyncService.ts:146-197`）。上界：单个 inline 插件目录与来源镜像归档共用 50 MiB 上限（`packages/shared/src/plugin-sync.ts:15`、`pluginSyncService.ts:74-84`）；导入不支持 overwrite（`pluginSyncService.ts:101-104`）；跨 marketplace 依赖的插件在列表阶段预检为 blocked（`cross-marketplace-dependency`，`:88-99`）。
- 远端语义：扩展代码只在桌面本机进程运行，远程工作区插件包留在远端主机，插槽与扩展视图在 Web/手机远控不显示；远程设备商店的版本门槛按本机 App 的 API 版本判断，仅为提示（`docs/plugins/extension-host.md:39-42`、`docs/plugins/plugin-publishing.md:195`）。
- 外部 Agent 兼容是导入的主要形态，覆盖三层：
  - 插件包：直接识别 `.claude-plugin/plugin.json`（优先级第二）与 `.codex-plugin/plugin.json`（第三）（`apps/zcode-cli/packages/adapters/src/plugins/index.ts:116-118`）。
  - 市场：内置 `claude-plugins-official` 目录来源（GitHub `anthropics/claude-plugins-official`），复用同一套市场协议，并对 Claude 市场条目做图标补全与缓存 enrich（`packages/shared/src/plugin-marketplaces.ts:49-57`、`apps/zcode-cli/packages/bootstrap/src/plugins.ts:504-515`、`apps/zcode-cli/packages/adapters/src/plugins/index.ts:67-69`）。
  - 技能目录：项目级与用户级同时扫描 `.claude` 生态的 `.agents/skills` 兼容目录（`apps/zcode-cli/packages/adapters/src/skills/roots.ts:11`、`:112-117`）；skills adapter 的清单探测同样覆盖 `.claude-plugin` 与 `.codex-plugin` 路径（`apps/zcode-cli/packages/adapters/src/skills/index.ts:32-33`）。
- 插件发的会话消息带 `source {kind:"extension", pluginId}`，桌面与手机统一显示「来自插件 X」，来源经能力位与协议校验拒绝伪造（`docs/plugins/extension-host.md:1226-1228`、`:1352`）。

## CLI 管理子命令面

桌面设置页之外，`zcode` CLI 自身提供插件/技能/命令的管理分发面。顶层命令分派在参数解析后的 switch：`help`、`version`、`app-server`（兼容别名 `agent-server`）、`doctor`、`login [zai|bigmodel]`、`logout`、`commands`、`plugin`/`plugins`、`skills`、`tui`（`apps/zcode-cli/packages/cli/src/run.ts:601-659`；帮助文案 `apps/zcode-cli/packages/i18n/src/locales/en-US.ts:10-26`）。另有一组不进严格参数解析的前置入口：`storage-migrate`、`__internal-search`、plugin host 自 re-exec、DWF 子进程，以及 `hooks`（预建立 workspace hook trust，契约见 mcp-hooks-commands.md「hooks trust CLI」）（`run.ts:306-358`）。无 command 时默认打开全屏 TUI；`--prompt`/`--target` 走 headless 单轮，`--resume <sessionId>`/`-c`/`--continue` 恢复持久会话（`run.ts:565-599`；`en-US.ts:29-55`）。

- `plugins`（别名 `plugin`）：`list [--json] [--available]`、`install <plugin>[@marketplace] [-s <scope>]`、`uninstall [--keep-data] [--force]`、`enable`、`disable [-a|--all]`、`update`、`validate <path>` 与 `marketplace add|list|remove|update`，scope 分 user（缺省）/project（`apps/zcode-cli/packages/cli/src/plugins-command.ts:28-44`）。能力实现与桌面设置页共用同一 bootstrap 层与 CLI 权威（设置页薄服务转发给 CLI agent 进程，见上文「安装、升级与生命周期」节）。
- `skills`：`list`（缺省）与 `inspect <name>`，走 bootstrap 的 `listZCodeSkills`/`inspectZCodeSkill`（`apps/zcode-cli/packages/cli/src/skills-command.ts:25-50`）。
- `commands`：`list`（缺省）与 `inspect <name>`，走 `listZCodeCustomCommands`/`inspectZCodeCustomCommand`（`apps/zcode-cli/packages/cli/src/commands-command.ts:27-52`）。
- `doctor` 检查运行时与打包假设（`run.ts:617-618`）；`login`/`logout` 管理共享 Z.AI 登录凭据，`--no-browser` 只打印 OAuth URL（`apps/zcode-cli/packages/cli/src/login-command.ts:17`、`en-US.ts:21-22`）。

## 数量与版本上界速查

| 项 | 上界 | 出处 |
| --- | --- | --- |
| 插件清单 name | 128 字符，`^[a-z0-9][a-z0-9._-]` 开头 | `apps/zcode-cli/packages/adapters/src/plugins/index.ts:125` |
| 插槽每插件条目 | composer.status 1 / sidePane.launcher 5 / nav.primary 1 / file.viewer 5 / composer.mention 3 | `docs/plugins/extension-host.md:880-888` |
| 插槽动态值 | text 40 字符、tooltip 200 字符 | `docs/plugins/extension-host.md:262` |
| `composer.mention` 候选 | ≤ 50 项，insertText ≤ 4000 字符 | `docs/plugins/extension-host.md:964` |
| `file.viewer` 扩展名 | 每条目 1–20 个 | `docs/plugins/extension-host.md:943` |
| 激活事务 | 10 秒超时整体回滚 | `docs/plugins/extension-host.md:684` |
| 扩展进程崩溃预算 | 5 分钟 3 次（退避 1/2/4s），探测 15s 判卡死 | `docs/plugins/extension-host.md:662-663` |
| 扩展日志缓冲 | 2000 条、单条 4KB | `docs/plugins/extension-host.md:1049`、`:1079` |
| 会话订阅 | 每插件 8 / 全局 32；镜像 8 MiB；事件 1 MiB；rows 200/页；列表 1000 行 | `docs/plugins/extension-host.md:1272` |
| 通知 | 标题 64 / 正文 240 字符；每插件每分钟 1 条、每天 20 条 | `docs/plugins/extension-host.md:1548-1549` |
| `settings.update` | ≤ 64 键、键名 128、字符串值 16384 字符 | `docs/plugins/extension-host.md:1498` |
| 技能元数据注入 | 20000 字符预算、描述 250 字符 | `apps/zcode-cli/packages/core/src/context/sections/skills.ts:9-10` |
| 插件同步归档 | 50 MiB | `packages/shared/src/plugin-sync.ts:15` |
| UI 页面资源 | HTML 16 MiB、资源读 8 MiB、工具结果 64/16/32 KiB、widgetState 16 KiB | `UI_PLUGIN.md:441`、`:160` |
| 扩展 API 版本 | `EXTENSION_API_VERSION` 1.4.0（2026-11-07 MR !3556 起） | `docs/plugins/extension-host.md:1441`、`docs/plugins/plugin-publishing.md:37` |
