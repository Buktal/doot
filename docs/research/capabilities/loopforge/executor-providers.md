# LoopForge 执行器与 Agent CLI 接入

LoopForge 把 10 种编程 Agent CLI（CodeBuddy、Codex、Claude Code、OpenCode、Cursor CLI、Antigravity、Kimi Code、Pi、DeepSeek Harness、ZCode）统一在一个 Provider 层后面：Provider 负责每家 CLI 的文件物化、argv 拼装、事件流协议与沙箱需求，运行时负责共享物化、进程执行与凭据绑定。凭据不落盘为明文配置——内置三家经环境变量注入专用 provider，7 种 Agent CLI 在每次调用的私有 HOME 里渲染各家原生配置文件，key 本身只进环境变量（ZCode 是受控例外）。本文覆盖 Provider 接口与注册表、执行器目录、凭据绑定与环境清洗、各家配置物化格式、模型与思考强度目录、按需安装，以及执行机器本机登录的 staging 与写回链路。基线 commit `6f606cf2a7354f05d1dbf2085f4eb832b7e89ccb`（2026-11-19，`fix(models): align CLI catalogs and reasoning choices (#1082)`）。

## Provider 接口

Provider 接口是执行器差异的唯一归属点，「运行时保留共享物化、进程执行与工作区安全」的边界写在接口注释里（`internal/runtime/provider.go:50-52`）。七个方法逐一说明：

| 方法 | 职责 | 默认实现（baseProvider） |
| --- | --- | --- |
| `Kind() string` | 执行器 kind 标识 | 返回构造时的 kind（`internal/runtime/provider.go:71`） |
| `Materialize(*providerMaterializeContext) error` | 往工作区物化文件（MCP 配置、hook 设置、技能插件清单等） | no-op（`internal/runtime/provider.go:73`） |
| `Prepare(providerInvocation) (CommandSpec, error)` | 产出最终 argv 的 CommandSpec | `binary + executor args + compiled args + --model + 位置提示词`（`internal/runtime/provider.go:75-86`） |
| `Protocol(domain.ExecutorDefinition, EventSink) *protocolAdapter` | CLI 事件流适配器（解析 stdout 事件转为遥测） | 用构造时的 parser/adapter 名建适配器（`internal/runtime/provider.go:138-140`） |
| `SandboxRequirements() SandboxRequirements` | 沙箱创建前需要的状态目录与特性 | 空（`internal/runtime/provider.go:142`） |
| `RunBuiltin(...) (string, bool, error)` | 进程外内建执行（仅 mock 用） | 返回 `false` 表示无内建（`internal/runtime/provider.go:144-146`） |
| `StartObservation(...) context.CancelFunc` | 启动观测协程 | 返回空 CancelFunc（`internal/runtime/provider.go:148-150`） |
| `SystemHooks() []domain.AgentHook` | Provider 自有 hook，先于角色 hook 合并、渲染为一份生效配置 | nil（`internal/runtime/provider.go:152`；合并点 `internal/runtime/materialize.go:55`、`internal/runtime/hooks.go:40`） |

`SandboxRequirements` 声明五个字段：`ConversationRoot`（对话的持久原生 CLI 状态目录）、`CLIStates`（操作者家目录下需 bind 进沙箱的状态目录及相邻文件）、`PrivateHome`（需要工作区私有 HOME）、`BunFS`（Claude/CodeBuddy 的 bun 运行时需要私有 tmpfs 挂载点）、`RunnerLoginRelay`（Docker 内 Codex 账号登录需回连宿主刷新监听）（`internal/runtime/provider.go:10-25`）。多个 Provider 的需求按 `BunFS`/`RunnerLoginRelay` 布尔或、`CLIStates` 按 Directory 去重合并（`internal/runtime/provider.go:174-190`）；引擎对 SOP 每个 agent 节点收集 `ProviderRequirements(kind)` 后合并成整图需求（`internal/engine/node_execute.go:222-238`）。

提示词有 argv 单参数上界：`maxArgvPromptBytes = 96 KiB`（低于 Linux MAX_ARG_STRLEN 约 128 KiB，避免 `E2BIG` 导致 CLI 根本起不来）。超限时 SOP 节点把位置提示词替换为一句指向任务书文件的指示（`internal/runtime/provider.go:99-114`）；对话场景无提示词文件可指，`PromptOnStdin` 把以 `--` 结尾的尾部位置参数改走 stdin（CodeBuddy 与 Claude Code print 模式支持无位置提示词时从 stdin 读）（`internal/runtime/provider.go:116-136`）。

`PrepareProviderCommand` 把同一套 Provider flag 与凭据绑定策略开放给不跑工作流节点的控制面调用方，并把模型值 `"default"` 归一为空（`internal/runtime/provider.go:196-208`）。

## 注册表、执行器目录与回落

Provider 注册表在代码里固定：4 个专门实现 `claude-code`、`codebuddy`、`codex`、`mock`（`internal/runtime/provider.go:154-159`），`init()` 再为 7 种 Agent CLI（`AgentCLIKinds = domain.AgentCLIExecutorKinds = ["opencode","cursor","agy","kimi","pi","dsh","zcode"]`）各注册一个共用的 `agentCLIProvider`（`internal/runtime/provider.go:161-165` · `internal/runtime/agent_cli.go:31-34` · `internal/domain/agent.go:25-28`）。未知 kind 回落到 `baseProvider{parser: protocolGeneric, adapter: "generic-json-v1"}`——进程仍会启动，但按通用 JSON 协议解析输出（`internal/runtime/provider.go:167-172`）。

执行器定义本身已收口为固定目录：`BuiltInExecutors()` 硬编码 10 项（id、名称、kind、binary、内置 args、协议），注释明确「executor 定义仅为历史快照与兼容保留持久化，不再是用户管理的运行时资产」（`internal/repo/catalog.go:232-247`）。引擎解析节点执行器的顺序：`agent.ExecutorID → node.ExecutorID → 默认 "codebuddy"`，先查内置目录；`mock` 仅保留给内部测试与旧运行快照；数据库里的旧自定义 executor id 经 `BuiltInExecutorForKind(legacy.Kind)` 映射到对应内置 CLI，绝不复用旧 binary/args（`internal/engine/node_execute.go:189-220`）。角色上的 `Model`/`Effort` 覆盖 executor 目录值（`internal/engine/node_execute.go:216-219`）。`ExecutorDefinition` 字段面收窄为 ID/Name/ProjectID/Kind/Binary/Args/Protocol/Model/Effort（`internal/domain/agent.go:137-147`）；`PutExecutor` 仅要求 id/name/kind 非空，供旧数据写入（`internal/repo/catalog.go:223-230`）。

各 Provider 的协议适配器与沙箱需求一览：

| Kind | Provider | 协议适配器 | 凭据绑定 | 沙箱需求 |
| --- | --- | --- | --- | --- |
| `claude-code` | claudeProvider | `anthropic-stream-v1` | BindClaudeCode + BindGit + BindMCP | PrivateHome + BunFS（`internal/runtime/provider_claude.go:92-98`） |
| `codebuddy` | codeBuddyProvider | `anthropic-stream-v1` | BindCodeBuddy + BindGit + BindMCP | PrivateHome + BunFS（`internal/runtime/provider_codebuddy.go:87-93`） |
| `codex` | codexProvider | `codex-jsonl-v1` | BindCodex + BindGit + BindMCP | PrivateHome（`internal/runtime/provider_codex.go:134-140`） |
| 7 种 Agent CLI | agentCLIProvider | `agent-cli-stream-v1`（translated parser） | BindAgentCLI + BindGit + BindMCP | PrivateHome（`internal/runtime/provider_agentcli.go:20-22,68-83,291-293`） |
| `mock` | mockProvider | `generic-json-v1`，RunBuiltin 输出确定性结果 | 无 | 空（`internal/runtime/provider_mock.go:13-38`） |

## 命令拼装、凭据绑定与环境清洗

`CommandSpec` 是 Provider/引擎与沙箱之间的封闭进程启动契约：调用方只能声明已知的凭据绑定与运行时特性，不能注入任意环境变量（`internal/runtime/runtime.go:99-140`）。`RunCredentials`（CodeBuddy/Codex/ClaudeCode/AgentCLI/Git/MCP/Extra）只存在于内存沙箱句柄上，绝不序列化进 domain 对象、run-context.json 或工作区文件（`internal/runtime/runtime.go:51-77`）。

`bindCommand` 是绑定执行的唯一入口，先做全量默认清洗再按声明回填（`internal/runtime/command_binding.go:35-189`）：

- 默认清空 `CODEBUDDY_API_KEY`、`CODEBUDDY_INTERNET_ENVIRONMENT`、`AGENTFLOW_GIT_TOKEN`、`GH_TOKEN`、`GITHUB_TOKEN`、全部工作区 Git 密钥环境，以及 `OPENAI_API_KEY`/`CODEX_API_KEY`/`OPENAI_BASE_URL`/`ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_BASE_URL`/`CLAUDE_CODE_OAUTH_TOKEN`/`CLAUDE_CODE_USE_BEDROCK|VERTEX|FOUNDRY`——「已知的宿主凭据对所有子进程默认清除，Provider 只有显式请求受控绑定才能拿到」（`internal/runtime/command_binding.go:44-69`）。
- 无 Git 绑定的命令把 `GIT_CONFIG_COUNT/KEY/VALUE` 置空、全局与系统 gitconfig 指向空设备，防止读到宿主凭据（`internal/runtime/command_binding.go:60-66`）。
- CodeBuddy 命令统一加 `CODEBUDDY_SKIP_BUILTIN_MARKETPLACE=1`：每个私有 HOME 都会下载约 71 MB 内置插件市场，而平台的技能与 agent 由自己写入、不装插件（`internal/runtime/command_binding.go:70-75`）。
- `PrivateHome` 命令先建 `<workspace>/.agentflow/private-home/<name>` 与 `<workspace>/.agentflow/tmp/<name>`（每级 Lstat 校验），Docker 驱动下 HOME 指向 `/workspace/.agentflow/private-home/<name>`、TMPDIR 同理；codex/claude-code 额外预建 `.codex`/`.claude` 并设 `CODEX_HOME`/`CLAUDE_CONFIG_DIR`（`internal/runtime/command_binding.go:76-105`）。HOME 目录名由 `PrivateHomeKey → Provider → "process"` 逐级回落；Agent CLI 用 `kind-agentID` 作 key，每 CLI×角色一个 HOME，保证并行角色的 MCP 配置与会话互不覆盖（`internal/runtime/command_binding.go:237-255`）。
- 绑定回填：BindCodeBuddy 要求 `CODEBUDDY_API_KEY` 非空并注入 `CODEBUDDY_INTERNET_ENVIRONMENT`（`internal/runtime/command_binding.go:108-115`）；BindCodex 注入 `CODEX_API_KEY` 并把专用模型 provider 参数插到提示词前（见下节）；BindClaudeCode 注入 `ANTHROPIC_API_KEY` 与默认 `https://api.anthropic.com` 的 `ANTHROPIC_BASE_URL`（`internal/runtime/command_binding.go:147-156`）；BindAgentCLI 见后文；BindExtra 把部署注册的 Extra 凭据导出到声明的环境变量名，缺失也导出空串以清除宿主继承值（`internal/runtime/command_binding.go:124-131`）。
- 遥测绑定把子进程 OTLP exporter 指向平台 collector 并打上 run/node 标签（`internal/runtime/command_binding.go:191-208`）。

Runner 侧有等价的 `BindAgentCLICommand`：在工作区私有 HOME 渲染 Agent CLI 配置并返回 argv 与完整环境（HOME/TMPDIR 含），Agent CLI 无论是否沙箱都跑在这个 HOME 里，因为其 MCP 配置在那里（`internal/runtime/command_binding.go:257-290`）。

Agent CLI 另有一份宿主登录类环境变量清洗清单 `agentCLIHostEnv`：33 个显式条目（`AGENTFLOW_CLI_API_KEY`、`CURSOR_*`、`GEMINI_*`/`GOOGLE_*`、`AGY_*`、`DEEPSEEK_API_KEY`、`DSH_HOME`、`MOONSHOT_API_KEY`、`KIMI_*`、`OPENCODE_*`、`PI_CODING_AGENT_DIR`、`ZCODE_DATA_BASE_DIR` 等，即所有会选中宿主登录、key、网关或配置目录的变量）加 ZCode 专属 10 项（ZCode 把空值也当已设置并报错，所以包装脚本必须 unset 而非空覆盖）（`internal/runtime/agent_cli.go:97-107` · `internal/runtime/agent_cli_zcode.go:30-36,38-41`）。`ApplyAgentCLICredential` 的产出环境叠加之前，这份清单整体置空（`internal/runtime/command_binding.go:174-176`）。

## 内置三家：CodeBuddy、Codex、Claude Code 的物化

三家的凭据都不写配置文件，key 只进环境变量，配置经命令行参数与专用 provider 注入。

**CodeBuddy**（`internal/runtime/provider_codebuddy.go`）

- Materialize：复用 Claude 插件物化（技能生成 `.claude-plugin/plugin.json` manifest，相对符号链接挂进 agent 目录）；写共享 hook bridge 目录（并行分支共用，只改文件不重建）与每角色 `codebuddy-settings.json`（合并角色 hooks，避免并行角色互相覆盖）；追加 `--mcp-config <agent>/mcp.json --system-prompt-file <agent>/agent-system.md --settings <agent>/codebuddy-settings.json`（`internal/runtime/provider_codebuddy.go:15-52` · `internal/runtime/provider_claude.go:38-56`）。
- Prepare：flag 隔离后强制 `-y` + `--permission-mode bypassPermissions` + `--setting-sources none`（不加载项目设置、不停在权限提示上）；配置了 MCP 时删除 `--tools`（它是内置白名单，会连带隐藏 HTTP MCP 工具）；补 `--strict-mcp-config`；因 `--plugin-dir` 是变长参数，末尾加 `--` 终止符防止位置提示词被吞成另一个插件目录（`internal/runtime/provider_codebuddy.go:54-108`）。

**Codex**（`internal/runtime/provider_codex.go`）

- Materialize：全部经 `-c` TOML 覆盖注入——`developer_instructions`（角色提示词）、`shell_environment_policy.inherit="core"`（只保留 PATH/HOME/USER/SHELL/TERM/LANG，丢弃包括 ZDOTDIR 在内的一切，隔离变量在 Exec 时经 `shell_environment_policy.set.*` 重注入，含 KEY/TOKEN/SECRET/PASSWORD/AUTHORIZATION 字样的键被排除）（`internal/runtime/provider_codex.go:87-160`）、`skills.config=[{path, enabled}]`、每个 MCP server 渲染成 `mcp_servers.<id>.url/command/args/env/cwd/tool_timeout_sec` 覆盖（env 键排序保证 argv 确定）（`internal/runtime/provider_codex.go:162-199`）。
- Prepare：effort 映射为 `-c model_reasoning_effort="<level>"`（Codex 没有原生 `--effort`，注释明确这是有意与 Claude/CodeBuddy 分开处理）；带 hooks 时补 `--dangerously-bypass-hook-trust`；docker/bwrap 驱动下改写 `--sandbox danger-full-access`（Codex 自带的 bubblewrap 无法在这类隔离内再建 user namespace）；`resume` 是 `codex exec` 的子命令，所有 exec 选项必须排在会话 ID 之前（`internal/runtime/provider_codex.go:22-73`）。
- 凭据绑定额外注入专用模型 provider：`model_provider="agentflow_user"` + `base_url`（空则 `https://api.openai.com/v1`）+ `env_key="CODEX_API_KEY"` + `wire_api="responses"` + `requires_openai_auth=false`，插在最后一个 argv（提示词）之前；key 留在环境里，argv 只写变量名，专用 provider 阻止回落到宿主登录（`internal/runtime/command_binding.go:137-146,210-235`）。

**Claude Code**（`internal/runtime/provider_claude.go`）

- Materialize：`--mcp-config <agent>/mcp.json --setting-sources user --system-prompt-file <agent>/agent-system.md`；角色 hooks 写 `.agentflow/config/<agentID>/claude-settings.json` 经 `--settings` 传入；有技能时追加 `--plugin-dir`（`internal/runtime/provider_claude.go:16-36`）。
- Prepare：丢弃既有 `--resume`/`--setting-sources`/`--system-prompt-file`/`--plugin-dir` 后统一重建为 `--setting-sources user` + 平台系统提示词文件（排除仓库项目/本地设置）；追加 `--effort`；强制 `--permission-mode bypassPermissions`（无人值守节点必须能写文件并调用 `submit_gate_result`）；print 模式发 stream-json 时补 `--verbose`（新版 CLI 要求）；local 驱动补 `--strict-mcp-config`；docker/bwrap/seatbelt 或 root 平台进程下设 `IS_SANDBOX=1`（Claude Code 拒绝 root bypass，除非被告知外层沙箱就是隔离边界）（`internal/runtime/provider_claude.go:58-126`）。

## 七种 Agent CLI：私有 HOME 与凭据物化

`agentCLIProvider` 以各家原生 headless 模式运行 7 种 CLI：Materialize 建私有 HOME 并写 MCP 配置；Prepare 经 `AgentCLICommand` 生成 argv（每家一组固定 flag：opencode `run --format json --thinking`、cursor `-p --output-format stream-json --trust --force --approve-mcps`、agy `--dangerously-skip-permissions --disable-slash-commands`、kimi `--output-format stream-json`、pi `--mode json --session-id`、dsh `--profile headless --json --permission-mode danger-full-access --approval-policy never`、zcode `--mode yolo --disallowed-tools ...`），再声明 BindAgentCLI/BindGit/BindMCP 绑定与 `PrivateHomeKey=kind-agentID`（`internal/runtime/provider_agentcli.go:14-83,105-233`）。系统提示词处理分两类：OpenCode 与 Pi 由 CLI 自读系统提示文件（`instructions` / `--append-system-prompt`），其余五家把系统提示以 `<system_instructions>` 前置进任务提示词，超 96 KiB 时改为「先完整阅读 `<file>`」的路径引用（`internal/runtime/provider_agentcli.go:40-57`）。

`ApplyAgentCLICredential(kind, cred, options, home, homeEnv, argv)` 是凭据物化的总入口，返回补好模型的 argv 与进程环境；总则是「key 本身留在环境里，配置文件只写变量名」（`internal/runtime/agent_cli.go:369-374`）。三个前置校验失败直接报中文错误：责任人未配 key、需要 Base URL 的 CLI（OpenCode 与 Pi 无自有官方端点，Antigravity 仅 chat 协议经网关）未填、不支持自选模型的 CLI 未指定模型（`internal/runtime/agent_cli.go:375-395,51-76`）。Antigravity 走 API-key 执行前会先清除 HOME 里崩溃账号登录残留的凭据副本（`internal/runtime/agent_cli.go:379-386`）。各家格式：

| CLI | 物化位置与格式 | key 去向 |
| --- | --- | --- |
| OpenCode | 不写文件：整个 JSON 配置经 `OPENCODE_CONFIG_CONTENT` 环境变量携带——`provider.agentflow` 段按协议选 AI SDK 包（chat→`@ai-sdk/openai-compatible`、responses→`@ai-sdk/openai`、messages→`@ai-sdk/anthropic`，messages 时 Base URL 自动补 `/v1`），`options.apiKey` 写 `"{env:AGENTFLOW_CLI_API_KEY}"` 占位，默认模型 `agentflow/<id>`，另置 `autoupdate:false`、`share:disabled`、系统提示文件进 `instructions`（`internal/runtime/agent_cli.go:399-423`） | `AGENTFLOW_CLI_API_KEY` 环境变量 |
| Cursor | 不写文件；`--model` 在绑定时对责任人保存的目录重新解析为带 effort 后缀的模型 ID（`internal/runtime/agent_cli.go:424-428,657-670`） | `CURSOR_API_KEY` 环境变量 |
| Antigravity | chat 协议走 LLM gateway 四环境变量（`AGY_LLM_GATEWAY_URL/API_KEY/WIRE_PROTOCOL=openai/MODELS`）；gemini 协议写 `HOME/.gemini/antigravity-cli/settings.json` `{"modelProvider":"gemini"}` 加 `GEMINI_API_KEY`（可选 `GOOGLE_GEMINI_BASE_URL`/`GEMINI_BASE_URL`）；AI 对话的只读 deny 规则经 `--settings` 内联（`internal/runtime/agent_cli.go:429-454`） | 环境变量（gateway key 或 `GEMINI_API_KEY`） |
| Kimi Code | 写 `HOME/.kimi-code/config.toml`：`default_model="agentflow"`、`[providers.agentflow]`（官方端点 `type="kimi"`，网关按协议 `openai/openai_responses/anthropic` + `base_url`）、`api_key_env`、`[models.agentflow]`（`max_context_size=262144`、`capabilities=["thinking","tool_use"]`）、可选 `[[hooks]] PreToolUse`（审批命令，`timeout=600`——Kimi 校验 1–600 秒且超时放行，hook 自身重试预算远小于此）；`KIMI_CODE_HOME` 指向该目录；effort 经 `KIMI_MODEL_THINKING_EFFORT`（`none→off`、`thinking→on`），第三方网关禁设 effort（`internal/runtime/agent_cli.go:455-496`） | `AGENTFLOW_CLI_API_KEY` 环境变量 |
| Pi | 写 `HOME/.pi/agent/models.json`：`providers.agentflow = {baseUrl, api: openai-completions/openai-responses/anthropic-messages, apiKey: "$AGENTFLOW_CLI_API_KEY", models:[{id, reasoning:true}]}`；`PI_CODING_AGENT_DIR` 指向该目录（`internal/runtime/agent_cli.go:497-522`） | `AGENTFLOW_CLI_API_KEY` 环境变量（文件内 `$` 引用） |
| DeepSeek Harness | 写 `HOME/.dsh/agentflow-model.json` launcher patch：官方端点（或 deepseek 官方模型 + messages 协议 + effort）走 `DEEPSEEK_API_KEY` + `agent-default-model` 选 `deepseek-official`；网关端点走 `llm-pi-ai` 插件注入 provider `agentflow`（displayName/apiKeyEnv/api/baseURL/models），选了 effort 时另建 `agentflow-reasoning` provider 携带 `reasoningEfforts` 映射（off:nil, low, high, max）与 `thinkingFormat:"deepseek"` 兼容标记，使恢复会话不把显式 effort 继承给未配置路由；`--patch` 旗标插到 profile 自有参数之前，MCP patch 存在时一并追加；官方端点空白 effort 补默认 `high`；`DSH_HOME` 指向该目录（`internal/runtime/agent_cli.go:524-600`） | 官方端点 `DEEPSEEK_API_KEY`，网关 `AGENTFLOW_CLI_API_KEY` |
| ZCode | 唯一把 key 写进文件的 CLI：`HOME/.zcode/v2/provider_config.<sessionID>.json`（每次调用独立文件，并发调用不互删 key）——`schemaVersion:1`、`providerRules` 里 `access:{type:"api-key", apiKey:<key>}`、`api:{type, baseUrl}`、`personalModelIds`、`defaultModelSelection`；同时向 `.zcode/cli/config.json` 合并 SessionStart hook（保留 MCP 配置已写的 hooks），hook 命令 `rm -f "$ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"` 在 CLI 读取后删掉 key 文件；argv 外包 `sh -c 'unset <ZCode host env>; trap "rm -f ..." EXIT; ...'`，trap 兜底早退场景与 CLI 重建的空文件；未指定模型时默认 BigModel Anthropic 兼容端点 `https://open.bigmodel.cn/api/anthropic` + `glm-5.3`（自定义端点必须显式指定模型）；effort 经 `modelConfigRules` 的 `optionSpecs.reasoningLevel.map` 注入 per-call wire 映射（anthropic-messages→`thinking+output_config.effort`，chat→`reasoning_effort` 等）；环境 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`/`ZCODE_DATA_BASE_DIR`/`USERPROFILE` 指向私有 HOME（`internal/runtime/agent_cli_zcode.go:14-28,73-179`） | key 短暂落盘、读后即删（会话 ID 文件名 + trap） |

### 私有 HOME 与符号链接防御

私有 HOME 位于沙箱可写的工作区内（`<workspace>/.agentflow/private-home/<name>`），因此 Base 以下的任何一层都可能被沙箱换成指向宿主任意位置的符号链接。防御是双层的：`AgentCLIHome{Base, Rel}` 要求 Base 受控（控制面自选，如 `HostAgentCLIHome`）或为工作区根，`openAgentCLIHome` 从 Base 打开 `os.Root`，对 Rel 每一级 Lstat 校验为真实目录（缺失则建），打开后再次 `Stat(".")` 与校验结果做 `os.SameFile` 比对，杜绝校验与打开之间被换（`internal/runtime/agent_cli.go:298-367`）；所有文件写入走 `writeAgentCLIFile`——相对路径本地性校验、目录 0700、文件 0600（`internal/runtime/agent_cli.go:279-296`）。控制面写工作区文件统一走 `writeManagedFile`：拒绝路径上任何符号链接、绝不截断既有 inode（防沙箱硬链接）、临时文件 + rename 原子替换（`internal/runtime/managed_files.go:16-101`）。

## MCP server 配置渲染

角色绑定的 MCP server 先归一为统一入口形态 `{"type":"http","url","headers"}` 或 `{"command","args","cwd","env"}`（`mcpConfigEntries`），再按各家原生格式渲染到私有 HOME 里的固定路径，整体替换上次调用的残留（`internal/runtime/agent_cli.go:121-151`）：

| CLI | MCP 配置文件（HOME 相对） | 格式要点 |
| --- | --- | --- |
| OpenCode | `.config/opencode/opencode.json` | `mcp` 段：remote `{type:"remote",url,headers,enabled,timeout:600000}` / local `{type:"local",command:[argv],environment,enabled,timeout}`；同文件带 `permission` 段（SOP 全 allow，AI 对话全 deny）与 `autoupdate:false`、`share:disabled`（`internal/runtime/agent_cli.go:111-119,154-155,190-195,227-249`） |
| Cursor | `.cursor/mcp.json` | 通用 `mcpServers` 段；另写 `.cursor/cli-config.json` `permissions.deny`（配合 `--force`：未拒绝即放行）（`internal/runtime/agent_cli.go:211-221`） |
| Antigravity | `.gemini/config/mcp_config.json` | URL 键名为 `serverUrl`；不接受 `cwd`（`internal/runtime/agent_cli.go:161-176`） |
| Kimi | `.kimi-code/mcp.json` | 通用段 + 每服务器 `toolTimeoutMs:600000`（Kimi 默认 60s 放弃 MCP 调用，而审批网关最长等 9 分钟）（`internal/runtime/agent_cli.go:179-186`） |
| Pi | `.pi/agent/mcp.json` | 通用 `mcpServers` 段（`internal/runtime/agent_cli.go:111-119,204-205`） |
| dsh | `.dsh/agentflow-mcp.json` | patch 数组形态：每个 server 渲染为 dsh-mcp-client 插件 insert `{id:"agentflow-mcp-<name>", name:"@deepseek-ai/dsh-mcp-client", config:{serverName, transport:streamable-http|stdio, toolCallTimeoutMs:600000, ...}}`；server 名清洗非法字符并截断到 32 字符；该文件存在时由 `--patch` 追加进 launcher（`internal/runtime/agent_cli.go:128,158-159,196-201,251-274,592-596`） |
| ZCode | `.zcode/cli/config.json` | `features.mcp:true` + `mcp.servers`；http `{type:"http",url,headers}` / stdio `{type:"stdio",command,timeoutMs:600000,enabled,args,cwd,env}`——ZCode 丢弃携带未知或空字段的服务器，只复制非空字段（`internal/runtime/agent_cli.go:156-157,202-203` · `internal/runtime/agent_cli_zcode.go:43-60`） |

Kimi 的 AI 对话另有 agent 定义文件（`--agent-file`）：系统提示为正文、前置元数据 `disallowedTools` 列出 Bash/Edit/Write/FetchURL/WebSearch/Agent/AgentSwarm/Cron*/TaskOutput/TaskStop/WaitFor（`internal/runtime/provider_agentcli.go:265-289`）。

## 模型与思考强度目录

**思考强度取值表**（`domain.ExecutorEffortLevels`，空值表示用 CLI 默认；`ValidateAgentEffort` 校验角色选择）（`internal/domain/agent.go:10-52`）：

| Kind | 取值 |
| --- | --- |
| claude-code / codebuddy | low, medium, high, xhigh, max, ultracode |
| codex | low, medium, high, xhigh, max, ultra |
| opencode | low, medium, high |
| cursor | none, minimal, low, medium, high, xhigh, max, ultra |
| agy | low, medium, high, xhigh, max |
| kimi | none, thinking, low, high, max |
| pi | minimal, low, medium, high, xhigh, max |
| dsh | none, low, high, max |
| zcode | low, high, max |

**线协议集**（个人配置 Base URL 所说协议，第一项为默认，未知值回落默认；Cursor 不在表内、只连 Cursor 官方）（`internal/domain/user.go:224-256`）：opencode / kimi / pi / dsh 均为 `{chat, responses, messages}`；zcode 为 `{messages, chat, responses}`；agy 为 `{gemini, chat}`。协议映射到各家配置：OpenCode 选 AI SDK npm 包、Kimi 选 provider type、Pi 选 api 名、dsh/ZCode 选 api/apiType、Antigravity 决定 gateway 变量还是 Gemini 直连。

**HTTP 目录**（agent 向导用，`/api/...` 返回，签名登录者的个人目录可整体替换）：CodeBuddy 复用助手目录保持向导/AI 助手/澄清同步并带 Credits；codex/claude/opencode/pi/kimi/dsh/zcode 标 `CustomModel`（自定义 Base URL 接受自由模型 ID）；cursor 用静态家族表；agy 列 Gemini API 模式 slug（账号登录模型因随订阅变化改为向用户 Runner 实时查询）；kimi 配了第三方网关时 effort 清空、agy 配了自定义端点时模型清空；官方端点内置目录覆盖 codex（GPT-6.x/5.x 系列）、claude（Fable/Opus/Sonnet/Haiku）、kimi（K3.1/K3/K2.8）、dsh（deepseek-flash/deepseek-v4-pro）、zcode（glm-5.3/glm-5.3-flash），模型级 effort 由助手目录按 Base URL 折叠（`internal/httpapi/executor_models.go:39-271`）。

**Cursor 家族表**：cursor-agent 没有 effort 旗标，每个推理档位是独立模型 ID，静态表镜像 `cursor-agent models`（2026.11，含 fast 变体独立成族），按 family 折叠解析 effort→ID（`internal/runtime/cursor_models.go:10-120`）；Antigravity 的 Gemini 模型同理要求模型 ID 后缀与 `--effort` 一致，`agyModelForEffort` 重写后缀，账号登录模式下 family+effort 直接合成模型 ID（`internal/runtime/provider_agentcli.go:153-172,235-263`）。

**个人目录模型**：`CLIModel` 支持 effort→模型 ID 的折叠映射（`Efforts`/`DefaultEffort`）、用户覆盖（`ReasoningEfforts`）与发现值（`DiscoveredReasoningEfforts`），随目录保存使其在任意实例与重启后可解析；凭据结构 `AgentCLICredential{APIKey, BaseURL, Protocol, Models, ModelsCustomized}`，对外输出经 `PublicUser` 抹除 key 只留「已配置」标志（`internal/domain/user.go:170-222`）。

**账号模型发现**：`DiscoverRunnerLoginModels` 用与对话相同的登录源在临时私有 HOME 里查询——Codex 走 `app-server` JSON-RPC（`initialize → account/read → model/list`，limit 100，带回每模型 `supportedReasoningEfforts`）；Claude Code 走 stream-json `control_request initialize` 取模型表（先 `auth status` 验登录态）；Antigravity 直接跑 `agy models` 解析 TSV；整体 15 秒超时（`internal/runtime/conversation_login_models.go:19-239`）。

## CLI 解析与按需安装

**解析顺序**（执行机器 native 对话工作区）：`AGENTFLOW_MANAGED_CLI_ROOT` 托管 inventory → `PATH` → `~/.local/bin` → `/usr/local/bin`、`/usr/bin` → 按需安装目录；都找不到报「执行机器未安装 CLI」（`internal/runtime/conversation_sandbox.go:131-156`）。Docker 对话沙箱则在容器内按需补装到共享路径 `/opt/loopforge/conversation-cli`（`internal/runtime/conversation_sandbox.go:159-186`）。

**按需安装目录**（`onDemandCLICatalog`）固定 9 项——engine id 只能二选一「npm 包名」或「厂商安装脚本 URL」，请求方选 engine、永远选不了 URL 或包（`internal/runtime/cli_ondemand.go:14-56`）：

| Engine | 方式 | 包/脚本 | 镜像内置 |
| --- | --- | --- | --- |
| codex / codebuddy / dsh | npm | `@openai/codex` · `@tencent-ai/codebuddy-code` · `@deepseek-ai/dsh@0.2.2-rc.1`（dsh 每个版本都是 prerelease 且要求比镜像更新的 Node，必须显式带版本并 `--engine-strict=false`） | 是 |
| claude-code / opencode / kimi / pi | npm | `@anthropic-ai/claude-code` · `opencode-ai` · `@moonshot-ai/kimi-code` · `@earendil-works/pi-coding-agent` | 否 |
| cursor / agy | 厂商脚本 | `https://cursor.com/install` · `https://antigravity.google/cli/install.sh`（curl|bash） | 否 |
| zcode | —（不在目录，不可从对话安装，须预装到服务或执行机器 PATH） | | |

安装路径：npm 类落 `AGENTFLOW_RUNTIME_CLI_DIR/<engine>/current/node_modules/.bin/<binary>`（该目录对平台进程与宿主 Docker 守护必须是同一绝对路径，因为沙箱以只读 bind 挂载它，`internal/runtime/claude_install.go:20-26`），脚本类落执行用户 `~/.local/bin`（`internal/runtime/cli_ondemand.go:58-95`）。安装流程：全局互斥 + 已装复用；npm 先装进临时 stage、验证可执行后 rename 替换 `current` 原子激活；错误消息截到 180 字符（`internal/runtime/cli_ondemand.go:97-123,138-192,214-226`）。触发面是对话因 CLI 缺失失败后的用户点击：engine id 经白名单校验、安装任务 10 分钟超时且在后台上下文运行（浏览器关页不取消 npm/脚本下载），页面刷新后可查 installing/failed/missing 状态（`internal/httpapi/assistant_cli_install.go:12-80,107-131`）。

Claude Code 有独立的 pinned 安装器：发布镜像不再分发 Claude Code，首次使用从 Anthropic npm registry 安装 `2.1.326`（Fable 5.2 要求 ≥2.1.321）到 `RuntimeCLIDir/claude-code/<version>/`，staging + `--version` 验证 + rename 激活；平台进程解析时优先 PATH 上已有的 `claude`（`internal/runtime/claude_install.go:14-91`）。

## 执行机器本机登录：staging 与写回

凭据源由 Runner 的 `RuntimeAuthMode` 决定：不支持本机登录的 Agent CLI 恒为 personal（个人 key）；codebuddy 恒为 personal；codex/claude-code/agy 默认 local（执行机器本机登录）并可按 runtime 覆盖为 personal；`SupportsRunnerLogin` 硬编码这三家（`internal/domain/runner.go:287-318`）。Runner daemon 分派任务时：agent CLI 且 local → `PrepareRunnerAgentCLILogin`（登录 stage 进该 Agent 自己的私有 HOME）；agent CLI 且 personal → `BindAgentCLICommand`（个人 key 物化）；非 agent CLI 且 local → `PrepareRunnerSandboxLogin`（`internal/runner/daemon.go:893-920`，`RunnerLogin` 标志在 `internal/runner/daemon.go:865`）。

三家登录源（`runnerLoginSpec`）：Codex 为 `~/.codex/auth.json`（`CODEX_HOME` 可改）、Claude Code 为 `~/.claude/.credentials.json`（`CLAUDE_CONFIG_DIR` 可改）、Antigravity 为 `~/.gemini/antigravity-cli/antigravity-oauth-token` 或 OS keyring（`internal/runtime/conversation_runner_login.go:23-34`）。staging 统一经 `prepareRunnerLogin`：先把目标 HOME 里上次（可能因 Runner 重启中断）的登录副本删掉——即使本次改用个人 key；Codex/Claude 的 OAuth 登录走「受管租约」而非直接拷贝（见下）；Antigravity 拷贝原文件并写空 `settings.json` + 伪 `SSH_CONNECTION` 环境变量，强制官方 CLI 选择文件存储、避免沙箱去开宿主 OS 凭据库（`internal/runtime/conversation_runner_login.go:105-227`）。SOP 节点的登录 HOME 独立于 Agent 的配置 HOME：`<provider>-login-<sha256(runID+nodeID) 前 12 hex>`，会话可跨尝试恢复、检查点排除该控制目录（`internal/runtime/conversation_runner_login.go:43-72`）。

**受管租约（Codex/Claude）**：沙箱拿到的登录文件不是宿主原件——Codex 副本的 `refresh_token` 被替换为一次性 nonce、`auth_mode` 改 `chatgpt`；Claude 副本直接删掉 `refreshToken`，access token 经 `CLAUDE_CODE_OAUTH_TOKEN` 环境变量注入且不带 refresh（`internal/runtime/runner_login_lease.go:103-152`）。真正的刷新只发生在受信管理器：

- Codex：租约在宿主起本地 HTTP 端点（native 绑 `127.0.0.1`；Docker 绑 `0.0.0.0` 并探测 `host.docker.internal` 路由），沙箱内 CLI 经 `CODEX_REFRESH_TOKEN_URL_OVERRIDE` 指向它；端点按 nonce 认证单次刷新请求，应答缓存使传输重试不会重复对 issuer 交换，请求/应答表满 4 代清空（旧 handle 不能再发起刷新）（`internal/runtime/runner_login_lease.go:71-91,168-229`）。
- Claude：不走文件刷新，CLI 进程的 stream-json `control_request oauth_token_refresh` 由 stdin/stdout 桥接层应答（access token 从管理器现取），要求 CLI ≥ 2.1.326；print 模式自动改 `--input-format stream-json` 并把尾部提示词转为首条用户消息（`internal/runtime/runner_login_claude.go:16-44,111-178` · `internal/runtime/runner_login_lease.go:231-262`）。

**写回宿主**（`runnerLoginManager.renew`）：先写 pending journal（`Expected`=当前文件 digest + `Identity` 账号锚）→ 对 issuer 做 TLS 刷新（Codex 默认 `auth.openai.com/oauth/token`，可被登录文件内 `oauth_provenance` 或可信 Runner 环境变量覆盖；Claude 固定 `platform.claude.com/v1/oauth/token`，client id 为官方 CLI 公开值）→ canonical JSON 经 temp+rename+fsync 原子替换宿主登录文件（替换前二次比对未变）→ receipt 只存 digest 与 identity、随即删除含活 refresh token 的 pending；启动时 `recover` 处理中断路径——journal 无 Login 表示交换可能已消耗旧 refresh token，宁可停任务也不重复交换（`internal/runtime/runner_login_manager.go:409-477,481-582`）。账号锚：Codex 取 JWT `sub`/`chatgpt_user_id` + `account_id`，Claude 取宿主 `.claude.json` 的 `oauthAccount`（受信宿主元数据，1 MiB 上限）——宿主登录换成别的账号时任务直接报「Runner account changed; restart」（`internal/runtime/runner_login_manager.go:57-141,415-421`）。管理器状态目录 `AGENTFLOW_RUNNER_AUTH_DIR`（默认用户缓存目录 `LoopForge/runner-auth`）0700，跨进程 flock 串行（`internal/runtime/runner_login_manager.go:207-274`）。

**沙箱侧写回边界**：cleanup 时沙箱内登录文件若被改动，一律报「sandbox login changes cannot replace Runner credentials」，绝不提升为宿主凭据——唯一例外是 Antigravity：`sameAntigravityLogin` 校验刷新前后同账号（email/JWT，旧记录回退比对 refresh token）后，才把 canonical 刷新结果写回文件存储或 OS keyring（Linux `keyring` 服务 `gemini`/`antigravity`；macOS 经 `/usr/bin/security` 交互式更新，5 秒超时、go-keyring base64 编码、密钥只走 stdin、命令体 4000 字符上限）（`internal/runtime/conversation_runner_login.go:189-209,257-265` · `internal/runtime/runner_login_antigravity.go:45-81,102-215`）。运维侧的自动续期调度与 CLI 托管维护（managedcli）见 deployment-and-operations.md。

## 上界与超限策略

| 项 | 上界 | 超限策略 |
| --- | --- | --- |
| argv 单参数提示词 | 96 KiB（低于 Linux MAX_ARG_STRLEN） | SOP 改为指向任务书文件的一句指示；对话改走 stdin（`internal/runtime/provider.go:99-136`） |
| Runner 登录文件 | 1 MiB 且必须为合法 JSON（源与沙箱两侧同限） | 报 invalid login file，拒绝读取/提升（`internal/runtime/runner_login_manager.go:156` · `internal/runtime/conversation_runner_login.go:229-255,312-336`） |
| OAuth 刷新响应 | 1 MiB | 截断即判失败、凭据保留（`internal/runtime/runner_login_manager.go:534-541`） |
| Codex 刷新端点请求体 | 16 KiB | 超限/格式错回 `invalid_request`（`internal/runtime/runner_login_lease.go:175-184`） |
| 刷新 nonce 重放表 | 4 代 | 清空重建，旧 handle 失效（`internal/runtime/runner_login_lease.go:221-226`） |
| 登录 staging / issuer 刷新 / 租约 HTTP | 35 s / 30 s（不可取消上下文）/ 25 s 客户端超时 | 超时报「暂时无法续期」，凭据保留（`internal/runtime/conversation_runner_login.go:151-153` · `internal/runtime/runner_login_manager.go:435,527`） |
| 账号模型发现 | 15 s 整体超时；Codex `model/list` limit 100 | 超时报「查询超时」，提示检查 CLI 版本与登录（`internal/runtime/conversation_login_models.go:58,151`） |
| 对话触发安装 | 单任务 10 分钟；错误消息 180 字符截断 | 超时/失败标记 failed，页面可重试（`internal/httpapi/assistant_cli_install.go:16-18` · `internal/runtime/cli_ondemand.go:221-225`） |
| dsh MCP server 名 | 32 字符（非法字符替换 `_`） | 截断（`internal/runtime/agent_cli.go:253-257`） |
| Kimi hook / 各家 MCP 工具超时 | hook `timeout=600`（Kimi 上限 600 s）；MCP `toolTimeoutMs/toolTimeoutMs=600000` | 超时由 CLI 放行或按各家语义处理（`internal/runtime/agent_cli.go:179-186,486-490`） |
| macOS keychain 更新命令 | 4000 字符；读取 5 s 超时 | 报「keychain item is too large」/读取失败（`internal/runtime/runner_login_antigravity.go:177-179,202-207`） |
| Claude 登录续期初始化等待 | 20 s；CLI 版本 < 2.1.326 直接失败 | 报「请更新 CLI」（`internal/runtime/runner_login_claude.go:80-83,135-141`） |
