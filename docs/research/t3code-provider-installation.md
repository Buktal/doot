# T3 Code Provider 的安装与分发

源码基线为 `D:/GitHub/T3Code` 的 `main` 提交 `6ef2c05410b43a06eea6493a0dc66c1c92f5592f`，桌面包版本为 `0.1.10`。桌面包随附 T3 Code Server、`t3` 命令和这四个内置 Driver。Agent 运行时由用户安装、T3 Code 按需安装或外部服务提供。 [桌面包版本][version] · [桌面 Server 启动][desktop] · [`t3` 命令][t3-cli] · [内置 Driver][drivers]

| Agent       | 可执行文件来源与启动方式                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | 使用用户安装的 CLI 及其登录和配置，默认命令为 `claude`，也可设置 **Binary path**。欢迎页打开终端并准备 Anthropic 的安装命令。T3 Code 调用 Claude Agent SDK，显式传入该 CLI 路径并启动子进程。 [安装引导][welcome] · [默认命令][claude-settings] · [可执行文件解析][claude-path] · [SDK 启动参数][claude-query] · [SDK 调用][claude-spawn]                                                                                                                                       |
| Codex       | **Connect with ChatGPT** 由 T3 Code 管理安装和授权。它优先复用 Server 的 `PATH` 中兼容的 `codex`，否则使用已托管的运行时，或下载 OpenAI 对应平台的发布包并校验 SHA-256，安装到 T3 数据目录的 `tools/codex`。**Use existing CLI** 使用已安装的 CLI 及 `codex login` 的登录状态。两种方式都启动 `codex app-server`。 [两种接入方式][codex-setup] · [解析顺序][codex-local] · [按需安装][codex-install] · [托管目录][codex-dir] · [下载校验][codex-download] · [启动][codex-spawn] |
| OpenCode    | 本地模式由用户安装并登录 `opencode`，T3 Code 启动 `opencode serve`。配置 **Server URL** 后，T3 Code 通过 HTTP 探测并连接现有 OpenCode Server，该路径无需在 T3 Code Server 所在机器安装 `opencode`。 [安装与连接][opencode-setup] · [本地启动][opencode-spawn] · [外部版本探测][opencode-probe]                                                                                                                                                                                  |
| Pi          | 由用户在 T3 Code Server 所在机器安装 Pi 并配置模型凭据，可使用官方安装器或 `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`。启用后，T3 Code 用 `PATH` 上的 `pi` 或指定的 **Binary path** 启动 `pi --mode rpc`。 [安装与配置][pi-setup] · [命令选择][pi-spawn] · [RPC 启动参数][pi-args]                                                                                                                                                                       |

- Claude Agent SDK 上游 npm 包以可选依赖分发平台二进制。该提交保留 SDK JavaScript，并通过 pnpm override 去除平台二进制依赖。桌面打包规则也显式排除这些二进制。 [SDK 安装][claude-sdk] · [Server 依赖][claude-dependency] · [pnpm override][claude-overrides] · [桌面打包][claude-packaging]
- 外部 CLI 根据运行 T3 Code Server 的环境查找，包括 Windows 桌面应用选用的 WSL 发行版和远程机器。默认使用该环境的 `PATH`，也可指定 **Binary path**。设置中的 **Update now** 可以调用已有 CLI 的安装器执行更新。其中托管二进制安装接口在这四个 Driver 中仅支持 Codex。 [安装位置与更新][server-path] · [WSL][wsl] · [托管安装接口][managed]

[version]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/desktop/package.json#L1-L5
[desktop]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/desktop/src/backend/DesktopBackendConfiguration.ts#L557-L581
[t3-cli]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/user/install.md#L134-L141
[drivers]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/builtInDrivers.ts#L33-L45
[welcome]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/user/welcome-page.md#L27-L39
[claude-settings]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/contracts/src/settings.ts#L786-L799
[claude-path]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L14569-L14581
[claude-query]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L2325-L2327
[claude-spawn]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L1544-L1609
[codex-setup]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/user/providers-codex.md#L5-L33
[codex-local]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/CodexInstallation.ts#L475-L525
[codex-install]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/CodexInstallation.ts#L795-L819
[codex-dir]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/CodexInstallation.ts#L192-L201
[codex-download]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/CodexInstallation.ts#L630-L679
[codex-spawn]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L1770-L1795
[opencode-setup]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/user/providers-opencode.md#L3-L42
[opencode-spawn]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/OpenCodeRuntime.ts#L608-L628
[opencode-probe]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/versionProbe.ts#L96-L184
[pi-setup]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/user/providers-pi.md#L3-L24
[pi-spawn]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L534-L552
[pi-args]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/mcpInjection.ts#L266-L283
[claude-sdk]: https://code.claude.com/docs/en/agent-sdk/typescript#installation
[claude-dependency]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/package.json#L38-L40
[claude-overrides]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/pnpm-workspace.yaml#L147-L155
[claude-packaging]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/scripts/build-desktop-artifact.ts#L985-L994
[server-path]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/user/install.md#L193-L230
[wsl]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/user/install.md#L143-L148
[managed]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/providerInstallation.ts#L80-L124
