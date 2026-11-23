# Doot

Doot 是基于 Tauri 的桌面 Agent 客户端。

## 本地运行

Claude Code、Codex、OpenCode 和 Pi 使用用户已有的安装。从 `PATH` 查找 CLI，也可在创建线程时填写可执行文件路径。OpenCode 可改为连接现有服务 URL。Claude 的 SDK 桥接进程使用系统 Node.js 24 或更新版本。

```sh
bun install
bun run tauri dev
```

`tauri dev` 先执行 `bun run build:claude` 构建 Claude 桥，再启动前端 dev server 与 Rust 宿主。

## 安装包

在目标系统的仓库根目录执行 `bun install --frozen-lockfile` 和 `bun run tauri build`。Windows x64 生成 NSIS 安装程序，macOS 为当前架构生成 DMG，Ubuntu 24.04 x64 生成 DEB。通过 `--target` 指定 Rust 目标时，产物目录为 `target/<目标>/release/bundle/`。默认使用 `target/release/bundle/`。

[桌面打包工作流](.github/workflows/desktop-packages.yml)为 Windows x64、macOS 两种架构和 Ubuntu x64 生成测试包。各产物提供源码 revision、版本和 SHA-256。对外发布前准备 Windows 代码签名身份、macOS Developer ID Application 证书和公证凭据，按[桌面端实施顺序](docs/ROADMAP.md)第 29 步接入发布流程。

## 测试与校验

- 协议回放与 Runtime 测试：先在仓库根执行 `bun run build:claude`（回放依赖桥产物与系统 Node），再执行 `cargo test --workspace`，各 Provider 工作包的本地协议回放默认包含在内。真实 Claude CLI 的端到端测试需手动执行：`cargo test -p doot-adapter-claude -- --ignored`。
- 修改 Rust 契约后在仓库根执行 `bun run build:contracts` 重新生成 TS 契约，CI 以 git diff 校验两处生成物的新鲜度。
- 前端检查：`bun run lint`（Biome）与 `bunx tsc -b`。

[技术文档索引](docs/README.md)

## 致谢

部分设计参考了以下开源项目：

[T3Code](https://github.com/pingdotgg/t3code) · [ZCode](https://github.com/zai-org/ZCode) · [LoopForge](https://github.com/Tencent/LoopForge) · [Kettu](https://github.com/kettuAI/kettu)
