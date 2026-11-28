# Doot

Doot 是基于 Tauri 的本地桌面 Agent 工作台，目前处于 **Early Preview** 阶段。

[下载最新版本](https://github.com/Buktal/Doot/releases/latest) · [安装与排障指南](docs/user/install.md) · [反馈 Bug](https://github.com/Buktal/Doot/issues/new?template=bug_report.yml) · [功能建议](https://github.com/Buktal/Doot/discussions/categories/ideas) · [技术文档](docs/README.md)

## 核心能力

- **本地优先与数据所有权**：线程历史、应用设置与敏感凭据均存放在本机 `Doot 用户数据目录`，不中转 Token，也不联网上传对话或源码；内置高版本数据库/设置保护与安全退出子进程回收。
- **五家内置精装 Provider + 通用 ACP**：开箱支持 **Claude Code**、**Codex**、**Google Antigravity**、**OpenCode 2.x** 与 **Pi**，同时支持接入任意兼容 **ACP（Agent Client Protocol）** 的本地命令并按握手动态协商能力。
- **多实例隔离与一键安装**：优先复用本机已有 CLI 与登录态，支持应用内一键安装/原地升级、手动指定可执行文件路径，以及同一 Provider 下的多账号 `Provider 实例` 隔离与独立受限凭据存储。
- **工作区文件浏览、Diff 与本地 Git 操作**：在统一工作区路径边界内支持文件树检索与只读预览、本地变更列表、统一/分栏 Diff、分支切换、按文件暂存与本地提交，写入轮次期间由写租约串行保护工作区。
- **集成 PTY 终端**：在当前工作区按需启动宿主托管的本地交互式终端会话，支持多标签、缩放、有界滚动历史与退出自动回收。
- **离线脱敏诊断包与 Ed25519 自动更新**：按严格白名单离线生成 ≤ 10 MiB 的脱敏 `诊断包`（`.zip`），绝不含凭据、对话库正文或工作区源码；应用内自动更新强制执行 Tauri v2 Ed25519 密码学验签与安全退出交接。

## 下载与安装

从 [GitHub Releases](https://github.com/Buktal/Doot/releases/latest) 下载对应平台安装包：

| 平台                            | 交付格式                                                     | 说明                                                        |
| ------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------- |
| Windows x64                     | `Doot_<version>_x64-setup.exe`（NSIS）                       | 仅当前用户安装，支持自选目录与应用内自动更新                |
| macOS Apple Silicon             | `Doot_<version>_aarch64.dmg`                                 | 拖入「应用程序」运行，支持应用内自动更新                    |
| macOS Intel                     | `Doot_<version>_x64.dmg`                                     | 拖入「应用程序」运行，支持应用内自动更新                    |
| Ubuntu x64（24.04 / 26.04 LTS） | `Doot_<version>_amd64.deb` / `Doot_<version>_amd64.AppImage` | `.deb` 用于系统包管理器首装；`.AppImage` 支持应用内自动更新 |

> Early Preview 阶段尚未启用商业 OS 代码签名证书。关于 `SHA256SUMS` 校验、Windows SmartScreen / macOS Gatekeeper 首次运行放行以及五家 Provider 的前置准备，请先查阅 [安装、Provider 配置与排障指南](docs/user/install.md)。

## 反馈与社区

- **问题反馈（Bug）**：前往 [GitHub Bug 报告表单](https://github.com/Buktal/Doot/issues/new?template=bug_report.yml)。提交时建议附带界面显示的 `Doot 错误编号` 以及在应用内预览后离线导出的脱敏 `诊断包`（`.zip`），也可以直接从应用顶栏「帮助与关于」菜单或失败提示卡片一键打开预填表单。
- **功能建议（Ideas）**：前往 [GitHub Discussions · Ideas](https://github.com/Buktal/Doot/discussions/categories/ideas) 提出改进想法或新能力建议。

## 本地开发与测试

本地源码运行需要 Rust 稳定版、Bun，以及系统 Node.js 24+（用于构建和运行 Claude Code SDK 桥接进程）。

```sh
# 安装依赖并启动桌面开发模式（自动先执行 build:claude，再启动前端与 Rust 宿主）
bun install
bun run tauri dev
```

常用校验与构建命令（在仓库根目录执行）：

```sh
# 1. 构建 Claude 桥接产物（Rust 工作区回放测试依赖此产物）
bun run build:claude

# 2. 运行 Rust 全工作区测试（含各 Provider 本地协议回放）
cargo test --locked --workspace

# 3. 校验 Rust -> TypeScript 契约生成物新鲜度
bun run build:contracts

# 4. 运行前端与脚本单元测试、设计令牌校验、代码检查与生产构建
bun test
bun run check:design
bun run lint
bun run build
```

补充说明：

- 真实 Claude CLI 端到端测试默认忽略，需手动执行：`cargo test -p doot-adapter-claude -- --ignored`。
- 本机打包可在仓库根执行 `bun install --frozen-lockfile && bun run tauri build`；发布、签名与自动更新运维流程见 [发布、代码签名与坏版本撤回手册](docs/operations/release-and-signing.md)。

## 文档

- [安装、Provider 配置与排障指南](docs/user/install.md)
- [发布、代码签名与坏版本撤回手册](docs/operations/release-and-signing.md)
- [技术文档索引](docs/README.md)

## 开源协议

本仓库源码基于 [MIT License](LICENSE) 开源。

## 致谢

部分设计参考了以下开源项目：

[T3Code](https://github.com/pingdotgg/t3code) · [ZCode](https://github.com/zai-org/ZCode) · [LoopForge](https://github.com/Tencent/LoopForge) · [Kettu](https://github.com/kettuAI/kettu)
