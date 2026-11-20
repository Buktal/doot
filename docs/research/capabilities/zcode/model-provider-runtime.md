# 模型与 Provider 接入

本文覆盖 ZCode 的模型接入与执行层：Provider registry 与 Built-in/Personal 配置合并、模型目录与选项规则、AI SDK adapter（Anthropic Messages / OpenAI Responses / OpenAI-compatible）、失败分类与重试、多模态 gating、token 预算，以及套餐 provider（zhipu-account）、账户订阅与支付、高速卡回合加速与端点路由。基线 commit `fec975905a2abd4c07e35c40d51fa097a2258ec9`（2026-11-13，v3.18.2 sync）。会话 turn 循环归 agent-session-runtime.md；usage 统计归 config-storage-telemetry.md。

## 总体分层

模型接入按四层组织，每层只依赖下一层的事实：

1. 配置层（`packages/provider`）：`ProviderConfigService` 合并 ZCode Built-in 与 Personal 两个配置来源（packages/provider/src/config-service.ts:96-129）；`ProviderConfigResolver` 把配置投影为 Settings 分层结果与唯一 Registry 类型证明（packages/provider/src/resolver.ts:1）。
2. 账号层：`AccountProviderService` 维护账号状态投影出的第三层 Config Overlay，登录、权益和团队连接查询由外围 Resolver 注入，包内不依赖文件、网络或 OAuth（packages/provider/src/account-provider-service.ts:39-45）。
3. Registry 层：`ProviderRegistryService` 汇合 Config 与 Account 两个 Source，按 generation 合并刷新并原子发布 `ProviderRegistry` 快照（packages/provider/src/registry-service.ts:53、150-159、221-247）。
4. 执行层（`apps/zcode-cli/packages/adapters/src/model/`）：`AiSdkModelAdapter` 基于 Vercel AI SDK（`ai` 6.0.193 + `@ai-sdk/anthropic` 3.0.81 / `@ai-sdk/openai` / `@ai-sdk/openai-compatible`，apps/zcode-cli/packages/adapters/package.json:108-110、118，其中 `@ai-sdk/anthropic` 与 `@ai-sdk/openai-compatible` 使用 patches/ 下的补丁版本）装配模型请求、失败分类与重试。

Node 侧文件持久化与远端同步由 `packages/provider-node` 承担；Host 服务装配由 `packages/services/src/model-provider/` 的 `ProviderRuntime` 承担（packages/services/src/model-provider/providerRuntime.ts:66-118）。

## Provider 配置来源与合并规则

### 两种配置来源

- ZCode Built-in：随发行版内置的 `config/provider/zcode-builtin.json`（schemaVersion 1，revision 44，见 config/provider/zcode-builtin.json:1-3），含 `providerConfigRules`（`templateRules` 34 条、`providerRules` 10 条）与 `modelConfigRules`（`modelRules` 83、`modelApiRules` 73、`providerSiteRules` 58、`templateModelRules` 317、`builtinProviderModelRules` 30）。解析入口按 schema 拆分为五类 Built-in 模型规则（packages/provider/src/config/schema.ts:78-107）。
- Personal：用户个人覆盖层，落盘为 `provider_config.json`（packages/provider-node/src/runtime-paths.ts:5），路径经 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` / `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 环境变量注入（packages/provider-node/src/runtime-paths.ts:1-4、21-31）。Personal 模型规则只包含 `provider-model` 与 `manual-provider-model` 两类精确规则（packages/provider/src/config/schema.ts:109-123）。

合并快照的 revision 由两层 revision 序列化而成：`revision = JSON.stringify([zcodeBuiltinRevision, personalRevision])`（packages/provider/src/config-service.ts:118-129）。

### Built-in 与 Personal 的合并语义

- Personal 是覆盖层而非存在性依据：仅继承（Built-in 或 Template）的 Provider 可按需创建空覆盖；已删除的自定义/模板实例不能被迟到操作复活（packages/provider/src/config-service.ts:83-94）。
- Template 是「元数据 + Provider Overlay」的领域壳，与真实 Provider 使用不同身份空间，永不进入 Registry（packages/provider/src/config/provider-config.ts:275-295、309）。
- 写入守卫（`savePersonalProviderOverlay`，packages/provider/src/config-service.ts:144-221）：
  - zhipu-account Provider 不允许禁用（:158-160），其 `access` 只能由 Built-in Config 声明、禁止经通用保存入口写盘（:161-167）。
  - 不存在且非继承的 Provider 拒绝保存（:170-172）。
  - Personal Overlay 不能改写 Built-in Provider 的 `group`；Personal-only Provider 必须使用 `standard-personal` group（:174-185）。
  - 普通保存不拥有成员变更，成员（`builtinModelIds`/`personalModelIds`/`modelOrder`）只能由明确的领域操作更新（packages/provider/src/config/provider-config.ts:233-245）。
  - Provider 显示名变更仅在本次变更内查重，历史重名不阻断无关保存（packages/provider/src/config-service.ts:208-214）。
- Personal 事务统一保留 `defaultModelSelection`，Provider/Model/排序修改不清掉默认选择（packages/provider/src/config-service.ts:568-577）。
- Model 编辑弹窗的唯一写入边界 `savePersonalModelDraft` 在同一次 Repository update 中提交成员、顺序与精确 Rule，并用 `expectedPersonalRevision` 做乐观并发校验（packages/provider/src/config-service.ts:448-519，冲突检查 :464-468）。

### Resolver 的四层叠加

`ProviderConfigResolver.resolve` 的叠加顺序（packages/provider/src/resolver.ts:183-233）：

1. Account Overlay 过滤到 Built-in 已声明的 providerId 并去掉 group，叠加到 Built-in（:184-190）。
2. Built-in 具体 Provider 命中 `templateId` 时叠加 Template config，得到 effectiveBuiltinProviders（:192-197）。
3. Personal 命中 Built-in 时去掉 group 直接覆盖；Personal-only 命中 `templateId` 时叠加 Template config（:198-207）。
4. 模型规则 `composeEffective`：Built-in 规则保持原层次与组内顺序在前，Personal 只追加普通/手动精确规则（packages/provider/src/config/model-config.ts:378-381）。

### Provider/Model 顺序

- 排序用 `resolveOwnedOrder` 规范化：未排序的 Built-in 成员固定排在用户顺序之前，未排序的 Personal 成员固定排在之后，避免远端新增 Built-in 成员被挪到列表末尾（packages/provider/src/owned-order.ts:1-23）。
- Provider 总顺序：`zai-family`/`bigmodel-family` 分组在最前，其余按 Built-in 顺序 + Personal `providerOrder`（packages/provider/src/resolver.ts:376-397）。

### Built-in 远端同步

- 下载边界：`GET /api/v1/client/configs` 取 `configs.builtin_provider_config_json` 的 CDN URL 后二次下载；总预算 20 秒（packages/provider-node/src/zcode-builtin-download.ts:47-50），响应体上限 10MB（:117），错误归一化不外泄带 query 的 URL 或响应正文（:67-77）。只有第一跳配置请求携带可选 ZCode JWT，CDN 跳不传（:82-93）。
- 多进程同步：`ZCodeBuiltinRemoteSynchronizer` 用共享控制文件 + 30 秒租约合并并发刷新（packages/provider-node/src/zcode-builtin-remote-synchronizer.ts:86-101）；成功后 1 小时内不再刷新，失败按 60 秒 × 2^(n-1) 指数退避、上限 1 小时（:7、141-168）。
- 周期检查：`NodeProviderConfigRuntime` 启动后每 60 秒执行一次远端刷新与依赖对齐检查（packages/provider-node/src/provider-config-runtime.ts:108-131）；Personal 文件按默认 1 秒间隔轮询（packages/provider-node/src/personal-provider-config-repository.ts:52-56）。
- 账号事实基于旧 Built-in revision 时，ProviderRuntime 触发 `builtin-account-recovery` 刷新对齐（packages/services/src/model-provider/providerRuntime.ts:87-95）。

### 预置 provider 边界

自动刷新的预置 provider 只覆盖 Z.ai 与 BigModel 的 API Key、Coding Plan 和 Start Plan 入口；`default-*` 自定义模板已移除，codex/claude/gemini 官方 OAuth 不再是模型 provider 入口（docs/model-provider-presets.md:3-7）。读取本地 store 时清理旧 `default-*`：apiKey 为空直接删除，非空按普通 custom provider 保留（docs/model-provider-presets.md:49-56）。

## 模型目录与选项规则

### Model Config 结构与规则匹配

- 每个 Provider 的有效模型目录 = `builtinModelIds`（Built-in 继承）∪ `personalModelIds`（Personal 新增），`modelOrder` 只重排不扩员；Built-in Model 不可重命名、不可删除（packages/provider/src/config-service.ts:368-414、521-559）。
- 模型规则共六类：`model`（按 modelId 正则）、`model-api`（+apiType 正则）、`provider-site`（+baseUrl 正则）、`template-model`（templateId+modelId 精确）、`provider-model` / `manual-provider-model`（providerId+modelId 精确）；`type` 只标识内存执行规则的来源层，不写入配置文件（packages/provider/src/config/model-config.ts:346-352）。
- 解析按规则顺序逐条 overlay；`modelMatch` 匹配忽略大小写，且只放宽推荐规则匹配、不改真实请求的模型 ID；`provider-site` 规则的 baseUrl 归一化掉大小写、默认端口和尾部斜杠后再匹配（packages/provider/src/config/model-config.ts:387-423、407、544-559）。
- `manual-provider-model` 要求所有可编辑叶子齐全，命中时先清空系统映射再整份覆盖，避免 UI 把旧模型的隐藏配置复制进个人规则（packages/provider/src/config/model-config.ts:393-399）。
- 保存精确规则时按 `useRecommendedConfig` 决定写入 `provider-model`（推荐）或 `manual-provider-model`（手动），并在编码边界再跑一次完整 schema 校验（packages/provider/src/config/model-config.ts:425-457、518-524）。

### 选项规则（optionSpecs）

- 模型选项只有两个：`reasoningLevel`（枚举 `values` + 请求字段映射 `map`）与 `maxOutputTokens`（上限 `max` + `map`）（packages/shared/src/model-config.ts:90-91、98，packages/model-option-map/src/types.ts:9）。
- 模型属性（properties）声明 `contextWindow`、`inputFormat`（supportsText/Image/Video/Audio/Pdf）、`outputFormat.supportsText`、`supportsToolCall`、`supportsJsonSchemaOutput`、`supportsNativeWebSearch`、`supportsMidConversationSystem`、`requiresMfjsToolSchema`（packages/provider/src/config/model-config.ts:109-244；序列化投影 packages/provider/src/resolver.ts:76-102）。
- Registry 只发布完整（schema 完备）的 Provider/Model Config；校验失败转为 `ConfigValidationIssue`，有 issue 的 Provider/Model 不进 Registry（packages/provider/src/resolver.ts:108-126、244-257、330-355）。

### 选项值到请求字段的映射（model-option-map）

- `packages/model-option-map` 实现受限 CEL 表达式：程序输入只接受 string/number（packages/model-option-map/src/types.ts:8-14），option map 必须返回 JSON object，编译期即断言表达式结果类型（packages/model-option-map/src/compiler.ts:35-57、80-88）。
- Model 创建时编译一次 option map；每个请求只绑定本轮冻结的 option value，由 fetch 包装层把两个 option 的 JSON Merge Patch 按序应用到请求体（packages/model-option-map/src/option-maps.ts:19-34）。
- Option Map 是 reasoning/max-output 请求字段的唯一权威：请求体存在但非 JSON 文本时 fail-closed 抛错，不允许静默跳过 Patch（apps/zcode-cli/packages/adapters/src/model/model-option-map-fetch.ts:33-45）。
- 内置规则示例：anthropic-messages 全局 `reasoningLevel` 映射为 `thinking.type = disabled|adaptive` 加 `output_config.effort`，`maxOutputTokens` 映射为 `{"max_tokens": N}`；openai-chat-completions 站点规则映射 `{"reasoning_effort": reasoningLevel}`（config/provider/zcode-builtin.json `modelConfigRules.modelApiRules`/`providerSiteRules`）。

### 默认选择与 reasoning 档位

- Host 初始推荐：优先使用 Personal 层保存的 `defaultModelSelection`（须通过 Registry 校验且 Provider 非 hidden），否则按 Registry 顺序取第一个非 hidden 且可补全档位的模型（packages/provider/src/model-selection-config.ts:28-55）。
- 新选择补全取 reasoning 档位列表的最后一项（最高档）（packages/provider/src/model-selection-config.ts:57-72）。
- 提交规范化：已有选择档位失效时只保留模型身份、等待用户重选，不静默补档位（packages/provider/src/model-selection-config.ts:74-94）。
- 旧档位名经 `resolveLegacyReasoningLevel` 重命名映射后重校验（packages/provider-node/src/legacy-reasoning-level-renames.ts，投影入口 packages/provider/src/effective-model-selection.ts:51-61）。

## Registry 与选择校验

- `ProviderRegistry` 维护不可变视图：`replace` 递增 revision、重建 provider/model 索引并广播事件；重复 providerId 或 provider+modelId 直接抛错（packages/provider/src/registry.ts:47-126）。
- `validateSelection` 返回四种失败码：provider-not-found / model-not-found / reasoning-level-missing / reasoning-level-not-supported（附 supportedLevels），Registry 与默认选择初始化共用同一套通用校验（packages/provider/src/registry.ts:74-92、128-159）。
- `ProviderRegistryService` 合并刷新：config 与 account Source 并行读取（packages/provider/src/registry-service.ts:190-193）；account 快照的 `basedOnZCodeBuiltinRevision` 落后于当前 Built-in 时继续服务上一份完整 Registry，等 Account Source 后续 change 再一次性发布（:205-212）；revision 未变化时跳过 resolve（:214-219）。
- 可执行性门控在 Resolver 完成：provider 需 `enabled`（zhipu-account 恒为可启用，:242）、权益 `entitled`、账号 `current` 匹配且无校验 issue；model 需 provider 可执行 + `enabled` + 无 issue；`selectable` 还要求 Provider 非 `hidden`（packages/provider/src/resolver.ts:270-311）。visibility `hidden` 的 provider（off-peak/highspeed 入口）不进入普通选择面。
- 账号选择解析（`resolveEffectiveModelSelection`）：account-plan 类选择映射到当前唯一的 `current` 账号 provider，匹配不到即 `account-connection-unavailable`；不跨供应商同名回退（packages/provider/src/effective-model-selection.ts:13-40）。
- 账号事实缺失时 fail-closed：`EmptyAccountProviderConfigSource` 与首次刷新失败都产出「全部 zhipu-account `entitled=false`」的 Overlay，保证普通 API Provider 不被账号装配阻塞（packages/provider/src/sources.ts:34-53；packages/provider/src/account-provider-service.ts:199-209；packages/services/src/model-provider/providerRuntime.ts:49-63）。
- 账号状态事实（availability/entitled/unavailableReason/current/effectiveAt）不写入用户设置，只作为 State 随快照下发（packages/provider/src/account-provider-state.ts:17-29）。

## AI SDK adapter 与三类协议差异

### 绑定与请求解析

- `AiSdkModelExecution.bindModel` 冻结 Provider 静态事实（endpoint、协议、Header、SDK factory、option maps）；Registry 后续热更新不会让已创建的 Model 静默切换配置。请求期 `resolveRequest` 只覆盖 API Key、动态 Header 与 option 值（apps/zcode-cli/packages/adapters/src/model/model-execution.ts:195-219、250-283）。
- `api.type` 到 provider kind 的映射：`anthropic-messages → anthropic`、`openai-responses → openai`、`openai-chat-completions → openai-compatible`，其余类型抛错（apps/zcode-cli/packages/adapters/src/model/model-execution.ts:401-423）。

### 三类 factory 差异（apps/zcode-cli/packages/adapters/src/model/model-execution.ts:332-368）

- openai（OpenAI Responses）：`createOpenAI().responses` factory，fetch 链上叠 `createOpenAIResponsesJsonCompatFetch`——非流式 JSON 响应归一化，例如部分 Responses 兼容端点在非流式 compact 响应里省略 `message.id`，用 `msg_<uuid>` 回填避免 AI SDK 拒绝整个 HTTP 200 响应（apps/zcode-cli/packages/adapters/src/model/openai-responses-json-compat.ts:9-52）。无状态回放边界丢弃 `store=true` 的 reasoning item 引用，避免续轮 5xx（apps/zcode-cli/packages/adapters/src/model/transform.ts:371-379、406-416）。
- anthropic（Anthropic Messages）：`createAnthropic` + `createAnthropicCompatFetch`——请求体兼容修复（Memory selector 的连续 user message 边界还原、mid-conversation system 字符串内容还原）与响应流 thinking 重写（apps/zcode-cli/packages/adapters/src/model/anthropic-stream-compat.ts:14-18、36-60）；baseURL 规范化补 `/v1` 前缀（SDK 追加 `/messages`，apps/zcode-cli/packages/adapters/src/model/model-execution.ts:466-490）；无显式 `Authorization` 时补 `Bearer` 头（兼容网关同时读取 x-api-key，:443-456）；unsigned thinking 块用空 signature 表示保留（apps/zcode-cli/packages/adapters/src/model/anthropic-reasoning-metadata.ts:22-34）；anthropic 请求在逻辑入口做一次 reasoning history 归一化投影，签名修复重试不重复删块（apps/zcode-cli/packages/adapters/src/model/runner.ts:397-411）。
- openai-compatible：`createOpenAICompatible`，显式 `includeUsage: true`（流式 usage 需要显式请求）与 `supportsStructuredOutputs`（取绑定模型事实 `supportsJsonSchemaOutput`，缺省会静默降级为 JSON object）；system 消息先做兼容归一化；空工具名在非 anthropic 投影为 `empty_tool_name` 占位（apps/zcode-cli/packages/adapters/src/model/model-execution.ts:353-367；transform.ts:52-55、424-444）。视频内容依赖 patch 后的 `@ai-sdk/openai-compatible`/`@ai-sdk/anthropic` 把 `video/*` file part 转成 `video_url`/`video` block（transform.ts:533-537）。

### Header 与归因

- 绑定边界合并默认来源 Header 与 OpenRouter 站点归因 Header（仅对 openrouter 站点），并去除 context 自有模型 Header 以保证缺失时真正省略（apps/zcode-cli/packages/adapters/src/model/model-execution.ts:227-233、296-297；packages/shared/src/openrouter-attribution.ts:23）。
- 请求期动态鉴权先剥离静态认证头再合并动态 Header，zhipu-account 额外清掉静态模型鉴权头，避免 SDK 优先使用旧凭据（apps/zcode-cli/packages/adapters/src/model/model-execution.ts:425-441）。

### 业务错误捕获（fetch 边界）

- Provider fetch 包装层在 AI SDK 之前解析业务错误：非 2xx 一律尝试读 body 解析业务码（不依赖 Content-Type，64KB 上限，apps/zcode-cli/packages/adapters/src/model/model-execution.ts:492-533、702-718、164）；HTTP 200 的 SSE error frame 也会被检出并转为 `ProviderBusinessError`，同时保留原始响应头让 retry-after 进入重试退避（:903-945）。
- `ProviderBusinessError` 保留 providerCode/providerMessage/providerRequestId/responseBodySummary 与响应头（外层包装码 `PROVIDER_BUSINESS_ERROR` 不覆盖真实上游码，:661-700、1126-1137）；错误体消费有 1 秒清理上限，保证连接可复用（:164-167、584-605）。
- 主链路/compact 请求的 fetch 阶段旁路观测 TTFT（只读 `x-request-id` 等关联头，apps/zcode-cli/packages/adapters/src/model/model-execution.ts:536-582）。

## 失败分类与重试

### 分类链

`classifyModelFailure` 的判定顺序（apps/zcode-cli/packages/adapters/src/model/failure-classifier.ts:82-317）：

1. 运行时 Header 刷新网络错误 → retryable（:92-100）。
2. `InvalidModelResponse` / `InvalidModelRequest` → 不可重试（:102-124）。
3. abort → cancelled，不可重试（:126-135）。
4. 流 idle 超时 → `ModelRequestTimeout`，retryable（:137-147）。
5. `ProviderBusinessError`（含从 AI SDK APICallError body / cause 链中恢复的）→ 按业务码映射表分类（:149-180、485-501）。
6. 超时 → retryable（:182-192）；HTTP 429 → 限流 retryable（:194-204）；529 → overloaded retryable（:206-216）；401/403 → `ProviderNotConfigured`/AuthFailed 不可重试（retryReason=AuthRefresh，:218-227）；400/422 先探测 context 超窗，否则 InvalidModelRequest（:229-245）；5xx → ServerError retryable（:258-268）；TLS 不可重试、代理与网络错误可重试（:270-303）；无状态码时按 provider 标记的 retryable 兜底（:305-316）。
7. 业务码映射表显式列出 BigModel 等厂商码：`3007`→AuthFailed、`3002`/`1302`/`1303`/`1305`→限流可重试、`1234`→网络可重试、`1261`→context 超窗、`1005`/`3008`/`3009`/`3010`→限流不可自动重试（并发上限走升级引导）、配额耗尽类（`insufficient_quota`、`2056`、`1316`-`1321` 等）一律终止，不依赖 Retry-After 时长（apps/zcode-cli/packages/adapters/src/model/failure-provider-business-codes.ts:53-314）。

### 重试参数与上界

- 默认重试：maxAttempts = 11（含首次，即 10 次重试）、baseDelay 2s、backoff ×2、maxDelay 60s、jitter 开启；可用 `ZCODE_MODEL_RETRY_MAX_RETRIES` / `_BASE_DELAY_MS` / `_BACKOFF_FACTOR` / `_MAX_DELAY_MS` 环境变量覆盖（apps/zcode-cli/packages/adapters/src/model/retry-policy.ts:13-30）。
- 退避：指数 delay 封顶 60s，普通抖动 0.5–1.0×；provider 返回的 Retry-After 在合理范围（≤5 分钟或小于当前指数 delay）时优先采用，其上只加最多 20% 且不超过 5 秒的向后抖动，绝不早于 provider 要求的时间（apps/zcode-cli/packages/adapters/src/model/runner-retry.ts:15-18、41-63、230-240）。
- 重试预算档位 `ModelRetryBudget`：`default`（按上述默认）、`unbounded`（仅放宽瞬态失败的放弃条件，退避曲线与分类不变，状态事件 maxAttempts 以哨兵 0 表示）、`single-attempt`（本次请求 maxAttempts 收敛为 1，瞬态失败首次即上抛，供带 selectionFallback 的执行作用域 Selection 使用）（apps/zcode-cli/packages/contracts/src/model/index.ts:40-53；apps/zcode-cli/packages/adapters/src/model/retry-budget.ts:4-39）。
- 空补全（无文本、无工具调用、无 usage 即结束）最多重试 1 次，受总 attempt 上界约束（apps/zcode-cli/packages/adapters/src/model/empty-completion-retry.ts:8、22-33）。
- 流 idle 超时默认 600 秒，每多等一次重试递增 30 秒（apps/zcode-cli/packages/contracts/src/config/index.ts:284；apps/zcode-cli/packages/adapters/src/model/stream-idle-timeout.ts:5、7-24）。
- attempt 循环允许签名修复与鉴权刷新的额外尝试，二者不占重试预算（apps/zcode-cli/packages/adapters/src/model/runner-generate.ts:108-117）。
- 请求准入（ModelRequestAdmission）：runner 每次尝试发出前 `tryAcquire`/`acquire` 取票据，尝试结束即 `release`，退避 sleep 期间不持票，进程级 cap 约束 provider 真正看到的在飞请求数；票据同时是该尝试的状态事件汇（apps/zcode-cli/packages/adapters/src/model/request-admission.ts:7-60；apps/zcode-cli/packages/contracts/src/model/index.ts:64-88）。

## 多模态与请求能力 gating

- 双层 gating：`ExecutableModel.prepareRequest` 在 executor 之前做能力校验——请求带 tools 而 `supportsToolCall=false`、带 `responseJsonSchema` 而 `supportsJsonSchemaOutput=false`、消息含 image/PDF/video 块而 `inputFormat` 对应位为 false，均抛 `InvalidModelRequest`（source=runtime，不进 provider 失败归因）（apps/zcode-cli/packages/adapters/src/model/model.ts:85-98、160-201）。
- wire 投影层的降级兜底：不支持的媒体块替换为「模型不支持该输入」的文本占位；含 video 的 tool result 在所有 provider kind 上强制 textify 并拆成后置 user part（AI SDK tool result part 无 video 变体）；损坏的 Data URL 转为错误提示文本（apps/zcode-cli/packages/adapters/src/model/transform.ts:224-257、489-537；apps/zcode-cli/packages/adapters/src/model/media-transform-policy.ts:8-33）。
- 请求能力投影（`requestCapabilities`）由协议与接入方式决定：tool search 仅 anthropic-messages 协议支持，且默认只在 Coding Plan 接入（api-key 套餐型或 zhipu-account individual/team 模式）开启；Anthropic 协议把提醒并入 tool result、删除只有思考/空白内容的 assistant 回复（apps/zcode-cli/packages/adapters/src/model/tool-search.ts:5-46）。
- 远端能力补齐：预置供应商同步后，所有 provider 的已有模型可按模型 ID（trim + lowercase 完整匹配，无别名/模糊匹配）从远端 `builtinModels` 补齐 `reasoning` 与 `modalities`；`reasoning` 与用户已配置的 `modalities` 均为 fill-only，不覆盖 context window 等 metadata，也不扩大 Start Plan 套餐模型范围（docs/model-provider-presets.md:11-15）。

## Token 预算

- 输出预算由 `optionSpecs.maxOutputTokens.max` 定义上界：执行请求的 `maxOutputTokens` 为必填显式值，越界（非正整数或 > max）抛 `InvalidModelRequest`（apps/zcode-cli/packages/adapters/src/model/model.ts:111-123；apps/zcode-cli/packages/adapters/src/model/runner.ts:370-378）；部分绑定时同样校验（model.ts:137-158）。
- 实际数值经 option map 注入各协议请求字段（如 `max_tokens`），与 reasoning 档位共用同一条 Merge Patch 链（见「选项规则」节）。
- `contextWindow` 是模型属性的声明性 metadata（如内置规则默认 1,000,000，`glm-5*` 200,000；config/provider/zcode-builtin.json `modelConfigRules.modelRules`），供上层上下文管理消费，本文不展开。
- 套餐入口的上下文窗口是用户唯一可改的模型字段：Start Plan 模型目录由 `billing/balance` 权益与 `client/configs.builtinModels` 共管，用户不能增删模型或修改服务端模型事实，只能修改 context window 并做连通性测试；远端刷新保留用户显式值（docs/zai-start-plan-provider.md:216-225）。API Key 入口则允许用户自定义模型 context window，显式保存值优先于预置默认值（docs/model-provider-presets.md:22）。

## 套餐 provider 与端点路由

### zhipu-account 接入类别

- Access 三型：`api-key` / `zhipu-coding-plan-api-key`（手动 Key，编辑/保存共用 `isApiKeyAccess` 判定）/ `zhipu-account`（账号型，accountType ∈ zai|bigmodel，mode ∈ start-plan | individual-coding-plan | team-coding-plan | off-peak | highspeed）（packages/provider/src/config/provider-data-schema.ts:14-21、32-50；packages/provider/src/config/provider-config.ts:118-123）。
- 内置套餐 provider ID 以 `account:` 为前缀，共 10 个（zai/bigmodel 两家族 × individual/team/start/off-peak/highspeed）（packages/shared/src/model-provider-types.ts:7-14；config/provider/zcode-builtin.json `providerConfigRules.providerRules`）。其中 off-peak 与 highspeed 入口 `visibility: hidden`，端点为 `https://zcode.z.ai/api/v1/off-peak/anthropic` 与 `.../highspeed/anthropic`；个人/团队 Coding Plan 走 `https://api.z.ai/api/anthropic`（Z.ai）或 `https://open.bigmodel.cn/api/anthropic`（BigModel）；Start Plan 两家共用 `https://zcode.z.ai/api/v1/zcode-plan/anthropic`。
- 默认模型集合（当前 config）：个人/团队 Coding Plan 与 off-peak/highspeed 为 `GLM-5.3` + `GLM-5.3-Flash`；Start Plan 为 `GLM-5.3-Flash` + `GLM-5.2` + `GLM-5-Turbo`（config/provider/zcode-builtin.json `providerConfigRules.providerRules[].config.builtinModelIds`）。

### 请求期动态鉴权

- Start Plan 只用共享 ZCode JWT，不经付费套餐的家族 token set（packages/services/src/model-provider/accountProviderRequestAuthService.ts:59-60、88-93）。
- 个人/团队 Coding Plan 使用短期 Project Access Token：换证 IO 前后校验账号 scope 指纹（family + planKind + 组织/项目/商品 + 登录 token 集合的 SHA-256），不一致即 `project_token_scope_invalidated`，防止 401 重试或闲时票据串用新账号/项目（packages/services/src/model-provider/accountProviderRequestAuthService.ts:95-145）。
- Off-peak 的 PAT 逐 attempt 向原账号 owner 刷新，成功后以 `X-Coding-Plan-Api-Key` 头下发并清掉旧值（apps/zcode-cli/packages/adapters/src/model/off-peak-request-auth.ts:8-39）；runner 对 off-peak 与 highspeed 两种派生模式统一走执行作用域 requestAuth Source，避免整包鉴权（含卡 ID）被丢弃（apps/zcode-cli/packages/adapters/src/model/runner.ts:181-222）。

### 权益查询

- Start Plan 余额：`GET /api/v1/zcode-plan/billing/balance?app_version=<ZCODE_VERSION>`，15 秒超时，按 authorization+URL 去重 in-flight 并保留同一响应至发起后 1 秒（packages/services/src/model-provider/zaiStartPlanBilling.ts:9、63-127）；模型集合取 `balances[].capabilities` 中 `model:` 前缀项，缺省回退 `show_name`（:129-155）；`ends_at` 过期的 active plan 用 HTTP Date/`server_time` 归一化为 expired 并过滤无主余额桶（:157-188）。该端点要求 `X-Device-Mid` 头，缺失返回 400 `{"code":3001}`，客户端须归为 unknown availability 而非后端故障（docs/zai-start-plan-provider.md:62-74）。
- BigModel Coding Plan 权益：个人订阅 `status=VALID` 且 `inCurrentPeriod=true`（packages/services/src/bigmodel/codingPlanEntitlement.ts:45-56）；团队走 `querySubscribeDetail` 并附 `bigmodel-organization`/`bigmodel-project` 头，`EFFECTIVE`+`memberGrantStatus=VALID` 才算 available，未验证的新枚举保持 unknown 不擅自解释（:98-132）。
- Start Plan 独立于付费连接：未开通/查询失败只改状态面板，不回退付费额度；推荐弹窗只接受至多 60 秒前采样成功且额度桶未过期的快照（docs/zai-start-plan-provider.md:91-108）。

### 高速卡运行时（highspeed）

- 高速卡是对当前账号 Coding Plan 权益的回合级抽取，与 Off-Peak 同规则按账号 Family 拆分（隐藏 provider 与端点见上文「zhipu-account 接入类别」）。服务契约 `IHighspeedCardService` 五个方法：`prepareTurn` / `getSnapshot` / `invalidateCard` / `getCurrentOwnerKey` / `healthy`（packages/services/src/highspeed/highspeedCard.ts:10-16）。
- `prepareTurn` 是发送前抽卡入口，整体受 1 秒发送预算约束：预算从进入 prepareTurn 起算，门禁判定、加速鉴权解析与 draw 等待共享同一截止时间，耗尽按对应 fallback 原因放行普通发送，后台 draw 继续完成供下一轮使用（packages/services/src/highspeed/highspeedCardService.ts:72、227-232；发送侧预算常量 packages/ui/src/highspeed/highspeedSend.ts:104-107）。Automation 派发的输入轮不参与抽卡——本轮带 `automationId` 即直接 fallback，不读 Task 上粘性的 cronAutomationId（highspeedCardService.ts:223-225）。
- draw 请求的 `provider` 字段只接受服务端白名单的 Coding Plan builtin 身份（`builtin:zai-coding-plan` / `builtin:bigmodel-coding-plan`），由服务层从会话选择的 providerId 解析；Start Plan、Off-Peak、API Key 与自定义 Provider 解析不出白名单值直接降级，把完整 providerId 或账号 Family 透传会被服务端以 3001 参数错误拒绝（packages/shared/src/highspeed.ts:47-62；highspeedCardService.ts:253-261）。新 draw 前还有两道门禁：会话模型必须属于所选 Coding Plan Provider 的模型目录（陈旧的 provider+已下线模型组合按 unavailable 降级）、当前账号支持 Coding Plan；判定异常按不通过处理（highspeedCardService.ts:332-339、356-370）。
- 抽中（`accelerated`）返回本轮执行材料：加速只换端点不换模型——modelSelection 沿用抽卡时提交的模型并带上会话 reasoning 档位（缺档位会被 CLI Registry 以 reasoning-level-missing 拒绝），requestAuth 为 Coding Plan 双 JWT + Team 身份头再加 `X-Highspeed-Card-ID`，并携带声明式 selectionFallback（卡过期业务码 3402 与其他加速失败两条规则，退回目标固定为抽卡时的提交选择，而非 CLI 内存里的会话常驻选择）（packages/shared/src/highspeed.ts:199-222；highspeedCardService.ts:127-182、163-180；3402 语义 highspeed.ts:9-13）。`fallback`（automation/冷却/未抽中/超时/过期/他卡/无套餐/不可用八种原因，highspeed.ts:158-166）不改变本轮普通推理。
- 一张卡绑定 `task_id/provider/model` 三元组；卡有效且属于当前 Task 时模型选择器锁定，过期自动解锁；`next_draw_at` 是服务端冷却权威，冷却期内不重复抽卡（docs/highspeed/highspeed-card-spec.md:19-23）。1 秒预算只结束等待不取消请求；HTTP 传输侧给单次 draw/healthy 请求 20 秒生命期上限，保证慢但合法的 draw 仍能后台落地（packages/services/src/highspeed/highspeedHttpTransport.ts:16-17）。
- `getSnapshot` 返回 `{card, nextDrawAt, drawing}` 供投影与统计卡消费，读取前先做过期结算（highspeedCardService.ts:290-297；消息级卡快照 schema packages/shared/src/highspeed.ts:76-106）；`invalidateCard` 按 cardId 精确作废当前卡——加速 Provider 从 Registry 下架时 Renderer 解锁选择器，旧事件不能误删随后抽到的新卡，冷却时间不变（highspeedCardService.ts:299-306）；`healthy` 以 ownerKey 归属校验卡用量，旧卡不能被当前登录认领，请求前后身份快照一致才返回，产出 prompt/completion tokens 与 duration_seconds 供节省时长统计（highspeedCardService.ts:312-324；packages/shared/src/highspeed.ts:123-132、140-145）。
- 消费链：Renderer 发送路径经 `prepareHighspeedSendContext` 统一拼装单轮 override 与统计卡数据，CLI 仍是最终 admission 权威（packages/ui/src/highspeed/highspeedSend.ts:91-101；SessionPane 调用点 packages/ui/src/v4/SessionPane.tsx:3822-3830）；普通 Decode TPS 的装饰性读取只等发送预算剩余（上限 300ms），超时不阻塞发送、由 Service 层继续完成并缓存（highspeedSend.ts:109-158）。CLI 侧 turn 准入冻结加速卡回退快照、runner 对派生模式统一走执行作用域 requestAuth（见 agent-session-runtime.md「Turn 执行生命周期」与上文「请求期动态鉴权」）；手机远控链路由 Host 注入 prepareTurn 代理，远程 renderer 不可用时以 unavailable fallback 降级（packages/desktop/src/host/windowHostAttachmentRpcPolicy.ts:176-190；packages/desktop/src/renderer/src/remoteWorkspaceSessionServices.ts:8-13）。

### 账户订阅与支付

- 契约面：`ICodingPlanSubscriptionService`（Host 频道 `CodingPlanSubscription`，packages/services/src/coding-plan-subscription/codingPlanSubscription.ts:129-130）在「权益查询」之外补齐购买与订单面：购买预览 `preview`（:85）、支付结果校验 `checkPayment`（:88）、待支付订单 `checkPendingOrders`（:89-91）、Stripe 卡查询/绑定/解绑/支付（:92-97）、PayPal 支持探测 `checkPaypalSupport` 与 setup token/订阅（:98-106）、企业定价/余额/订单试算/下单/待付订单/取消/续付/状态查询（:107-126），以及协议签署 `createSign`/`updateSign`（:86-87）。
- 实现按 family 双 provider 装配：`createCodingPlanSubscriptionService` 同时持有 bigmodel 与 zai 两个 provider 实例，企业读路径（`getEnterprisePricing`）按 `request.family` 路由、缺省走 bigmodel；企业购买闭环（balance/order/pending/cancel/continue/status）按产品决策只走 bigmodel 域，zai Team Plan 仅「读定价 + 团队上下文」（packages/services/src/coding-plan-subscription/codingPlanSubscriptionService.ts:21-44；packages/services/src/coding-plan-subscription/zaiCodingPlanSubscriptionProvider.ts:29-41）。
- 端点与预算：Coding Plan 业务接口 BigModel 走 `<host>/api/biz`、Z.ai 支付走 `<host>/api/pay` 前缀，单请求超时统一 15 秒（packages/services/src/coding-plan-subscription/bigmodelCodingPlanSubscriptionProvider.ts:98-101）。支付校验 `GET /api/biz/pay/check?bizId` 返回 status 字符串（:541-550）；待支付订单 `GET /api/biz/pay/check-pending-orders`（:552-562）。
- 支付路由：Stripe 与 PayPal 全套操作走 `/api/pay/stripe/{query,bind,unbind,pay}` 与 `/api/pay/paypal/{isSupport,setupToken,subscribe}`，并断言 provider 为 zai Coding Plan（非 zai 直接抛错，bigmodelCodingPlanSubscriptionProvider.ts:564-644、825）；协议签署（createSign/updateSign，payType 缺省 `ALI`）遇到 zai providerId 直接抛 `coding_plan_zai_overseas_payment_required`（:508-536、:103）。
- 企业订单会话一致性：enterprise pricing 与组织/项目查询必须同一 OAuth 会话——每次请求前后校验账号材料指纹，中途换号抛 `oauth_account_changed`；token 缺失或 bigmodel token 退化为 zcode JWT 时抛 `<family>_oauth_required`（bigmodelCodingPlanSubscriptionProvider.ts:660-694）。企业订单闭环端点为 `/api/biz/subscription/enterprise/v2/` 下的 `pricing`（带团队项目 enrich）、`balance`、`order/calculate`、`order`（创建）、`orders/pending`、`order/<orderNo>/{cancel,pay,status}`（bigmodelCodingPlanSubscriptionProvider.ts:642-766）。
- Start Plan 预览/认领是独立端点：`GET /api/v1/zcode-plan/billing/preview`（:282）与 `billing/claim`（:349），与 Coding Plan 的按 providerId 解析 preview 路径（:491-506、resolvePreviewPath :1321）不同源。
- 仓库能力图把该域列为 host 侧独立能力群「账户与权益」：OAuth、Credential、Plan Identity、Start/Coding/Team Plan、支付与远端额度（apps/dev-docs/src/data/productCapabilityMap.ts:177-183）。

### 端点路由（endpoint routing）

- 契约：`ProviderEndpointRoutingPort.resolve(requestUrl)` 返回 `{routed, url, headers}` 决策，实现可按需刷新远端配置但不得修改或持久化 provider baseURL（apps/zcode-cli/packages/contracts/src/interfaces/provider-endpoint-routing.port.ts:14-25）。
- 当前唯一实现是静态网关映射：BigModel/Z.ai 的 Anthropic messages 请求分别改写到 `https://zcode.z.ai/api/v1/ultra/anthropic/v1/messages` 与 `/api/v1/ultra-zai/anthropic/v1/messages`，保留 query，其余请求直连（apps/zcode-cli/packages/adapters/src/model/official-coding-plan-gateway.ts:8-38；工厂入口 apps/zcode-cli/packages/adapters/src/model/endpoint-routing-edition/index.ts:5-9）。
- fetch 包装层应用决策：改写请求 URL、合并决策头并删除 `host` 头；`apiKeyId` 只接受账号 owner 返回的 ID，禁止从模型 PAT 或手工 Key 推导（apps/zcode-cli/packages/adapters/src/model/provider-endpoint-routing-fetch.ts:7-50）。
- bootstrap 按 endpointOrigin + 网络配置（proxy/CA）为 key 缓存进程级 routing port，ZCode JWT 从共享凭据 store 读取（apps/zcode-cli/packages/bootstrap/src/provider-endpoint-routing.ts:43-118）；默认网关 origin 为 `https://zcode.z.ai`（packages/shared/src/zcodeEndpoint.ts:2）。

## Prompt Enhance（当前基线已移除的历史能力）

设计文档描述的 Prompt Enhance 是发送前的草稿润色：UI 只负责收集当前草稿与最近对话上下文，把草稿交给已选中的自定义模型供应商润色后回填 composer；真正的网络请求下沉到 `modelProviderService.enhancePrompt()`，由 Host 侧按 `modelProviderId` 重读最新 provider 配置，仅覆盖「自定义模型供应商」场景，原生 CLI/native 模型未接入（docs/prompt-enhance.md:3-19）。协议侧曾把它与 `session/compact` 一起异步化：`prompt/enhance` 保持 composer 草稿工具语义、结果走独立 job notification 不写入会话 timeline，`prompt/enhance/cancel` 与 stop 类控制消息一样绕过 NDJSON 串行处理队列（docs/zcode-protocol-model-backed-control-requests.md:7、15-20、26-33）。

当前基线该能力已整体下线：旧 ZCode Protocol 的 `prompt/enhance` 全簇（含 promptEnhanceResult 通知）已连根删除，删除边界注释把它列入死词清单（packages/shared/src/zcode-protocol/index.ts:26-32）；`enhancePrompt` 在 packages/services 与 CLI 源码中均无实现，`prompt/enhance/cancel` 的 transport bypass 也无对应代码。残留只有三处无生产者的防御性痕迹：UI 对 `prompt_enhance` querySource 的轨迹标签映射（packages/ui/src/ModelTrajectoryPaneParts.tsx:144）、context meter 把这类 sidecar 请求排除出主会话上下文口径的守卫（packages/ui/src/lib/zcodeSessionProjection.ts:3243-3245），以及不再被消费的 `chat.promptEnhance.*` i18n 键（packages/ui/src/i18n/locales/en-US.ts:6407-6417）。docs/prompt-enhance.md 所述「按 provider 运行时选择协议优先级」引用的 claude/codex/gemini 运行时 ID 亦已归一化为 `glm`（packages/shared/src/zcode-agent-policy.ts:5），引用该文档时须注明其描述的是历史形态。

## 服务装配边界

- `ProviderRuntime`（Host 侧）组合 ConfigRuntime、AccountSource、`ProviderRegistryService` 与 Settings/ModelSelection 两个 Facade；远端刷新（`refreshSources`）失败只降级远端更新，不回滚套餐切换也不掩盖账号错误（packages/services/src/model-provider/providerRuntime.ts:66-118、184-200）。
- Settings Facade（`ProviderSettingsFacade`）面向设置页提供 Provider/Model 领域操作与连通性测试入口（packages/provider/src/facades.ts:207；packages/shared/src/model-provider-types.ts:71-81）。
