# Pamu 技术文档

## 架构

- [Pamu 目标架构](architecture/overview.md)
- [ADR 0001 · Agent CLI 发现优先与受控应用内安装](adr/0001-use-user-agent-cli.md)
- [ADR 0002 · 内置精装 Provider 与通用 ACP 接入](adr/0002-two-track-provider-access.md)
- [ADR 0003 · 本地数据所有权与版本保护](adr/0003-local-data-ownership.md)
- [ADR 0004 · 轮次项合批流式持久化与工具输出上界分层](adr/0004-batched-turn-items-and-bounded-tool-output.md)
- [ADR 0005 · 线程硬删除、FTS5 检索与 1 GiB 历史存储配额](adr/0005-thread-storage-fts5-and-quota.md)
- [ADR 0006 · 轮次附件受管存储、权限模式与同工作区写租约](adr/0006-composer-attachments-permissions-and-write-lease.md)
- [ADR 0007 · 工作区文件边界、本机 Git CLI 协同与统一 CodeView 渲染](adr/0007-workspace-browser-and-local-git.md)
- [ADR 0008 · Rust 托管终端会话、背压重同步与 xterm.js 纯视图边界](adr/0008-integrated-terminal-pty-and-backpressure.md)
- [ADR 0009 · 离线脱敏诊断包、三平台签名门禁与 Tauri v2 自动更新](adr/0009-diagnostic-bundle-signing-and-updater.md)
- [ADR 0010 · 桌面 IPC 单源契约、统一命令入口与结构化失败协议](adr/0010-desktop-ipc-contracts-and-failure-protocol.md)
- [ADR 0011 · 受管 Worktree 单一事实源、执行根目录寻址与并发写隔离](adr/0011-managed-worktree-isolation-and-execution-root.md)
- [ADR 0012 · 工作区检查点、隐藏 Git Ref 捕获与安全文件恢复](adr/0012-workspace-checkpoints-and-file-restore.md)
- [ADR 0013 · Git 远端交付、PR 审查检查与关联线程](adr/0013-git-remote-delivery-and-pull-request-review.md)

## 协作

- [GitHub Issues](agents/issue-tracker.md)
- [Triage 标签](agents/triage-labels.md)
- [领域文档](agents/domain.md)

## 调研

- [参考项目能力地图](research/capabilities/README.md)（T3Code / ZCode / Kettu / LoopForge，按项目分目录、按能力域切分）
- [能力地图完备性审计](research/capabilities-completeness-audit.md)（2026-11-20，含逐平台差距清单与矩阵修正项）
- [Pamu 桌面实施顺序的依据](research/desktop-lifecycle-capabilities.md)
- [Pamu 桌面应用、Agent Runtime 与 Provider 的布局方案](research/desktop-runtime-layout.md)
- [AI 编码客户端前端依赖调研](research/frontend-stack-survey.md)
- [Pamu 前端依赖最终选型](research/frontend-stack-selections.md)
- [Tauri 2 能力调研](research/tauri-2.md)
- [第 02 步日志与 SQLite 依赖调研](research/stage-02-logging-and-sqlite.md)
- [桌面打包与 CI 审计](research/desktop-packaging-and-ci-audit.md)
- [Biome 配置与工程落地调研](research/biome-setup.md)

## 运维

- [发布、代码签名与坏版本撤回手册](operations/release-and-signing.md)

## 用户指南

- [安装、Provider 配置与排障指南](user/install.md)

## 规划

- [Pamu 桌面端实施顺序](ROADMAP.md)
