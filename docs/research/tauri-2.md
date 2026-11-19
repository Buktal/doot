# Tauri 2 能力调研

调研 Tauri 2 的官方推荐构建方式、项目结构与能力版图，作为 Doot 开发对齐官方实践的参考
事实核验于 2026-11，来源限定一手材料：v2.tauri.app 官方文档与 tauri-apps GitHub 组织仓库
撰写时 `tauri` crate dev 分支版本 2.12.6，Rust MSRV 1.90，出处 https://github.com/tauri-apps/tauri/blob/dev/Cargo.toml

## 一、官方推荐构建方式

### 1.1 脚手架与初始化

| 方式             | 说明                                                                                                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| create-tauri-app | 脚手架生成完整项目，等价命令 `npm create tauri-app@latest`、`yarn create tauri-app`、`pnpm create tauri-app`、`bun create tauri-app`、`cargo install create-tauri-app` 后 `cargo create-tauri-app` |
| tauri init       | 在已有前端项目内手动接入，`npx tauri init` / `bun tauri init` / `cargo tauri init` 等，交互式询问应用名、窗口标题、前端资源路径、devUrl 与前后置命令                                               |
| CLI 安装         | JS 侧安装 devDependency `@tauri-apps/cli`（napi-rs 预编译的 cli.rs），Rust 侧 `cargo install tauri-cli --locked`                                                                                   |

create-tauri-app 官方模板覆盖 vanilla、vue、svelte、react、solid、angular、preact 及各自 TypeScript 变体，另有 Rust 前端 yew、leptos、sycamore

出处 https://v2.tauri.app/start/create-project/ 与 https://github.com/tauri-apps/create-tauri-app

### 1.2 环境与版本要求

| 项目        | 要求                                                                                                                                                                                                     |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rust        | MSRV 1.90，官方插件仓库同样声明 Rust at least 1.90                                                                                                                                                       |
| Node.js     | 仅 JS 前端需要，官方要求安装 LTS 版本，未给出最低版本号                                                                                                                                                  |
| Windows     | Microsoft C++ Build Tools（MSVC）、Rust、WebView2（Win11 已预装，低版本系统经 Evergreen Bootstrapper 安装）、Node LTS                                                                                    |
| macOS       | 10.15 及以上，Xcode Command Line Tools                                                                                                                                                                   |
| Linux       | 主流发行版需 `libwebkit2gtk-4.1-dev`、`build-essential`、`curl`、`wget`、`file`、`libxdo-dev`、`libssl-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev`，v2 使用 webkit2gtk 4.1（对应 Ubuntu 22.04） |
| 平台支持    | Windows 10+、macOS 10.15+、iOS/iPadOS 9+、Android 7+（当前 8+），来源 tauri 仓库 README 平台表                                                                                                           |
| 移动 target | `rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android`（Android）与 `aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios`（iOS）                 |

出处 https://v2.tauri.app/start/prerequisites/ 、 https://github.com/tauri-apps/tauri/blob/dev/README.md 、 https://github.com/tauri-apps/plugins-workspace/blob/v2/README.md

### 1.3 CLI 核心命令

| 命令                                           | 用途                                               |
| ---------------------------------------------- | -------------------------------------------------- |
| `tauri dev`                                    | 调试运行，启动或等待前端 dev server 后编译运行应用 |
| `tauri build`                                  | 编译 release 版本并生成前端资源嵌入的产物          |
| `tauri bundle`                                 | 仅执行打包阶段生成安装包                           |
| `tauri init`                                   | 手动初始化 src-tauri                               |
| `tauri migrate`                                | v1 项目配置自动迁移到 v2                           |
| `tauri info`                                   | 输出环境与版本诊断信息                             |
| `tauri add` / `tauri remove`                   | 添加或移除官方插件并同步依赖与 capabilities        |
| `tauri icon`                                   | 由源图标生成全平台图标到 `icons/`                  |
| `tauri signer generate` / `tauri signer sign`  | 生成更新器签名密钥对、对更新产物签名               |
| `tauri android init` / `dev` / `build` / `run` | Android 项目初始化与开发构建                       |
| `tauri ios init` / `dev` / `build` / `run`     | iOS 项目初始化与开发构建                           |
| `tauri plugin new` / `init`                    | 创建插件项目骨架                                   |
| `tauri completions`                            | 生成 shell 补全脚本                                |

出处 https://v2.tauri.app/reference/cli/

### 1.4 打包产物

| 平台    | 产物                           | 说明                                    |
| ------- | ------------------------------ | --------------------------------------- |
| Windows | `.exe`（NSIS）与 `.msi`（WiX） | 经 `bundle.targets` 选择                |
| macOS   | `.app` 与 `.dmg`               | macOS Application Bundle                |
| Linux   | `.deb`、`.rpm`、`.AppImage`    | AppImage 运行需目标机满足 FUSE 相关条件 |
| Android | `.apk`、`.aab`                 | Google Play 用 `.aab`                   |
| iOS     | `.ipa`                         | App Store 分发需签名                    |

`bundle.targets` 取值 `all` 或格式列表，`tauri build` 与 `tauri bundle` 产物落在 `target/release/bundle/` 各子目录

出处 https://v2.tauri.app/distribute/

### 1.5 Windows 安装器细节

- WiX Toolset v3 产出 MSI，WiX 仅能在 Windows 上运行，MSI 安装依赖系统启用 VBSCRIPT
- NSIS 产出 `<name>-setup.exe`，在 ARM Windows 上 NSIS 本体经 x86 模拟运行
- WebView2 运行时分发经 `bundle.windows.webviewInstallMode` 控制，默认 `downloadBootstrapper`（联网下载安装），可选 `embedBootstrapper`（嵌入引导器）、`offlineInstaller`（嵌入离线安装器）、`skip`（跳过）或固定版本运行时
- 交叉编译场景可经 `TAURI_BUNDLER_TOOLS_GITHUB_MIRROR` 为打包工具配置镜像

出处 https://v2.tauri.app/distribute/windows-installer/

### 1.6 签名

| 平台      | 机制                                                                                                                                                                                                                                                              |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS     | `bundle.macOS.signingIdentity` 指定签名身份，环境变量 `APPLE_CERTIFICATE`（p12 的 base64）与 `APPLE_CERTIFICATE_PASSWORD`，公证需 `APPLE_ID`+`APPLE_PASSWORD`+`APPLE_TEAM_ID` 或 `APPLE_API_KEY`+`APPLE_API_ISSUER`，CI 无证书时可 ad-hoc 签名（identity 置 `-`） |
| Windows   | 经 `bundle.windows.certificateThumbprint`、`digestAlgorithm`、`timestampUrl` 走 signtool，或 Azure Key Vault（relic 工具）、Azure Artifact Signing（artifact-signing-cli），或自定义 `signCommand`                                                                |
| Linux RPM | 环境变量 `TAURI_SIGNING_RPM_KEY` 提供 ASCII-armored GPG 私钥，`TAURI_SIGNING_RPM_KEY_PASSPHRASE` 提供口令                                                                                                                                                         |

签名密钥类环境变量统一记录于 CLI 环境变量参考，包括 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`

出处 https://v2.tauri.app/distribute/sign/macos/ 、 https://v2.tauri.app/distribute/sign/windows/ 、 https://v2.tauri.app/reference/cli/#environment-variables

### 1.7 CI/CD 与发布

tauri-action 完成构建并可选创建 GitHub Release 上传产物，官方 GitHub 管道文档给出完整 workflow 示例

关键 inputs 如下，来源 https://github.com/tauri-apps/tauri-action

| Input                                                                            | 说明                                                                                           |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `projectPath`                                                                    | tauri 项目根相对路径，默认 `./`，monorepo 指向 src-tauri 所在目录，`--config` 相对路径按它解析 |
| `tagName` / `releaseName`                                                        | Release 标签与名称，支持 `__VERSION__` 占位符自动替换应用版本                                  |
| `releaseId` / `releaseDraft` / `prerelease` / `releaseBody` / `releaseCommitish` | 控制复用已有 Release、草稿与预发布状态                                                         |
| `tauriScript`                                                                    | 执行 Tauri CLI 的脚本，默认自动探测 `npm`/`pnpm`/`yarn`/`bun tauri`                            |
| `args`                                                                           | 传给 `tauri build` 的附加参数                                                                  |
| `uploadUpdaterJson`                                                              | 是否上传更新器 JSON，默认 `true`                                                               |
| `updaterJsonPreferNsis`                                                          | 同时存在 NSIS 与 MSI 产物时更新器 JSON 优先 NSIS，默认 `false`                                 |
| `generateReleaseNotes`                                                           | 使用 GitHub Release Notes API 生成说明                                                         |

官方示例矩阵：`macos-latest` 加 `--target aarch64-apple-darwin` 与 `--target x86_64-apple-darwin` 两路、`ubuntu-22.04`、`windows-latest`，workflow 需 `permissions: contents: write`，Ubuntu runner 需安装 `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf xdg-utils`，Rust 构建缓存用 `Swatinem/rust-cache@v2`，管道文档另含 ARM runner 编译说明

出处 https://v2.tauri.app/distribute/pipelines/github/

## 二、官方推荐项目结构

### 2.1 标准结构

官方默认布局为前端项目在上层、Rust 项目在 `src-tauri/`，目录如下

```plaintext
.
├── package.json
├── index.html
├── src/
│   └── main.js
└── src-tauri/
    ├── Cargo.toml
    ├── Cargo.lock
    ├── build.rs
    ├── tauri.conf.json
    ├── src/
    │   ├── main.rs
    │   └── lib.rs
    ├── icons/
    └── capabilities/
        └── default.json
```

| 文件                        | 职责                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `src-tauri/tauri.conf.json` | 主配置文件，也是 Tauri CLI 定位 Rust 项目的标记                                                                          |
| `src-tauri/capabilities/`   | capability 文件默认读取目录，前端可用的命令在此授权                                                                      |
| `src-tauri/icons/`          | `tauri icon` 命令默认输出目录，经 `bundle.icon` 引用                                                                     |
| `src-tauri/build.rs`        | 调用 `tauri_build::build()` 完成构建期装配                                                                               |
| `src-tauri/src/lib.rs`      | 应用 Rust 代码与移动端入口（`#[cfg_attr(mobile, tauri::mobile_entry_point)]`），移动构建将应用编译为库并由平台框架加载   |
| `src-tauri/src/main.rs`     | 桌面入口，`main` 中调用 `<lib-name>::run()`，官方建议不改此文件只改 lib.rs，`<lib-name>` 对应 Cargo.toml 的 `[lib].name` |
| `Cargo.lock`                | 应用项目应提交                                                                                                           |

纯 Rust 项目可仅保留 `src-tauri/` 作为顶层项目或 Cargo workspace 成员

出处 https://v2.tauri.app/start/project-structure/

### 2.2 前端边界

- Tauri 将前端当作静态站点托管：支持 SSG、SPA、MPA，不支持 SSR
- `build.frontendDist` 指向静态资源目录（相对 tauri.conf.json），构建时整个目录嵌入二进制；也可指向自定义协议或远程 URL
- `build.devUrl` 指向开发期 dev server，未配置时 CLI 运行内置 dev server 提供简易热重载
- `build.beforeDevCommand`、`build.beforeBuildCommand`、`build.beforeBundleCommand` 为生命周期 hook，执行时注入 `TAURI_ENV_PLATFORM`、`TAURI_ENV_ARCH`、`TAURI_ENV_FAMILY`、`TAURI_ENV_PLATFORM_VERSION`、`TAURI_ENV_TARGET_TRIPLE`、`TAURI_ENV_DEBUG`
- `app.withGlobalTauri` 为 `true` 时在 `window.__TAURI__` 注入 API 供无构建脚本的页面使用
- Vite 为官方推荐 SPA 工具链：`clearScreen: false`、`server.watch` 忽略 `src-tauri`、`envPrefix` 加 `TAURI_ENV_`、`build.target` 取 `chrome105`/`safari13`、移动真机调试需 `TAURI_DEV_HOST` 暴露 dev server 到内网 IP

出处 https://v2.tauri.app/start/frontend/ 与 https://v2.tauri.app/start/frontend/vite/

### 2.3 配置文件体系

- 主配置 `tauri.conf.json`，启用 Cargo feature 后可用 `config-json5` 的 JSON5 或 `config-toml` 的 TOML
- 平台覆盖文件 `tauri.<platform>.conf.json` 按 RFC 7396 合并，数组整体替换而非逐项合并
- `tauri.conf.json` 必须存在于 Cargo manifest 目录，CLI 沿目录向上查找的深度受 `TAURI_CLI_CONFIG_DEPTH` 控制
- `identifier` 必须为 reverse-DNS 字符串，`com.tauri.dev` 被 build 拒绝
- `version` 优先取配置文件，缺省回退 Cargo.toml 版本
- `capabilities/` 目录内文件默认全部启用；在配置 `app.security.capabilities` 显式列出后仅列出的生效

出处 https://v2.tauri.app/develop/configuration-files/

### 2.4 monorepo 场景

- `src-tauri/` 可作为独立 Cargo 项目或作为 workspace 成员，两种形态官方均支持
- 非 monorepo 的单仓多包场景，官方 tauri-action 经 `projectPath` 指向 src-tauri 所在子目录构建，CLI 向上查找配置的深度经 `TAURI_CLI_CONFIG_DEPTH` 调整
- CI 中 Rust 缓存按 workspace 拆分时经 `Swatinem/rust-cache` 的 workspaces 参数声明路径，官方管道示例使用该 action 做缓存
- hooks 命令的 cwd 默认为 tauri.conf.json 所在目录，`BeforeDevCommand` 结构支持显式 `cwd` 与 `wait`

出处 https://v2.tauri.app/start/project-structure/ 与 https://v2.tauri.app/reference/config/

### 2.5 与本仓库现状对照

本仓库为 monorepo 布局：前端工程在 `apps/desktop/`（`index.html`、`ui/`、`vite.config.ts`），Rust 壳在 `apps/desktop/src-tauri/`，与 `core/` 各 crate 同属根 Cargo workspace（对应 2.4 的 workspace 形态）

| 现状                                                                                                                                      | 对照结论                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `src-tauri/` 含 `capabilities/default.json`、`icons/`、`build.rs`、`src/lib.rs` + `src/main.rs`                                           | 与官方结构逐项一致                                                           |
| Cargo.toml `[lib] name = "doot_lib"`、crate-type 含 staticlib 与 cdylib                                                                   | 对应官方模板为移动端预留的库形态                                             |
| `build.beforeDevCommand` / `beforeBuildCommand` 均先 `bun run build:claude` 再进入前端命令，`devUrl` 为 1420、`frontendDist` 为 `../dist` | 符合官方 Vite 推荐配置，bun 为官方受支持包管理器；构建前先产出 Claude 桥资源 |
| `bundle.resources` 将 `core/adapters/claude/bridge/dist/claude-bridge.mjs` 映射到包内 `providers/`                                        | 桥以打包资源随应用分发，运行时经资源路径解析                                 |
| `app.security.csp` 为 `null`                                                                                                              | 官方默认值即不注入 CSP，但官方建议生产显式配置 CSP（见 3.9）                 |
| `capabilities/default.json` 仅授权 `core:default` 与 `opener:default`                                                                     | 权限按需开（见 3.8），dialog 等插件权限随功能接入                            |
| `bundle.targets` 为 `"all"`                                                                                                               | 生成当前平台全部格式产物，发布时可按需收敛                                   |

## 三、能力版图

### 3.1 架构与进程模型

- crate 体系：`tauri` 汇总运行时与 API，`tauri-runtime` 是与底层 WebView 库的粘合层，`tauri-runtime-wry` 落到 WRY 实现，`tauri-macros`/`tauri-codegen`/`tauri-utils`/`tauri-build` 承担宏、资产嵌入压缩、配置解析与构建期装配，`tauri-bundler`/`tauri-cli` 承担打包与 CLI，npm 包经 napi-rs 包装 cli.rs
- 上游 crate：TAO 为 winit fork 承担窗口与菜单托盘，WRY 为 WebView 抽象层，覆盖 Windows WebView2、macOS/iOS WKWebView、Linux WebKitGTK 与 Android System WebView
- 应用不打包浏览器引擎，编译产物动态链接系统 WebView，最小应用可小于 600KB
- 进程模型：Rust 主进程承载应用逻辑，WebView 渲染在系统 WebView 进程，双端经 IPC 消息通信

出处 https://v2.tauri.app/concept/architecture/ 与 https://v2.tauri.app/concept/process-model/

### 3.2 IPC command 体系

- `#[tauri::command]` 定义命令，前端 `invoke('cmd', { args })` 调用，参数名 camelCase 自动映射 Rust snake_case，可用 `rename_all` 调整
- 命令参数支持注入类型：`tauri::State<'_,T>`、`AppHandle`、`WebviewWindow` 等由框架按类型提供
- async 命令经 `tauri::async_runtime` 在线程池执行避免阻塞主线程；返回 `Result<T, E>` 时 E 实现 Serialize，惯例用 thiserror 定义错误枚举
- 原始字节通道：`tauri::ipc::Request` 读取原始 body 与 headers，命令返回 `tauri::ipc::Response` 跳过 JSON 序列化
- 流式回传：`tauri::ipc::Channel` 为官方推荐机制，命令持 channel 持续 `send`，前端 `invoke` 传入 `Channel` 实例经 `onmessage` 接收，适合进度与长输出场景

出处 https://v2.tauri.app/develop/calling-rust/

### 3.3 事件系统

- `emit` 广播到全部 target，`emitTo` 定向到指定 target，Rust 另有 `emit_filter`；事件名仅允许字母数字与 `-`、`/`、`:`、`_`
- v2 事件按 target 路由（`EventTarget` 模型）：JS `event.listen()` 不指定 target 时等价于 `listen_any`（接收所有事件），`WebviewWindow.listen` 只接收定向到自身的事件；Rust `listen_global` 已更名 `listen_any`
- payload 仅支持 JSON 可序列化数据且无类型安全，需要类型安全或流式时官方主推 command 与 Channel

出处 https://v2.tauri.app/develop/calling-frontend/ 与 https://v2.tauri.app/start/migrate/from-tauri-1/

### 3.4 状态管理

- `app.manage(T)` 注册全局状态，命令与 setup 中以 `State<'_, T>` 注入，类型不匹配为运行时错误
- 跨线程可变共享依赖内部可变性，以 `Mutex`/`RwLock` 包裹

出处 https://v2.tauri.app/develop/state-management/

### 3.5 窗口、托盘与菜单

- 多窗口：配置 `app.windows` 数组、Rust `WebviewWindowBuilder` 或 JS `WebviewWindow` 创建；单窗口多 webview 经 `unstable` feature 的 multiwebview 支持
- 系统托盘：启用 Cargo feature `tray-icon` 后经 `TrayIconBuilder` 创建，支持菜单、菜单事件与图标事件；Linux 依赖 appindicator，环境变量 `TAURI_LINUX_AYATANA_APPINDICATOR` 强制 ayatana 实现
- 菜单：`Menu`/`MenuItem`/`CheckMenuItem`/`IconMenuItem`/`PredefinedMenuItem`/`Submenu` 组装，`menu.setAsAppMenu()` 或 `setAsWindowMenu()` 挂载，事件经 `on_menu_event` 处理；macOS 顶层项必须是 Submenu
- 自定义标题栏：`decorations: false` + HTML 属性 `data-tauri-drag-region`（仅直接挂载的元素生效）+ `core:window:allow-close`、`allow-minimize`、`allow-toggle-maximize`、`allow-start-dragging` 权限；也可用 `startDragging` 手动实现

出处 https://v2.tauri.app/learn/system-tray/ 、 https://v2.tauri.app/learn/window-menu/ 、 https://v2.tauri.app/learn/window-customization/

### 3.6 官方插件

插件提供 Rust 能力 + JS API + ACL 权限三件套，Rust crate 名 `tauri-plugin-<name>`，npm 包名 `@tauri-apps/plugin-<name>`，`tauri add <plugin>` 自动完成依赖与 capabilities 接入

桌面三平台（Windows/macOS/Linux）齐备：autostart、cli、clipboard-manager、deep-link、dialog、fs、global-shortcut、http、localhost、log、notification、opener、os、persisted-scope、positioner、process、shell、single-instance、sql、store、stronghold、updater、upload、websocket、window-state

移动端专属：barcode-scanner、biometric、geolocation、haptics、nfc、torch
跨端覆盖存在部分未知项（如 fs、global-shortcut 移动端标注 Unknown/Untested），完整支持矩阵见插件仓库 README

对 Doot 直接相关的插件：shell（子进程）、single-instance、log、dialog、fs、opener、window-state、updater

出处 https://v2.tauri.app/plugin/ 与 https://github.com/tauri-apps/plugins-workspace/blob/v2/README.md

### 3.7 子进程与 sidecar，接入 Agent 子进程的关键路径

- 打包随附的外部二进制经 `bundle.externalBin` 声明，文件按 `<name>-<target-triple>` 命名（如 `my-sidecar-x86_64-pc-windows-msvc.exe`），构建时只打包当前 target 的副本
- 子进程统一走 shell 插件，v1 的 `tauri::api::process::Command` 与 shell scope 已移除
- Rust 侧：启用 `tauri-plugin-shell` 的 `ShellExt` 后 `app.shell().sidecar("my-sidecar")` 构造命令，`spawn()` 返回事件接收器与子进程句柄，stdout/stderr 经事件流回传
- JS 侧：`@tauri-apps/plugin-shell` 的 `Command.sidecar()`
- 权限：capability 中声明 `shell:allow-execute` 或 `shell:allow-spawn`，并以 args validator 约束可执行文件名与参数格式，防止前端任意拼接命令
- 构建期 Windows 会自动签名 sidecar，可用 `TAURI_SKIP_SIDECAR_SIGNATURE_CHECK` 跳过

对 Doot 的映射：Codex/Claude 等 Agent 子进程以 sidecar 随包分发，Rust 侧 spawn 并流式读取输出，审批与线程状态经 command/Channel 回传前端

出处 https://v2.tauri.app/develop/sidecar/ 、 https://v2.tauri.app/learn/sidecar-nodejs/ 、 https://v2.tauri.app/plugin/shell/

### 3.8 权限模型 ACL 三层

| 层         | 载体                                                              | 说明                                                                                                                                  |
| ---------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| capability | `src-tauri/capabilities/*.json` 或 `.toml`                        | 将 window/webview 标签集合映射到权限集，`windows` 字段支持 glob（如 `admin-*`），`platforms` 字段限定 linux/windows/macos/android/ios |
| permission | `<plugin>:default`、`<plugin>:allow-<cmd>`、`<plugin>:deny-<cmd>` | 核心能力形如 `core:window:default`，插件默认仅 `default` 权限可用                                                                     |
| scope      | 权限实例的 `allow`/`deny` 上下文                                  | 同一权限可附带路径、URL、命令参数等细粒度边界，deny 优先于 allow                                                                      |

- runtime authority 在运行时校验请求的 window、origin、命令与 scope 后才放行
- capability 经 tauri-build/codegen 编译进二进制，构建产物在 `gen/schemas/` 生成对应 JSON Schema 供编辑器校验

出处 https://v2.tauri.app/security/capabilities/ 、 https://v2.tauri.app/security/permissions/ 、 https://v2.tauri.app/security/scope/ 、 https://v2.tauri.app/security/runtime-authority/

### 3.9 安全模型

- CSP：`app.security.csp` 默认 `null` 即不注入，官方建议显式配置；配置后 Tauri 自动注入自身脚本的 nonce/hash，可用 `dangerousDisableAssetCspModification` 关闭该改写
- asset 协议：`app.security.assetProtocol` 的 `enable` 与 `scope`（FsScope glob）控制 `asset://` 访问边界，Windows 下为 `http://asset.localhost`
- 生产 origin：Windows 为 `http://tauri.localhost`，macOS/Linux 为 `tauri://localhost`；`useHttpsScheme` 可切回 https，v2 相对 v1 的 `https://tauri.localhost` 发生改变，影响 IndexedDB/LocalStorage 归属
- 远程内容：不建议 WebView 直接加载远程 URL，确需放行远程页面访问 IPC 时用 `dangerousRemoteDomainIpcAccess` 显式声明
- isolation 模式：`app.security.pattern.use` 置 `isolation` 后，隔离应用运行在 sandbox iframe 并拦截全部 IPC，消息以 AES-GCM（经 SubtleCrypto）加密桥接；默认模式为 brownfield
- 更新器生产环境强制 TLS（见 3.10）；Tauri 各 minor/major 版本经第三方安全审计，v2 审计报告见仓库 audits 目录

出处 https://v2.tauri.app/security/csp/ 、 https://v2.tauri.app/security/asset-protocol/ 、 https://v2.tauri.app/concept/inter-process-communication/isolation/

### 3.10 自动更新

- 密钥：`tauri signer generate` 生成签名密钥对，CI 经环境变量 `TAURI_SIGNING_PRIVATE_KEY` 与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 注入私钥
- 产物：`bundle.createUpdaterArtifacts` 置 `true` 生成更新包与 `.sig` 签名，Linux 为 AppImage 的 tar.gz，macOS 为 app 的 tar.gz，Windows 为 MSI 与 NSIS 的 zip，从 v1 迁移时置 `"v1Compatible"`
- 配置：`plugins.updater.pubkey` 必填（公钥字符串而非文件路径），`endpoints` 为 URL 数组，生产强制 TLS，非 2XX 才尝试下一 endpoint；URL 支持占位符 `{{current_version}}`、`{{target}}`、`{{arch}}`
- 服务协议：静态 JSON（字段 `version`、`platforms`、`signature` 等，适合 S3 与 GitHub Release 托管）或动态服务器（无更新回 204，有更新回 200 与 JSON，字段含 `url`、`version`、`signature`），可自定义请求头、超时与代理，也可覆盖版本比较逻辑实现回滚
- 安装：Windows `installMode` 取 `passive`（默认与推荐）、`basicUi`、`quiet`，Windows 执行 install 后应用自动退出属安装器限制
- 权限：`updater:default` 含 check、download、install 相关命令
- v2 中 updater 是插件，v1 为内置，迁移时移入 `plugins.updater` 并加 `createUpdaterArtifacts`

出处 https://v2.tauri.app/plugin/updater/

### 3.11 移动端现状

- 初始化与开发：`tauri android init`、`tauri ios init`，`tauri android dev --open` 打开 Android Studio / Xcode，真机调试需 `TAURI_DEV_HOST` 让设备访问前端 dev server
- 多窗口移动端可用：Android 经 Activity Embedding（要求 Android 12L+）、iOS 经 UIScene（要求 iOS 13+），运行时用 `app.supportsMultipleWindows` 检测，前端建窗口需 `core:webview:allow-create-webview-window` 权限
- 插件与桌面端能力差异明显：托盘、single-instance、updater、window-state、positioner、autostart 等不支持移动端，接入前查各插件支持矩阵
- 应用入口形态：移动构建将应用编为库并经平台框架加载，因此官方要求把代码放 lib.rs 并标注 `mobile_entry_point`

出处 https://v2.tauri.app/learn/mobile-multiwindow/ 、 https://v2.tauri.app/start/prerequisites/ 、 https://v2.tauri.app/plugin/

### 3.12 调试、日志与测试

- `tauri dev` 为 debug 构建默认启用 devtools，Rust 侧 `window.open_devtools()` 可编程打开；release 启用需 `devtools` feature，macOS 走系统私有 API，有 App Store 风险
- 条件编译惯例：`cfg(dev)`、`debug_assertions` 区分调试行为
- WebView 原生调试：Windows 用 Edge DevTools，macOS 用 Safari Web Inspector
- 日志：log 插件提供可配置日志（级别与输出目标），另有 CrabNebula DevTools 可视化调试工具
- 测试：`tauri-driver` 提供 WebDriver 协议接入（可配合 Selenium、WebdriverIO），官方另有 mock Tauri API 的前端单测方案

出处 https://v2.tauri.app/develop/debug/ 、 https://v2.tauri.app/plugin/logging/ 、 https://v2.tauri.app/develop/tests/webdriver/

### 3.13 体积优化

- 不随包浏览器引擎，官方口径最小应用小于 600KB
- `build.removeUnusedCommands` 构建时按 ACL 剔除未使用的插件命令，要求 tauri 2.4 与 tauri-plugin 2.1
- release profile 官方建议：`codegen-units = 1`、`lto = true`、`opt-level = "s"`、`panic = "abort"`、`strip = true`

出处 https://v2.tauri.app/concept/size/

## 附：v1 与 v2 关键差异

| 维度           | v1                                          | v2                                                                   |
| -------------- | ------------------------------------------- | -------------------------------------------------------------------- |
| 前端调用       | `@tauri-apps/api/tauri`                     | 更名 `@tauri-apps/api/core`                                          |
| API 分包       | 全部 API 在 `@tauri-apps/api`               | 非核心模块拆到 `@tauri-apps/plugin-*`                                |
| 能力开关       | `tauri.allowlist`                           | capabilities + permissions + scope 的 ACL 体系                       |
| 配置结构       | `tauri.*`、`build.distDir`、`build.devPath` | `app.*`、`build.frontendDist`、`build.devUrl`，需补 `mainBinaryName` |
| 子进程         | `tauri::api::process::Command`              | shell 插件                                                           |
| HTTP           | `@tauri-apps/api/http`                      | http 插件                                                            |
| 更新器         | 内置 `tauri.updater`                        | `tauri-plugin-updater` 插件 + `createUpdaterArtifacts`               |
| 托盘           | `SystemTray` API 与 `system-tray` feature   | `TrayIconBuilder` 与 `tray-icon` feature                             |
| 事件           | 按 source 路由，`listen_global`             | 按 target 路由，`emit` 广播、`emitTo` 定向、`listen_any`             |
| Window 类型    | `Window`                                    | `WebviewWindow`（多 webview 在 unstable feature）                    |
| Windows origin | `https://tauri.localhost`                   | `http://tauri.localhost`，可用 `useHttpsScheme` 恢复 https           |
| CLI 环境变量   | `TAURI_PRIVATE_KEY`、`TAURI_PLATFORM` 等    | 更名 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_ENV_*` 等                   |
| 移动端         | 无                                          | 一等支持（android/ios 命令与 mobile_entry_point）                    |

迁移工具 `tauri migrate` 自动处理配置与部分 API 迁移，迁移总表见官方文档

出处 https://v2.tauri.app/start/migrate/from-tauri-1/

## 四、未在官方来源确认的事项

- Node.js 最低版本号：官方 prerequisites 仅要求安装 LTS 版本，未给出具体最低版本，本文如实标注
- 其余关键论断均已对应到来源列表中的一手出处

## 来源列表

官方文档，站点为 v2.tauri.app

- https://v2.tauri.app/start/create-project/
- https://v2.tauri.app/start/prerequisites/
- https://v2.tauri.app/start/project-structure/
- https://v2.tauri.app/start/frontend/
- https://v2.tauri.app/start/frontend/vite/
- https://v2.tauri.app/start/migrate/from-tauri-1/
- https://v2.tauri.app/concept/architecture/
- https://v2.tauri.app/concept/process-model/
- https://v2.tauri.app/concept/size/
- https://v2.tauri.app/concept/inter-process-communication/
- https://v2.tauri.app/concept/inter-process-communication/isolation/
- https://v2.tauri.app/develop/configuration-files/
- https://v2.tauri.app/develop/calling-rust/
- https://v2.tauri.app/develop/calling-frontend/
- https://v2.tauri.app/develop/sidecar/
- https://v2.tauri.app/develop/state-management/
- https://v2.tauri.app/develop/plugins/
- https://v2.tauri.app/develop/debug/
- https://v2.tauri.app/develop/tests/webdriver/
- https://v2.tauri.app/security/
- https://v2.tauri.app/security/permissions/
- https://v2.tauri.app/security/scope/
- https://v2.tauri.app/security/capabilities/
- https://v2.tauri.app/security/csp/
- https://v2.tauri.app/security/asset-protocol/
- https://v2.tauri.app/security/runtime-authority/
- https://v2.tauri.app/distribute/
- https://v2.tauri.app/distribute/windows-installer/
- https://v2.tauri.app/distribute/sign/macos/
- https://v2.tauri.app/distribute/sign/windows/
- https://v2.tauri.app/distribute/pipelines/github/
- https://v2.tauri.app/learn/system-tray/
- https://v2.tauri.app/learn/window-menu/
- https://v2.tauri.app/learn/window-customization/
- https://v2.tauri.app/learn/mobile-multiwindow/
- https://v2.tauri.app/learn/sidecar-nodejs/
- https://v2.tauri.app/learn/security/using-plugin-permissions/
- https://v2.tauri.app/plugin/
- https://v2.tauri.app/plugin/updater/
- https://v2.tauri.app/plugin/shell/
- https://v2.tauri.app/plugin/logging/
- https://v2.tauri.app/reference/cli/
- https://v2.tauri.app/reference/config/
- https://v2.tauri.app/reference/acl/capability/

官方仓库，均为 GitHub tauri-apps 组织

- https://github.com/tauri-apps/tauri，含 README 平台表、dev 分支 Cargo.toml 的 MSRV、ARCHITECTURE.md 与 audits 目录
- https://github.com/tauri-apps/plugins-workspace，v2 分支 README 含插件支持矩阵与 MSRV 声明
- https://github.com/tauri-apps/tauri-action，README 含 inputs 清单与示例 workflow
- https://github.com/tauri-apps/create-tauri-app，脚手架
- https://raw.githubusercontent.com/tauri-apps/tauri/dev/Cargo.toml，声明 rust-version = 1.90
