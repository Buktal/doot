# Doot

Doot 是基于 Tauri 的桌面 Agent 客户端。

## 本地运行

Claude Code、Codex、OpenCode 和 Pi 使用用户已有的安装。从 `PATH` 查找 CLI，也可在创建线程时填写可执行文件路径。Claude 的 SDK 桥接使用系统 Node.js 24 或更新版本。OpenCode 也可填写现有服务 URL。

```sh
bun install
bun run tauri dev
```

在仓库根目录先执行 `bun run build:claude`，再执行 `cargo test -p doot-agent-runtime`——各 Provider 的本地协议回放默认包含在内（依赖系统 Node）。真实 Claude CLI 的端到端测试仍需手动：`cargo test -p doot-agent-runtime -- --ignored`。

[技术文档索引](docs/README.md)
