# 双轨 Provider 接入

状态：已接受，深度轨道四家与广度轨道十七条声明均已落地（`core/adapters/src/catalog.rs`）。

深度轨道为 Claude Code、Codex、OpenCode、Pi 各自维护原生适配器，覆盖协议全部能力；后续 ZCode 以同样的独立工作包接入，验证后再落地。广度轨道用一个 `AcpAdapter` 接入大厂与主流 ACP agent：每家只有一条目录声明（bin 与 ACP 参数），运行时行为由同一适配器提供，首批为 Gemini、Copilot、Qwen、Kimi、CodeBuddy、Grok、IBM Bob、Mistral Vibe、Antigravity、Qoder，随后纳入 Cursor、Amp、Junie、MiniMax、DeepSeek（官方 `--profile acp` 已含会话持久化，故不再走独立工作包）、Oh My Pi、Hermes。

ACP v1 稳定面已覆盖会话建立、恢复、流式文本、权限审批、取消与进程监管，足以承载 Doot 的轮次契约；文本流之外的 update 暂不映射，待 UI 消费时扩展。权限请求统一映射为审批交互，选项 ID 原样往返。能力表是目录常量，不按 agent 版本协商，出现真实差异时再引入声明数据。中小厂 agent 仅在用户点名时以 ACP 声明接入。 [Kettu 目录化接入调研][kettu-catalog]

[kettu-catalog]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/catalog.ts#L307-L361
