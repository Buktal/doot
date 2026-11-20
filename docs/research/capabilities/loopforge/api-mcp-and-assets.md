# LoopForge HTTP/MCP API 与资产扩展面

源码基线为 `6f606cf2a7354f05d1dbf2085f4eb832b7e89ccb`（2026-11-19）。本文覆盖 LoopForge 对外的横切扩展面：116 个公共操作的 REST 与 MCP 双暴露机制、OpenAPI 3.1 契约与自描述入口、认证与账号管理面（密码 Cookie 会话 / 个人 `afp_` Bearer Token / 企业 SSO 与本地登录入口 / 平台账号与共享 Key 管理）与请求体上限、项目与仓库目录的归档与标识推导语义、角色资产（规则 / Skills / MCP server / Dockerfile / 环境安装脚本 / 沙箱 profile）的模型与共享/私有边界、MCP 市场与 SkillHub 的导入导出及条目凭据认证（#1072）、外部工作项同步（工蜂/TAPD）的配置与触发端点、平台保留 MCP server（`agentflow-platform`）与知识库只读 MCP（`agentflow-knowledge`，项目级短时效 token）。各操作域的业务语义（定时任务、统计成本、交付闭环等）另有专篇，本文只写 API 与资产面的机制；新增第三方 CLI 需改代码的注册表事实见 [executor-providers.md](./executor-providers.md)。

## 操作清单：HTTP 与 MCP 的单一事实来源

公共能力以 `application.Operation`（name / description / method / path / readOnly 五字段）集中声明，注释明确「user-facing AgentFlow capability exposed through both HTTP and MCP」，路径参数用 `{name}` 形态、与查询参数和 JSON body 分开传递（`internal/application/operations.go:3-12`）。`PublicOperations()` 是唯一的 MCP 能力清单（canonical manifest），内部 worker signals、OTLP 上报、租约与沙箱维护端点被有意排除（`internal/application/operations.go:14-16`）。MCP 服务端直接用该清单构建工具表（`internal/mcpserver/server.go:171-177`），HTTP 路由则在 `internal/httpapi/server.go` 按域注册——两端共享同一份方法与路径定义。

当前基线共 **116 个操作**（对 `operations.go` 逐条清点复核）。按清单内的域分组如下：

| 域           | 操作数 | 操作                                                                                                                                            |
| ------------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 系统自描述   | 4      | health_get、capabilities_get、openapi_get、bootstrap_get（`operations.go:19-22`）                                                               |
| 业务域       | 5      | business_domains_list/save、business_domain_report、project_business_domain_assign/history（`operations.go:23-27`）                             |
| 项目         | 5      | projects_list/save/get/delete/restore（`operations.go:28-32`）                                                                                  |
| 仓库         | 4      | repositories_list/save/delete/get（`operations.go:33-36`）                                                                                      |
| 需求与澄清   | 15     | issues_* 12 个 + clarification_chat/cancel + issues_import_tapd（`operations.go:37-51`）                                                        |
| 执行任务     | 2      | tasks_list/get（`operations.go:52-53`）                                                                                                         |
| 角色定义     | 7      | agents_list/save/get、revisions 三个、agents_delete（`operations.go:54-60`）                                                                    |
| 规则         | 3      | rules_list/save/delete（`operations.go:61-63`）                                                                                                 |
| Skills       | 3      | skills_list/save/delete（`operations.go:64-66`）                                                                                                |
| MCP server   | 3      | mcp_servers_list/save/import（`operations.go:67-69`）                                                                                           |
| 执行器       | 2      | executors_list、executor_models_list（`operations.go:70-71`）                                                                                   |
| Dockerfile   | 3      | dockerfiles_list/save/delete（`operations.go:72-74`）                                                                                           |
| 环境安装     | 3      | environments_list/save/delete（`operations.go:75-77`）                                                                                          |
| 沙箱 profile | 3      | sandboxes_list/save/delete（`operations.go:78-80`）                                                                                             |
| SOP 工作流   | 9      | workflows_list/save/get/delete、revisions 三个、publish、clone（`operations.go:81-89`）                                                         |
| 指标与观测   | 3      | workflow_metrics_get、analytics_get、observability_spec_get（`operations.go:90-92`）                                                            |
| 运行与审批   | 21     | runs_*（含 approve/pass/reject/retry/decline_retry/cancel/pause/resume/refresh_sop 与 eval 三个、日志/遥测/产物读取）（`operations.go:93-113`） |
| 外部同步     | 6      | sync_config_get/save、sync_start、sync_logs_list、sync_status_get、sync_issue_create（`operations.go:114-119`）                                 |
| 通知 Bot     | 1      | notification_bots_list（`operations.go:120`）                                                                                                   |
| 共享定时任务 | 3      | shared_schedule_tasks_list、shared_schedule_versions_list、schedule_jobs_publish（`operations.go:121-123`）                                     |
| 定时任务     | 5      | schedule_jobs_list/save/delete/run、schedule_job_executions_list（`operations.go:124-128`）                                                     |
| 助手         | 6      | assistant_sessions_list/get、assistant_tasks_list/save/delete/run（`operations.go:129-134`）                                                    |

需要区分三个层面：`PublicOperations()` 的 116 个操作是「HTTP 与 MCP 双暴露」的准确范围；HTTP 面本身还注册了大量不在清单内的端点（auth、市场、SkillHub、知识库、Space/房间、runner 机器面等，见 `internal/httpapi/server.go:227-643`）；OpenAPI 契约则介于两者之间（见下节）。

## 项目与仓库目录管理语义

操作清单「项目」「仓库」两域的目录管理语义（`internal/application/operations.go:28-36`）：

- **项目删除是归档式软删除**：`projects_delete` 把项目标记归档——从各列表隐藏，需求、运行、设置与成员全量保留，ID 不释放，`projects_restore` 清除归档标记即恢复（`operations.go:31-32` · `internal/httpapi/projects.go:213-249`）。存储层列表只返回未归档项目、单查仍返回归档项目，使历史页面与恢复路径继续可用（`internal/repo/projects.go:20-21`）。仍有未结束运行或启用中的定时任务时拒绝删除并以 409 逐项报出阻塞项；删除与恢复限项目 Owner 或平台管理员（`internal/httpapi/projects.go:222-236,274-295`）。
- **仓库保存自动推导标识**：`repositories_save` 接受任意一种粘贴的仓库引用（网页地址 / SSH / clone / `git clone` 前缀 / `owner/repo` 路径），name、仓库身份、网页与克隆地址自动推导；显式 `repoUrl` 是权威值，与 `url`/`cloneUrl` 指向不同仓库即拒绝，推导字段不得把地址悄悄改指别仓（`internal/httpapi/catalog.go:185-240`）。GitHub 身份统一归一为 `github:owner/repo` 前缀形态的远端标识（避免与企业项目 ID 冲突），接受 `github:` 简写、`git@github.com:`、`ssh://git@github.com/`、`github.com/` 前缀与 https 网页地址并剥 `.git` 后缀（`internal/domain/public_repository.go:9-38`）；SSH 粘贴保留 SSH transport（119-146），未知 HTTPS 主机按通用 Git transport 处理（150-182）；`localPath` 从执行宿主复制目录进任务工作区，仅平台管理员可设（103-110）。
- **integrateBranch 是可选集成分支**：保存时仅做空白归一；空值表示该仓库不使用集成基线——定时 SOP 跳过 default→integrate 的对齐与运行后合入共享分支（`internal/domain/sync.go:28-33`）。集成例程对它的消费见 [delivery-loop.md](./delivery-loop.md#工作分支集成例程定时-sop)。

## OpenAPI 3.1 契约与自描述入口

契约以 `docs/api/openapi.yaml` 为源、Go embed 进二进制，由 `GET /api/openapi.yaml` 输出（`docs/api/embed.go:6-9` · `internal/httpapi/server.go:717-722`）。文件声明 `openapi: 3.1.0`，标题 LoopForge Platform REST API，描述中重申排除了 worker signals / OTLP / run leases / 沙箱回收等内部契约（`docs/api/openapi.yaml:1-16`）。安全方案三种并列：`bearerAuth`（http bearer）、`cookieAuth`（apiKey in cookie，名 `agentflow_user`）、`basicAuth`（`docs/api/openapi.yaml:3602-3613`）。

契约与操作清单的一致性由测试钉死：`TestOpenAPICoversEveryPublicOperation` 要求 116 个公共操作全部有对应 method+path 且 operationId 唯一，并要求契约操作数不少于清单数；`TestOpenAPIExcludesInternalControlPlane` 禁止出现 `/signals:`、`/api/otel/`、`/leases`、`sandbox-reclaim`（`docs/api/openapi_test.go:12-58`）。当前契约含 178 个 operationId：除 116 个清单操作外，还覆盖 auth token 管理、SkillHub、技能/MCP 文件上传等 HTTP-only 端点（如 `docs/api/openapi.yaml:564-611,1698-1860`）；但并非全部 HTTP 端点都进契约——`/api/mcp-market`、`/api/mcp-servers/custom`、`/api/knowledge/*` 均未出现在 yaml 中。

OpenAPI 契约同时是 MCP 工具输入 schema 的来源：`ToolInputSchema` 解析 embed 的 yaml（懒加载一次），按操作路径推导 `path` 必填字段，从契约路由取查询参数 schema，POST/PUT 再内联 `requestBody` 的 JSON schema 作为 `body`（`internal/mcpserver/schema.go:45-80`）。因此「HTTP 请求体长什么样」与「MCP 工具参数长什么样」由同一份契约生成。

自描述入口有三个：`capabilities_get` 返回全部操作与 MCP 接入信息（`{"streamableHttp":"/mcp","stdioCommand":"agentflow-mcp"}`）；`openapi_get` 返回契约；`bootstrap_get` 并行拉取 14 类目录（项目、仓库、角色、规则、技能、MCP、执行器、Dockerfile、环境、沙箱、SOP、同步配置、定时任务、用户）供 Studio 一次初始化（`internal/httpapi/server.go:707-715,724-788`）。

## MCP 暴露：Streamable HTTP /mcp 与 stdio

MCP 服务名固定为 `agentflow-platform`（版本 1.0.0），与平台保留 MCP server 的 ID 一致（`internal/mcpserver/server.go:21-24` · `internal/domain/agent.go:59-62`）。`/mcp` 是**无状态 Streamable HTTP**：仅接受 JSON-RPC POST，GET 返回 405（提示 stateless Streamable HTTP 只收 POST），DELETE 返回 204 仅作协议兼容、不销毁任何会话（`internal/mcpserver/server.go:179-210`）。JSON-RPC 请求体上限 4 MiB（`internal/mcpserver/server.go:196`）。协议版本接受 `2024-11-05`、`2025-03-26`、`2025-06-18`，未知版本回落 `2025-06-18`，并回写 `MCP-Protocol-Version` 响应头（`internal/mcpserver/server.go:207,310-321`）。`initialize` 声明 tools（listChanged=false）与 resources 能力及一段变更风险提示（`internal/mcpserver/server.go:275-284`）。

`tools/list` 逐个操作生成：name、description（追加 `(METHOD path)`）、inputSchema，以及 annotations——`readOnlyHint` 取操作声明、`destructiveHint` 对非只读的 DELETE 或名字含 reject/cancel 的操作为真、`idempotentHint` 对只读或 PUT/DELETE 为真（`internal/mcpserver/server.go:323-344`）。`tools/call` 参数为 `{path, query, body}` 三段对象（`internal/mcpserver/server.go:26-30`），先经 `ValidateToolInput` 校验再调用（`internal/mcpserver/server.go:346-380`）。

调用落地有两条等价路径：

- **LocalInvoker**（同进程）：用 `httptest` 直接打 gin handler，外层 `/mcp` 请求的 Cookie / Authorization 头透传到合成请求——否则登录态下 `runs_cancel` 这类门禁工具会看到匿名请求返回「请先登录」（`internal/mcpserver/server.go:42-114`）。
- **RemoteInvoker**（远程）：按 `AGENTFLOW_API_URL` 发真实 HTTP，凭据取 `AGENTFLOW_API_TOKEN`（Bearer）或 `AGENTFLOW_API_USER/PASS`（Basic），响应读取上限 32 MiB（`internal/mcpserver/server.go:116-164`）。`cmd/agentflow-mcp` 即基于它提供 stdio 形态（`internal/mcpserver/server.go:212-248`）。

工具结果映射：`content[0].text` 为原始 HTTP body（非 2xx 也原样返回），`isError` 按 HTTP 状态判定；body 可解析为 JSON 时额外给 `structuredContent:{status,data}`（`internal/mcpserver/server.go:382-400`）。除工具外还暴露两个资源模板 `agentflow://runs/{runId}/artifacts/{artifactId}` 与 `agentflow://runs/{runId}/logs`，`resources/read` 内部复用 `runs_artifact_get` / `runs_logs_download` 两个操作（`internal/mcpserver/server.go:411-455`）。

路由挂载在 `g.Any("/mcp")`，入口把 `X-AgentFlow-Chat-Session` 请求头写入上下文，使沙箱内 Agent 经平台 MCP 发起的工具调用能归属到对话会话（`internal/httpapi/server.go:644-648` · `internal/httpapi/conversation_sop.go:15-34`）。除 `/mcp` 外平台还有两个 MCP 面：知识库只读代理（本文末节）与对话会话网关 `/internal/agent-tools/:token/mcp`（按一次性会话 token 鉴权的 JSON-RPC 网关，`internal/httpapi/server.go:651-652` · `internal/httpapi/agent_tool_mcp.go:58-92`，机制详见 conversation-workbench.md）。

## 认证与请求体上限

两种用户身份，优先级为 Bearer 优先、Cookie 次之（`internal/httpapi/auth_tokens.go:96-131`）：

- **密码 Cookie 会话**：`/login.html` 密码登录后签发的 HttpOnly 签名 Cookie（名 `agentflow_user`，`internal/httpapi/auth.go:21`），服务端解析签名用户、校验会话过期并回填库内用户属性（`internal/httpapi/auth_tokens.go:112-130`）。
- **个人 Bearer Token**：登录用户在「我的 Token」创建，形态为 `afp_` + 32 字节随机数的 base64url（`internal/httpapi/auth_tokens.go:302-308`）；名称 ≤128 字符，有效期 1–365 天、默认 90 天（`internal/httpapi/auth_tokens.go:235-246`）。落库只存 SHA-256 哈希与 12 字符前缀，明文仅创建时返回一次，可按 ID 即时撤销（`internal/httpapi/auth_tokens.go:254-268,272-289`）。校验时对 Bearer 原文求哈希查活跃 token（`internal/httpapi/auth_tokens.go:100-110`）。

Token 管理端点（`GET/POST /api/auth/tokens`、`DELETE /api/auth/tokens/{id}`）**只接受登录 Cookie**，显式拒绝 Bearer 调用——防止泄漏的 token 自我增发延续生命周期（`internal/httpapi/auth_tokens.go:291-300` · `docs/api/README.md:29-30`）。

是否强制认证由 `AGENTFLOW_AUTH_REQUIRED` 门控，默认关闭；开启后受保护路径未认证返回 401 + `WWW-Authenticate: Bearer realm="AgentFlow"`（`internal/httpapi/auth_tokens.go:24-31,37-63`）。`/mcp` 属受保护路径；auth 流程（登录/登出/注册/头像等）、洞察接入（自带项目级凭据）与 runner 机器面（一次性绑定码/会话 token）豁免（`internal/httpapi/auth_tokens.go:65-91` · `internal/httpapi/server.go:620-622`）。另有 `-basic-user`/`-basic-pass` 部署级 Basic Auth 兼容层，同样豁免机器面（`internal/httpapi/server.go:222-224,866-890`）。

请求体上限分层：通用 JSON 解码 `decode` 统一 2 MiB（`internal/httpapi/gin_helpers.go:73-88`，文档同口径 `docs/api/README.md:15`）；`/mcp` JSON-RPC 4 MiB（`internal/mcpserver/server.go:196`）；知识库代理 1 MiB（`internal/httpapi/knowledge_proxy.go:86`）；密码/注册 4 KiB（`internal/httpapi/auth_password.go:92`）；技能/MCP 文件上传走 multipart、请求体上限 65 MiB 且受单文件与总量约束（见下节）。

## 登录入口与账号管理面

登录入口全部注册在 HTTP 面、不进操作清单（`internal/httpapi/server.go:238-260`）。`GET /api/auth/current` 是前端会话探针，判定顺序为认证网关透传的员工身份 Header → `agentflow_user` Cookie → 预览本地登录 → 访客兜底（附 SSO `loginUrl`）（`internal/httpapi/auth.go:212-282`）。网关身份信任须 `AGENTFLOW_TRUST_IDENTITY_HEADERS=true` 且请求直接来自回环；配置 `AGENTFLOW_IDENTITY_HEADER_SECRET` 后网关必须携带 `X-AgentFlow-Gateway-Secret`，凡带 `X-Forwarded-For`/`Forwarded`/`X-Real-IP` 的透传请求一律拒绝——否则同宿主反向代理背后的客户端可冒充任意账号（`internal/httpapi/auth.go:39-69`）。Cookie 会话 TTL 为 7 天，超期即清除并落访客分支（`internal/httpapi/auth.go:23-33`）。

- **企业 SSO code 兑换**：`GET/POST /api/auth/exchange` 把 SSO 回跳携带的 code 换成员工身份（`internal/httpapi/auth.go:284-319`）。SSO 客户端配置来自 `AGENTFLOW_SSO_PAAS_ID/APP_TOKEN/AUTH_HOST/AUTH_URI/PHOTO_URI/LOGIN_URL` 与 `AGENTFLOW_APP_DOMAIN` 环境变量（`internal/auth/client.go:102-125`），对认证网关的请求以 RIO 签名头鉴权（`SHA256(timestamp+appToken+nonce+timestamp)` 大写 hex，`internal/auth/client.go:185-205`）。降级设计：网关未配置凭证、网络失败、非 200、响应不可解析或业务失败码一律记日志回落访客身份，不抛阻断异常（`internal/auth/client.go:221-267` · `internal/httpapi/auth.go:299-302`）；兑换到合法员工身份时落库 users 表并回读 ID（304-310）。
- **回跳防 Open Redirect**：登录回跳只接受 `return_url`/`Referer` 中指向本站（请求 Host 或 `AGENTFLOW_APP_DOMAIN` 及其子域）的 http(s) 地址与站内相对路径（拒绝 `//host` 协议相对形式、userinfo 与非 http(s) scheme），否则回落站点根（`internal/httpapi/auth.go:123-178`）。未配置 SSO 时 `LoginURL` 直接返回本地登录页 `/login.html`（`internal/auth/client.go:164-168`）。
- **本地验收登录**：`GET/POST /api/auth/local` 仅当设置 `AGENTFLOW_LOCAL_LOGIN_USER` 且请求直接来自回环（携带任何转发头即拒绝）时开放，POST 另要求 Origin 与请求 Host 同源；满足即签入该环境变量指定的用户，供本机验收免 SSO（`internal/httpapi/auth.go:80-105`）。
- **首管理员与注册开关**：`GET /api/auth/setup` 报告 `needsSetup`（本地账号数为 0）与 `signupEnabled`（`internal/httpapi/auth_register.go:34-37`）。`POST /api/auth/register` 创建的第一个本地账号即为平台管理员；此后自助注册默认开放，`AGENTFLOW_ALLOW_SIGNUP=0/false/no/off` 关闭（代码注释明示公网部署应关闭），关闭后注册返回 403 要求管理员建号；非首个注册账号自动加入内置 welcome 项目（`internal/httpapi/auth_register.go:24-32,61-119`）。密码登录 `POST /api/auth/password` 要求同源 Origin，并与注册共享每 IP 每分钟 10 次、总量 4096 个 IP 的爆破预算——每次请求先扣预算再查询（`internal/httpapi/auth_password.go:17-28,81-115`）；密码长度界为 6–72 字节（bcrypt 只用前 72 字节，`internal/repo/local_accounts.go:20-27`）。
- **头像代理**：登录用户的 `AvatarURL` 统一指向 `GET /api/auth/photo/:spec/:username`（`internal/auth/photo.go:73-81`）。handler 清洗用户名防路径穿越后代理企业 SSO 头像服务（规格归一为 48/100/150/500、签名请求拉员工照片，服务端缓存 1 小时 × 2000 条、响应缓存一天；未配置 SSO 时返回姓名首字母 SVG）（`internal/httpapi/auth.go:369-425` · `internal/auth/photo.go:27-42,177-234`）。

平台管理面集中在 `internal/httpapi/server.go:261-269`，全部要求平台管理员；管理员判定先查库内 `platform_admins` 授权，无库时回落 `AGENTFLOW_PLATFORM_ADMINS` 白名单（逗号/分号/空白分隔）（`internal/httpapi/auth_tokens.go:189-197` · `internal/repo/platform_admin.go:8-29`）。管理面写操作额外要求 Bearer Token 或同源浏览器请求——仅凭 Cookie 不放行（`internal/httpapi/platform_settings.go:21-37`）：

- **成员目录与平台角色**：`GET /api/users` 返回脱敏用户目录（凭据字段剥离，`internal/httpapi/users.go:20-26` · `internal/domain/user.go:169-175,258-263`）；`GET/PUT /api/platform/admins` 授予或撤销 `admin` 平台角色（role 为空/`none`/`revoke` 即撤销，`internal/httpapi/users.go:86-129`）。
- **建号与重置密码**：`GET/POST /api/platform/accounts` 列出成员账号并附当前 `signupEnabled`；POST 由管理员建用户名密码账号（用户名 2–64 位受限字符集、密码 6–72 字节、用户名占用返回 409、创建即加入 welcome 项目，`internal/httpapi/platform_settings.go:39-101`）。`PUT /api/platform/accounts/:id/password` 是管理员重置密码入口，仅适用于密码账号——GitHub 或网关登录的账号不能在此加设密码（`internal/httpapi/platform_settings.go:113-150`）。个人凭据 `PUT /api/users/:id/credentials` 只能由本人修改（CodeBuddy 网络环境枚举与各家 CLI 自定义 Base URL 的无凭据 HTTP(S) 校验，`internal/httpapi/users.go:28-84` · 路由 `internal/httpapi/server.go:270-289`）。
- **平台共享 CodeBuddy Key**：`GET/PUT/DELETE /api/platform/codebuddy-key` 维护平台级共享 Key——Key 本身只写不读，响应只报是否已配置；PUT 校验 Key ≤4096 字符且无空白、网络环境限国际站（空）/国内站（`internal`）/iOA（`ioa`）三态、可用模型白名单按提交顺序去重且 1–32 个（`internal/httpapi/platform_settings.go:152-272` · 上限常量 `internal/repo/codebuddy_sponsor.go:29-30`）。

## 角色资产模型与共享/私有边界

六类资产都存于 catalog 表，模型定义集中在 `internal/domain/assets.go`：

| 资产                            | 模型要点                                                                                                                                                                                                                                   | 私有/共享                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- |
| 规则 RuleDefinition             | Content + Priority；`Global` 标记可绑 `WorkflowIDs`，运行时注入该 SOP 全部 Agent 节点（`assets.go:11-25`）                                                                                                                                 | `ProjectID` + `Shared` 布尔 |
| 技能 SkillDefinition            | Content/Files 之外有 `FileRefs`（二进制文件清单，内容存 skill_files 表按需加载）与 `Source`（市场来源快照标记，非空时文件只读、仅市场更新流可替换）（`assets.go:27-59`）                                                                   | `ProjectID` + `Shared`      |
| MCP server MCPServerDefinition  | `Scope`（project/personal/空=legacy 共享）、Transport stdio/http、Command/Args/URL/Environment/Headers、InstallScript、`AuthType`（空/github-token/credential）+ `CredentialKind`、TimeoutSec 0–600、FileRefs（`assets.go:73-99,306-320`） | 三态 scope + `OwnerUserID`  |
| Dockerfile DockerfileDefinition | Content + Files，沙箱初始化时物化为临时构建上下文（`assets.go:124-133`）                                                                                                                                                                   | `ProjectID` + `Shared`      |
| 环境 EnvironmentDefinition      | Variables + PathEntries + InstallScript，以 `PREFIX` 指向隔离环境根执行一次（`assets.go:138-148`）                                                                                                                                         | `ProjectID` + `Shared`      |
| 沙箱 profile SandboxProfile     | Driver（local/native/docker）、DockerfileID、EnvironmentID、ReadOnlyRootFS（`assets.go:150-172`）                                                                                                                                          | `ProjectID` + `Shared`      |

运行期由 `AgentAssetBundle` 聚合规则/技能/MCP 定义及二进制内容（SkillFiles/MCPFiles），供本地运行时与远程执行机器在沙箱内物化（`internal/domain/assets.go:109-118`）。引擎 `resolveAssets` 按角色绑定解析：规则/技能要求同项目或 Shared（否则回落通用模板），MCP 按 `roleMCPServerVisible` 过滤——scope 为空的跳过、project 必须同项目、personal 必须是本人且非市场安装（`internal/engine/assets.go:78-130,150-161`）。

读写边界两层：

- **中间件层**：`assetWriteGuard` 对非 GET 请求按路径分派——平台级资产（无 ProjectID；MCP 另要求非 personal）仅平台管理员，项目资产走 `requireProjectWriter`（平台管理员、项目 Owner 或非 viewer 成员；`AGENTFLOW_AUTH_REQUIRED` 关闭时放行）（`internal/httpapi/project_write_access.go:15-33,137-192`）。市场安装与自定义 MCP 按 body 里的 scope 判定：personal 放行、project 走项目写权限（`internal/httpapi/project_write_access.go:194-216`）。
- **handler 层引用检查**：共享资产不能删除、被角色/工作流/沙箱引用的资产不能删除（如共享规则取消共享若仍被共享角色引用则 409，`internal/httpapi/catalog.go:625-666,723-737`；通用删除模板 `deleteCatalogAsset` 拒绝共享态与被引用态，内置 `local`/generic Docker 沙箱与 `generic-backend` Dockerfile 不可删，`internal/httpapi/catalog.go:739-772`）。角色同理：共享角色不能删，被工作流引用不能删（`internal/httpapi/catalog.go:413-433`）。克隆共享角色时会连带把其引用的未共享规则/技能提升为共享、并把项目外 MCP 克隆到目标项目（`internal/httpapi/catalog.go:459-542`）。

MCP 资产的响应脱敏：全部 Headers 字面值与键名含 TOKEN/SECRET/PASSWORD/API_KEY 等的环境值替换为 `******`，客户端原样回传即保留原值，`${secret:NAME}` 引用原样展示（`internal/domain/mcp_masking.go:7-28,51-63`）。声明 `github-token` 或 `credential` 认证的资产不允许在 Headers 里存 Authorization（`internal/domain/assets.go:397-429`）。文件类上界：单文件 1 MiB、每资产 500 个文件、总量 64 MiB，技能与 MCP 同标准（`internal/domain/assets.go:256-266`）；上传端点 `/api/skills/:id/files`、`/api/mcp-servers/:id/files/*path` 接受目录或 ZIP 整体替换（`internal/httpapi/server.go:444-453` · `internal/httpapi/mcp_files.go:40-59`）。

## 市场与导入导出

**MCP 市场**目录随二进制 embed（`internal/httpapi/mcp_market_catalog.json`，带 source/tag 元数据；当前快照 source=`loopforge-public`，仅 1 个条目：GitHub 官方远程 MCP，`authType=github-token`，`internal/httpapi/mcp_market.go:20-60`）。条目字段含 ID/别名/分类/标签/图标/URL/transport/authType/`CredentialKind`/official（`internal/httpapi/mcp_market.go:25-41`）。安装 `POST /api/mcp-market/install` **只能装到项目**（「个人范围请添加自定义 MCP」，`internal/httpapi/mcp_market.go:206-219`）：按 ID 或别名查条目、项目内重复安装幂等返回既有行、新建行落 `MarketID`+`Scope=project`+`TimeoutSec=60`（`internal/httpapi/mcp_market.go:83-113,136-147`）。市场 MCP 对用户只读：不能直接修改或上传文件（「市场 MCP 不能直接修改，请移除后重新添加」，`internal/httpapi/mcp.go:41-45,53` · `internal/httpapi/mcp_files.go:22-25`）。通用角色可按目录 ID/别名绑定市场 MCP，运行时按项目内安装解析（`internal/engine/assets.go:241-265`）。

**#1072（commit `6c4226f`，旧基线之后新增）**：市场条目可声明 `authType="credential"` 并附带 `credentialKind`，安装时两者一并带到保存的 MCPServerDefinition——否则凭据认证的 MCP 只能手工定义、无法经市场交付（提交说明 `feat(market): let market items declare credential authentication (#1072)`；改动即 `internal/httpapi/mcp_market.go:36-38,103-108`）。

凭据认证的完整链路：`CredentialKind` 命名平台托管凭据（`RunCredentials.Extra` 的键），资产本身永不存密钥（`internal/domain/assets.go:92-96`）。`RunCredentials.Extra` 只活在内存中的运行沙箱句柄上、绝不序列化进域对象或工作区文件，来源是进程启动时经 `RegisterExtraCredentialSource` 注册的部署级凭据源（开源树内无内置注册点，属部署扩展位）（`internal/runtime/runtime.go:50-77` · `internal/runtime/run_credentials_extra.go:23-46`）。运行期 `BindCredentialMCPHeaders` 按责任用户解析凭据并替换为 `Authorization: Bearer` 头：Agent 调用（`RequireCredentials=true`）缺凭据直接报错，脚本/门禁等机会式绑定则丢弃该 server 并记警告（`internal/runtime/mcp_credentials.go:26-81` · `internal/engine/node_execute.go:793-800`）。`github-token` 认证同类处理，但限定 GitHub 官方端点 `https://api.githubcopilot.com/mcp/`，任意自定义 server 不能借此拿 Git token（`internal/runtime/github_mcp.go:10-46`）。

**自定义与导入**：`POST /api/mcp-servers/custom` 支持 project（项目须存在）与 personal（须登录，记 OwnerUserID）两种 scope，ID 统一名名空间化为 `mcp-custom-<id>-<scope>-<owner>`（超 64 字符折叠为前缀+哈希）（`internal/httpapi/mcp_market.go:246-300,62-74`）。`POST /api/mcp-servers/import` 接受单对象、数组、`{mcpServers|servers:...}` 包裹或按 id 的映射四种 JSON 形态（`internal/domain/assets.go:433-475`），导入平台级需管理员、项目级需项目写权限（`internal/httpapi/mcp.go:81-105`）。

**SkillHub 技能市场**（上游 `https://skillhub.cn`，`internal/httpapi/skillhub_client.go:23`）是只读代理 + 安装快照模式：列表/分类/详情/版本/单文件预览/评测九个 GET 端点转发上游并白名单化参数（分页 ≤50、排序字段白名单、单文件预览 ≤1 MiB 且二进制只给 previewable=false）（`internal/httpapi/skillhub_market.go:22-37,128-159,303-358`）。`POST /api/skillhub/install` 把一个版本下载解包（ZIP ≤65 MiB、文件数 ≤500）后以 `PutSkillSnapshot` 落为**项目技能快照**，`Source` 记录 provider=skillhub/namespace/slug/version；此后普通 PUT 编辑不可篡改 FileRefs/Files/Content/Source（`internal/httpapi/skillhub_market.go:401-493` · `internal/httpapi/catalog.go:703-716`）。`POST /api/skillhub/update` 仅对 skillhub 来源技能生效，更新 Source 版本号并整体替换文件，重读保留并发的元数据编辑；安装/更新用互斥锁串行化查写窗口（`internal/httpapi/skillhub_market.go:511-575,43-46,477-482`）。slug 仅在发布者命名空间内唯一，因此 Source 同时保留 namespace 与 slug（`internal/domain/assets.go:49-59`）。

## 外部工作项同步（工蜂/TAPD）

外部同步的配置与触发端点由 `syncHandlers` 承载（`internal/httpapi/sync.go:12`），路由注册在 `internal/httpapi/server.go:570-576`：`GET/PUT/POST /api/sync/config`、`POST /api/sync/now`、`GET /api/sync/logs`、`GET /api/sync/status`、`POST /api/sync/create`。上文操作清单表「外部同步」域的 6 个操作（`operations.go:114-119`）与这些路由一一对应、HTTP 与 MCP 双暴露；注意两个路由名与操作名不直译——`sync_start` 打 `/api/sync/now`、`sync_issue_create` 打 `/api/sync/create`。

配置模型 `domain.SyncConfig` 持有平台级的工蜂/TAPD MCP URL、自动同步开关、间隔秒数与最近一次同步结果（LastSyncAt/Status/Error）（`internal/domain/sync.go:12-24`）；TAPD workspace/iteration 属于每个 Project，sync_config 上的 legacy TAPD 字段启动时迁移、保存时显式清空，同时保留 LastSync* 与 PlaybookSeedRev 不被请求体覆盖（`internal/domain/sync.go:10-11`、`internal/httpapi/sync.go:30-37`）。保存即生效：PUT/POST /api/sync/config 在 `AutoSyncIntervalSec <= 0` 时缺省 300 秒（`internal/httpapi/sync.go:27-29`），先 `configureSync`（把配置与项目仓库装进同步服务，`internal/httpapi/server.go:50-56`）再 `StartAutoSync`，最后落库（38-44）。自动同步按配置间隔起后台 ticker 周期执行 `PullAll`，间隔下限 30 秒，`AutoSyncEnabled` 关闭或间隔非正时不启动（`internal/tracker/service.go:201-227`）。

`PullAll` 是同步引擎的唯一入口（`internal/tracker/service.go:295-364`）：单飞互斥（进行中再触发报错），逐 GitHub provider 仓库导入 issues、逐带工蜂项目 ID 的仓库经工蜂 MCP client 拉取 issues、再拉全部 TAPD 池的 story/bug，最后清理重复外部需求并把 LastSyncAt/Status/Error 写回配置；每轮按 direction（pull/push）、source（github/gongfeng/tapd）、action、status、count、projectId 记 SyncLog（`internal/domain/sync.go:219-232`）。手动触发 `POST /api/sync/now` 先从 `~/.codebuddy/mcp.json` 重载 MCP 认证 token，再异步执行 PullAll，立即返回 `{"status":"started","syncing":true}`（`internal/httpapi/sync.go:49-59`）。查询两端点：`sync_logs_list` 返回日志，`sync_status_get` 聚合 syncing + config + logs（61-67）。

经外部连接器建单：`POST /api/sync/create` 接受 `issueId + target`（gongfeng/tapd）；需求已手动关联 TAPD ID 时返回 409（要求先清空统计关联 ID 才能新建外部单据，`internal/httpapi/sync.go:86-89`）；gongfeng 目标缺仓库时回落项目默认仓库（90-94）；重载 token 后按 target 调 `CreateGongfengIssue` / `CreateTAPDStory`（98-107）。

管理页在 `web/app/sync-schedule.js`：同步面板内嵌在需求视图（文件注释「Sync Panel (embedded in Issues view)」，`web/app/sync-schedule.js:5-8`），提供来源徽标与按来源的数量统计、最近同步时间与失败诊断摘要（失败消息按分号拆分聚合，32-34）、工蜂/TAPD MCP URL 与自动同步开关/间隔的配置表单（间隔空值展示缺省 300，44-53）、「立即同步」按钮（同步中禁用，56）与最近 20 条同步日志（57）。同步结果对需求生命周期的约束（外部关闭封锁执行、交付锁定、定时认领门槛）归 delivery-loop.md。

## 平台保留 MCP server（agentflow-platform）

`agentflow-platform` 是引擎运行时合成的保留 MCP server，**不是 mcp_servers 表的行**（`internal/domain/agent.go:59-62`）。角色以独立布尔开关 `PlatformMCP` 绑定（不占 mcpServers 列表），开启后每次运行调用的资产包都会追加该定义，使 Agent 获得平台 116 个公共操作作为 MCP 工具（`internal/domain/agent.go:79-83` · `internal/engine/assets.go:131-135`）。

物化定义：`Transport=http`、`URL = base + "/mcp"`、TimeoutSec 60；可选 Bearer 令牌来自环境变量 `AGENTFLOW_PLATFORM_MCP_TOKEN`，只存内存、绝不落库（`internal/engine/assets.go:12-34` · `internal/engine/engine.go:83-86,142-146` · `internal/config/endpoints.go:44-49`）。base 取 `AGENTFLOW_PLATFORM_MCP_URL`，未配置时回落 API 基地址；为空则云运行直接不注入（`internal/config/endpoints.go:59-68` · `cmd/agentflow/main.go:183-189`）。

`PrepareMCPServers` 是资产包进入一次调用的唯一收口：平台自服务的 server（`agentflow-platform` / `agentflow-knowledge`）按目标执行环境的 ServerURL 重写 URL，执行机器传自己的服务地址、云端无地址则丢弃并输出告警（需沙箱可达的 `AGENTFLOW_PLATFORM_MCP_URL` 或 `AGENTFLOW_API_URL`）；同一处完成 github-token 与凭据认证的头部绑定（`internal/runtime/platform_mcp.go:29-72,77-101`）。Agent 节点调用以 `RequireCredentials=true` 走该收口；脚本节点则机会式获得项目级与本个人的 MCP（`internal/engine/node_execute.go:793-800` · `internal/engine/assets.go:267-282` · `internal/engine/run_environment.go:238-246`）。

## 知识库只读 MCP 与项目级短时效 token

`agentflow-knowledge` 是第二个保留 MCP server，同样不是表行（`internal/domain/knowledge.go:8-11`）。角色开关 `KnowledgeBase` 开启后，引擎在解析资产时物化只读知识代理并附加一条内置「知识库使用规范」规则（先 kb_search 检索、引用附 `source@commit:path#L10-L20` 形式的 citation、新知识写工作区 `knowledge.md` 待人工审核，不直接写入）（`internal/domain/agent.go:84-87` · `internal/engine/assets.go:136-141` · `internal/knowledge/rules.go:9-47`）。

上游是平台级接入的 lightcloud kb：管理员在 `/api/knowledge/settings` 配置 URL 与上游 Bearer token，token 永不出服务端（`Public()` 输出前剥离）、写上游仅由人工审核队列（submissions publish/reject）触发，Agent 侧无论开关如何都拿不到写工具（`internal/domain/knowledge.go:24-49` · `internal/httpapi/knowledge.go:54-67,43-47`）。

代理端点挂在机器面前缀 `/runners/knowledge/mcp`（网关登录豁免该前缀），同样是**无状态 Streamable HTTP**（仅 POST JSON-RPC），请求体上限 1 MiB，`initialize` 的 serverInfo 即 `agentflow-knowledge`（`internal/knowledge/rules.go:67-70` · `internal/httpapi/server.go:638` · `internal/httpapi/knowledge_proxy.go:63-98,111-117`）。

认证用**项目级短时效 token**：`afkb1.` 前缀 + base64url 的 claims（`p` 项目 / `u` 用户 / `a` 角色 / `e` 过期时间）+ HMAC-SHA256 签名，TTL 48 小时（须能覆盖长 Agent 节点，但不是持久凭据）（`internal/knowledge/token.go:17-31,35-77`）。签名密钥由上游 token 与会话 secret 派生，**轮换上游 token 即吊销全部在途代理 token**（`internal/knowledge/token.go:23-25,79-91`）。引擎每次角色调用现签一枚（`internal/engine/assets.go:39-55`）。

只读收窄双重执行：`tools/list` 只列上游工具中属于白名单 `ReadOnlyTools`（`kb_search` / `kb_fetch` / `kb_list_sources` / `kb_get_source`）的条目；`tools/call` 剥离客户端工具名前缀后再次校验，非只读工具直接拒绝并提示「新知识请写入 knowledge.md 等待审核」（`internal/knowledge/client.go:21-32` · `internal/httpapi/knowledge_proxy.go:126-140,162-183`）。每次调用还按项目授权来源收窄：search 的 sources 与允许集求交、fetch/get_source 校验来源在授权范围、list_sources 过滤后返回（`internal/httpapi/knowledge_proxy.go:185-246` · `internal/domain/knowledge.go:51-58`）。调用活动记录在内存环形缓冲（200 条上限）供知识库页面展示哪些角色在真实使用（`internal/httpapi/knowledge_proxy.go:21-61`）。
