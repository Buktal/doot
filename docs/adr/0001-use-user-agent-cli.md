# 使用用户安装的 Agent CLI

状态：已接受，适配器实现与此一致。

Doot 接入 Claude Code、Codex、OpenCode 和 Pi 时，使用用户安装的 CLI，安装和更新由用户负责。Doot 从实例的可执行文件路径或宿主 `PATH` 发现 CLI，认证由 CLI 及其配置管理。这使桌面包的体积独立于四个 Provider 的原生运行时，也让用户可以沿用已有配置。
