# T3Code 源码控制、PR 交付与 issue 跟踪

本文覆盖 T3Code 的源码控制集成与 PR 交付闭环：source-control 三层包架构与 8 家 forge、commit-push-PR 一键流、PR 与线程的链接/同步/watch/settlement 联动、review guide 生成、分支/diff 审查面（review.* RPC）、Linear issue 绑定。证据取自源码基线 commit `6ef2c05410b43a06eea6493a0dc66c1c92f5592f`（2026-11-17），引用路径相对 T3Code 仓库根目录。Git 状态、工作区、worktree 与 checkpoint 见 [workspace-checkpoints.md](workspace-checkpoints.md)，本文从 commit 开始。

## source-control 三层包架构

包分三层：

- `packages/source-control-definitions/` 只有一个 `registry.ts`，把 7 家 forge 的 `shared/definition` 组装成客户端与服务器共用的定义注册表 `builtInSourceControlDefinitions`（packages/source-control-definitions/src/registry.ts:18-27）。注册顺序 GitHub 在前，作为未知主机仓库的默认（packages/source-control-definitions/src/registry.ts:12-17）；另给两条独立排序：`claimChangeRequestUrlsFirst`（GitCafe、Cursor Origin、Azure DevOps 先认领 URL，避免被「任意主机名都接同一路由」的 GitHub/Forgejo 抢走）与 `recognizeRemotesIn`（远端识别序，因一个主机名可携带多家标签）（packages/source-control-definitions/src/registry.ts:29-43）。
- `packages/source-control-core/` 持有共享契约与端口。`shared/definition.ts` 定义 `SourceControlDefinition`：每家 forge 一份纯数据 + 纯函数的描述，含 URL 构造/解析（`changeRequestUrl`/`parseChangeRequestUrl`/`parseCommitUrl`/`parseIssueUrl`）、远端识别（`recognizeRemote`）、凭据形态（`credentials`：CLI 名、token 环境变量、app sign-in）、术语（PR/MR 称谓）、动作集 `changeRequestActions`、关闭/创建命令的正则（`changeRequestCloseCommand`/`changeRequestCreateCommand`）、仓库键拼写归一（`repositoryKeyFromRemote`/`canonicalRepositoryKey`）与 issue 容器 `issueScope`（packages/source-control-core/src/shared/definition.ts:255-389）。`makeSourceControlDefinitionRegistry` 在其上实现跨主机查询：按认领序解析 PR/issue/commit URL、识别远端、归一仓库键、按 `issueScope` 定位 issue 容器、`mediaUrl` 认领需凭据的媒体（packages/source-control-core/src/shared/definition.ts:731-898）。server 侧端口有 `SourceControlProvider`（clone/publish/createChangeRequest/checkout 等 git 上下文操作，packages/source-control-core/src/server/SourceControlProvider.ts:117-220）、`PullRequestProviderApi`（列表、详情、activity、diff、评论、review、labels、reviewers、动作 `runAction`、watch 指纹与 `changeRequestEvents` 事件流，packages/source-control-core/src/server/PullRequestProvider.ts:303-642）与 `IssueTrackerApi`（下文 issue 一节）。
- `packages/source-control-{github,gitlab,forgejo,bitbucket,azure-devops,gitcafe,cursor-origin}/` 各自实现 definition 与 server 端 driver（另有 `source-control-testing` 作测试桩）。

server 侧组装：每个 forge 包导出 `SourceControlDriver`，其 `make` 构建随 server 存活单例的 `SourceControlDriverInstance`——含 `sourceControl`、`discovery`、`pullRequests`（可为 null，表示本构建不可读该家 PR）、`issues`（可选）、`fetchMedia`、`signIn`（packages/source-control-core/src/server/driver.ts:52-98）。`apps/server/src/sourceControl/sourceControlDefinitions.ts` 按注册表顺序固定 7 个 driver（apps/server/src/sourceControl/sourceControlDefinitions.ts:11-19），`builtInDrivers.ts` 将其统一构建并接入 `ServerSourceControlHost`（settings/密钥/git 执行面）与限速层（apps/server/src/sourceControl/builtInDrivers.ts:18-31；apps/server/src/sourceControl/ServerSourceControlHost.ts:13-57）。`SourceControlDiscovery` 另探测服务器上的 git/jj 可执行文件（jj 标记为未实现）（apps/server/src/sourceControl/SourceControlDiscovery.ts:48-65）。

## 8 家 forge 清单与差异面

注册表 7 项定义对应 8 个用户可见主机：Forgejo 定义同时服务 Forgejo 与 Gitea（`pickerLabel: "Forgejo / Gitea"`，按主机名含 `forgejo`/`gitea` 或 Codeberg 识别，docs/user/source-control.md:3-4 与 packages/source-control-forgejo/src/shared/definition.ts:73-96）。清单与主要差异：

| kind            | 主机/识别                                   | 凭据形态                                                                                                                                                                                    | `changeRequestActions`                                                                                                |
| --------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `github`        | publicHost `github.com`；企业主机靠凭据认领 | 保存的 token > `GH_TOKEN` > `gh` CLI 登录；另有 app sign-in（packages/source-control-github/src/shared/definition.ts:62-79；packages/source-control-core/src/shared/definition.ts:189-217） | merge/ready/draft/close/reopen/delete-branch/update-branch/启停 auto-merge/revert/approve-workflows（github:116-128） |
| `cursor-origin` | `origin.cursor.com`                         | Origin CLI                                                                                                                                                                                  | merge/ready/draft/close/reopen（cursor-origin:60）                                                                    |
| `gitlab`        | publicHost `gitlab.com`                     | `glab` CLI                                                                                                                                                                                  | 同 GitHub 去 approve-workflows，含 revert（gitlab:60-71）                                                             |
| `gitcafe`       | publicHost `git.cafe`                       | `cafe` CLI 或保存的 token                                                                                                                                                                   | ready/draft/close/reopen/merge/update-branch（gitcafe:82-89）                                                         |
| `forgejo`       | 任意主机（Codeberg 为公共实例）；端口属身份 | `fj`/`tea` CLI                                                                                                                                                                              | merge/close/reopen/update-branch（forgejo:114）                                                                       |
| `bitbucket`     | publicHost `bitbucket.org`                  | 设置里保存 access token 或 email+API token                                                                                                                                                  | 仅 merge/close（bitbucket:107）                                                                                       |
| `azure-devops`  | `dev.azure.com`/`*.visualstudio.com`        | `az` CLI                                                                                                                                                                                    | merge/ready/draft/close/reopen/启停 auto-merge（azure-devops:137-145）                                                |

主要差异面：

- **URL 路由**：GitHub 与 Forgejo 接受任意主机名上的同形路由，因此需要「先认领」排序；Forgejo/Azure DevOps 把端口写进链接 `authority`（forgejo:98-102；azure-devops:121-124）；Azure DevOps 的 SSH 仓库键与 Web 拼写完全不同，靠 `repositoryKeyFromRemote`/`canonicalRepositoryKey` 把 `ssh.dev.azure.com/v3/{org}/{project}/{repo}` 归一为 `dev.azure.com/{org}/{project}/_git/{repo}`（azure-devops:29-76）。
- **issue 容器**：只有 Azure DevOps 定义了 `issueScope`（work item 按项目而非仓库存放，azure-devops:176）。
- **checkout 命令**：各家定义从 CLI 命令文本反向解析参数（如 `gh pr checkout`、`glab mr checkout`、`az repos pr checkout --id`、`cafe pr checkout`），Forgejo 无按号 checkout，改用 `git fetch refs/pull/<n>/head`（forgejo:116-118；azure-devops:146；github:129；gitcafe:90；gitlab:72）。
- **CLI 侧车检测**：定义内正则识别 agent 在 shell 里 merge/close（`changeRequestCloseCommand`，如 forgejo 匹配 `tea pr merge`/`fj pr close`，forgejo:121）或 open（`changeRequestCreateCommand`，如 `gh pr create`），供同步层联动（见下文）。
- **GitHub 独有**：GraphQL 批量读（`batchesReads`）、SSE 事件流、quota/rate-limit 预算（`GitHubQuota`/`GitHubRequestPolicy`）、stack 动作、`changeRequestHeadRef` 的 `refs/pull/<n>/head`；merge 时可剥离 agent 署名（见下文 settlement 前的 mergeMessage 一节）。
- **watch 指纹**：provider 可声明 `getChangeRequestWatchFingerprint`（status/remarks 两个字符串，`coversDetail` 为真时无需读详情即可判断有无变化），GitHub 实现了它，其余主机返回 null 走整读（packages/source-control-core/src/server/PullRequestProvider.ts:417-420）。

## commit-push-PR 一键流

动作模型：`GitStackedAction` 取 `commit` / `push` / `create_pr` / `commit_push` / `commit_push_pr` 五个字面量，进度按 `branch`/`commit`/`push`/`pr` 四相推送，各步终态枚举（commit：created/`skipped_no_changes`/`skipped_not_requested`；push：pushed/`skipped_up_to_date`；PR：created/`opened_existing`）（packages/contracts/src/git.ts:18-51）。客户端经 RPC 以 `run_change_request` 操作触发（`VcsActionOperation`，packages/client-runtime/src/state/vcsAction.ts:33-43），server 入口为 `GitWorkflowService.runStackedAction`，分支变更统一持工作区租约 `withWorkspaceLease`（apps/server/src/git/GitWorkflowService.ts:419-428,198-202）。

`GitManager.runStackedAction` 按请求展开相位（apps/server/src/git/GitManager.ts:3486-3560）：`create_pr` 在分支已推送且无新提交时跳过 push，但配了独立 push remote 时仍 push；`featureBranch` 仅在 commit 类动作可用。

- **commit 步**：`runCommitStep` 调 `generateCommitMessage`，diff/提交摘要经 textGeneration 生成（apps/server/src/git/GitManager.ts:2273,2298）。
- **PR 步**：`runPrStep` 先 `findOpenPr` 命中则返回 `opened_existing`（GitManager.ts:2475-2484）；否则解析 base、读 range 上下文，调 `generatePrContent` 生成标题与描述——输入含 commit 摘要（上限 20k）、diff 摘要（20k）、diff patch（60k）、可选模板（`readChangeRequestTemplate`）、线程上下文与风格策略（GitManager.ts:2497-2520）；body 写临时文件后交 `provider.createChangeRequest`（GitManager.ts:2522-2560），创建后再查一次回填 URL/编号，查询失败只丢元数据不回滚（GitManager.ts:2563-2577）。前置校验拒绝从 detached HEAD 或未推送分支建 PR，且 head 不得等于 base（`ensurePrHeadIsNotBase`，GitManager.ts:2412-2438,2452-2465）。
- **产物**：`GitRunStackedActionResult` 携带各步终态与 PR 的 number/url/base/head，客户端 toast 可直接打开 PR（packages/contracts/src/git.ts:56-81）。

一键流结束后 server 做两件事（apps/server/src/ws.ts:3178,3188）：`linkCreatedPullRequest` 把新 PR 以 `source: "created"` 链到当前线程（apps/server/src/git/linkCreatedPullRequest.ts:50-91）；`refreshPushedPullRequests` 在 push 成功后按 threadId → projectId → 同工作区全部项目的顺序触发 `refreshAfterTurn` 刷新 PR 列表（apps/server/src/git/refreshPushedPullRequests.ts:8-35）。

## PR 链接到线程

线程上的 PR 是 `ThreadPullRequestLink` 列表，键为 `host/repository/number`（归一化与可见性过滤由 core 的 `makeThreadPullRequests` 提供，apps/server/src/sourceControl/threadPullRequests.ts:1-15）。链接有四个来源：

1. **分支发现**：`ThreadPullRequestService` 对未 settled、有分支或已有链接的线程按 `projectId+worktreePath+branch` 分组，用 `git.branchPullRequest` 在 git 侧解析该分支对应的开放 PR，并确认其仓库键与项目身份一致后才派发 `thread.pull-request.sync` 落库；PR 终态时间早于线程创建且非当前 checkout 的被拒为「历史 PR」；已链接 PR 终结时可由开放分支 PR 替换（apps/server/src/orchestration-v2/ThreadPullRequestService.ts:146-404，historical 判定 257-265，替换 288-302）。触发点为线程事件（创建/元数据更新、unsettled、checkpoint 捕获、run 终结）加每分钟一次的兜底扫描（仅捕捉 turn 之外打开的 PR），backfill 最多重试 5 次，子代理线程不扫描（ThreadPullRequestService.ts:457-478,491-503,108,153-159）。
2. **显式链接**：命令面板或 MCP 工具 `link_pull_request`/`link_pull_requests`（连同 `unlink_pull_request`、`list_thread_pull_requests`，apps/server/src/mcp/toolkits/pullRequests/tools.ts:244-345）。
3. **命令创建**：`linkCreatedPullRequest`（一键流，上文）与 `PullRequestSyncReactor.linkCreatedChangeRequests`——后者从 agent 跑的 shell 命令识别「create 命令 + 输出中独占一行的 PR URL」自动链接，commandId 稳定绑定到具体命令，重复 settlement 不会复活用户手动 unlink 的链接（apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:762-787）。识别器 `changeRequestsCreatedBy` 防误报：只有 create 命令执行的输出才算数；其他命令里出现过该编号、或输出命令本身会列 PR（`gh pr list` 等）、或 URL 数多于 create 数时全部放弃（PullRequestSyncReactor.ts:155-185，命令正则 54-96）。
4. **stack 层**：同步读回 stack 时，把同 stack 未链接的兄弟层以 `source: "stack"` 自动补链，已 dismiss 的层（墓碑）不复活（PullRequestSyncReactor.ts:467-496,209-221）。

## PR 同步与 watch

**同步（PullRequestSyncReactor）**：持有链接的 PR 按 `projectId+host+repository+number` 分组轮询，全量扫描每 1 分钟一次（apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:886-891）。节奏分级（PullRequestSyncReactor.ts:42-52,381-406）：

- 打开且 30 分钟内有更新的 PR 每轮都读；静默超 `QUIET_AFTER_MS`（30 分钟）后降为每 5 分钟（`QUIET_SYNC_INTERVAL_MS`）；
- 非 open 链接走慢档 15 分钟（`SLOW_SYNC_INTERVAL_MS`）；关闭超 24 小时（`CLOSED_FINAL_AFTER_MS`）不再读；
- 读失败从 60 秒起指数退避，上限 15 分钟；`not-found`/主机不可读记入 `missing` 只走慢档；rate-limit 按「项目+主机」暂停至 `retryAt`（PullRequestSyncReactor.ts:374-379,629-651）；
- 读并发分两池：支持批量读的主机宽 100，逐 PR 读（CLI 进程）的窄 25（PullRequestSyncReactor.ts:652-658）。

每次读回后 diff 快照（state/title/branches/draft/updatedAt/作者/additions/deletions/changedFiles/reviewDecision/checksState/mergeability/rebaseRequired），有变化才派发 `thread.pull-request-link.sync`；GitHub 对 base push 后短暂返回的 `unknown` mergeability 沿用上一次已知值（PullRequestSyncReactor.ts:223-259,497-509）。GitHub 还提供主机侧事件流（SSE event-subscriptions，订阅 review submitted/head changed/state changed/merge conflict/check suite 五类事件，静默 45 秒判断线，被拒暂停 1 小时、达订阅上限暂停 10 分钟），事件到达即触发该 PR 的即时读；无事件流的主机仅靠轮询（packages/source-control-github/src/server/gitHubPullRequestEvents.ts:9-34；packages/source-control-core/src/server/PullRequestProvider.ts:421-428）。

对 agent 侧车命令的联动（PullRequestSyncReactor.ts:842-884）：识别到 merge/close 命令结束或 run 终结即刷新该线程未终结链接（`--auto` 先返回后合并的场景靠 run 结束再读一次）；识别到 push 命令（`git push`/`gh stack push`/`cafe stack submit`/`jj git push`）则派发 `checks-reopen`，让 watch 重新等检查。

**watch（PullRequestWatchReactor）**：agent 通过 `watch_pull_request` 工具请求「看住」某个 PR（`unwatch_pull_request` 停止；子代理线程拒绝 watch，由父线程持有；merged 的 PR 拒绝开启 watch）（apps/server/src/mcp/toolkits/pullRequests/tools.ts:327-355；apps/server/src/pullRequest/PullRequestWatchService.ts:119-125）。服务端按「项目+PR」把同组 watch 合并共享一次读，组内并发读上限 4，每 2 分钟一轮扫描（`SWEEP_MINUTES = 2`，注释：检查以分钟计，更快只是浪费主机配额）（apps/server/src/orchestration-v2/PullRequestWatchReactor.ts:46-48,759-765,831-893）。GitHub 上先读指纹，指纹没变就跳过整读，使轮询保持在其 rate limit 内；指纹读法下 30 分钟（`FINGERPRINT_REREAD_MS`）、无指纹 10 分钟（`QUIET_REREAD_MS`）强制整读一次以捕捉评论编辑（PullRequestWatchReactor.ts:49-50,152-183）。watch 的首次读作为基线，避免把扫描前完成的 CI 当旧闻（PullRequestWatchReactor.ts:867-876）。

唤醒条件与参数（apps/server/src/orchestration-v2/pullRequestWatch.ts:10-25,40-55）：检查失败、必需检查全部通过、workflow 等待维护者批准、他人新评论/review、分支冲突、需要 rebase；github.com 上还包括 merge queue 丢弃 PR（带 GitHub 给出的原因）。head SHA 变化（被推新提交）会重置各项基线。停止条件（`WatchEndReason`，PullRequestWatchReactor.ts:120-126,543-550）：merged、closed、连续 8 次读失败（`READ_FAILURE_LIMIT`，传输类失败除外——可恢复的失败保留 watch）、连续 10 次只带来评论的唤醒（`PULL_REQUEST_WATCH_WAKE_LIMIT = 10`，防 bot 回复循环）、线程 settled、子代理、用户停止。head 超 15 分钟无任何检查会收到「无检查上报」的提醒（`PULL_REQUEST_WATCH_NO_CHECKS_MS`）。rate limit 只暂停不结束 watch。唤醒以通知注入线程，由 agent 决定下一步。

## settlement 与线程完结联动

自动 settlement 的判定（apps/server/src/orchestration-v2/ThreadSettlementService.ts:213-266）：

- 任一可见链接快照缺失或仍为 open 时，PR 不参与结算——只能走不活动计时；
- 全部链接到达终态后，取最晚终态时间：`pullRequestSettles` 要求 PR 为 closed，或 merged 且设置开启「merge 后自动结算」（`autoSettleOnMerge`），且终态时间不早于线程创建/最后用户消息；满足即按活动时间结算（ThreadSettlementService.ts:138-162,234-242）；
- watch 是显式阻断项：待处理后台任务里含 PR watch 的线程不自动结算，防止静默丢掉 reviewer 后续评论（ThreadSettlementService.ts:164-178，`isPullRequestWatchTask` 判定 174）；`autoSettleKeepPullRequests` 开启时，有 PR 的线程永不按不活动结算（ThreadSettlementService.ts:252-253）；
- 线程被 settle 的事件反过来终止其全部 watch（`endsWithoutRead` 的 `settled` 分支，PullRequestWatchReactor.ts:543-550），并触发一次未终结链接的补读以拿到新鲜状态再落结算（PullRequestSyncReactor.ts:874-876）。

merge 侧还有一个可选剥离：`removeAgentCreditsOnMerge` 时 `mergeMessage.ts` 从 GitHub merge/squash 提交信息中删除已知 agent 邮箱的 `Co-Authored-By` 行与 `Generated with/by …` 行（含代码围栏保护），人工署名保留（packages/source-control-core/src/server/mergeMessage.ts:1-30）。

## review guide

review guide 由设置 `reviewGuidesEnabled` 总开关，关闭时 generate 直接拒绝（apps/server/src/pullRequest/PullRequestReviewGuideService.ts:451-455）。流程（`PullRequestReviewGuideService.generate`）：

1. **归属**：guide 只能由 checkout 了该 PR 所属仓库的项目生成（`requireOwnRepository`，PullRequestReviewGuideService.ts:97-124）；结果按 `host/repository#number` 落库，全 server 共享（PullRequestReviewGuideService.ts:126-137,417-427）。
2. **认领运行**：按 PR 键 + 当前 headSha 原子认领，同 head 的重复请求复用进行中的运行；认领期间 head 变化则拒绝（PullRequestReviewGuideService.ts:476-497）。
3. **临时 checkout**：在项目仓库上 fetch base 到运行私有的 ref（`refs/t3/review-guide/{runId}/base`，避开 FETCH_HEAD 全局竞争）、按「本地对象 → fetch 指定 sha → 分支 → 主机 `changeRequestHeadRef`」顺序解析 head，再以 `--detach` 加临时 worktree 并禁用 hooks（只读不触发安装/LFS），算出 merge-base（PullRequestReviewGuideService.ts:154-332，hooks 禁用 305-320）。
4. **读与生成**：读 name-only + `--unified=0` patch（上限 64 MB）作为真实变更底账；调 `generateReviewGuide` 输入详情、activity、栈层与项目级 `reviewGuideInstructions`，模型由设置解析（PullRequestReviewGuideService.ts:334-364,366-428）。
5. **归一化**：生成结果对照真实 diff 归一（`normalizeReviewGuide`/`parseReviewGuideChange`），保证引用的行与文件真实存在，随 guide 保存 headSha 与模型选择，供客户端判断 guide 是否已过期（PullRequestReviewGuideService.ts:417-427）。

agent 侧工具为 `write_pull_request_guides`（批量发起，逐项目走各自 checkout）与 `read_pull_request_guide`（apps/server/src/mcp/toolkits/pullRequests/tools.ts:387-420）。

## 分支与 diff 审查面（review.* RPC）

review.* 三个 WS 方法（`review.getBranchCommits`/`review.getDiffPreview`/`review.getDiffFileContents`，packages/contracts/src/rpc.ts:499-501）是客户端在本仓库上检查分支差异与未提交改动的读取面，与上节 PR review guide（面向单个 PR 的生成式产物）是两个域：review.* 无 PR、无生成、直接读本地 git。

- 服务面 `ReviewService` 暴露同名三方法（apps/server/src/review/ReviewService.ts:31-42）。入参 cwd 先 realpath 再校验必须落在 server workspace root 或已知工作区内，否则拒绝（ReviewService.ts:81-101）；无仓库时 `getDiffPreview` 返回空 sources，`getBranchCommits`/`getDiffFileContents` 以「需要 Git 仓库」报错（:102-154）。
- diff 源类型三种：`working-tree`（未提交改动）、`branch-range`（相对基点的分支区间）、`commit`（单提交，仅单文件读取）；输入可选 `ignoreWhitespace`、`trackedOnly`（跳过 untracked 扫描）、`metadataOnly`（只取统计不要 patch）（packages/contracts/src/review.ts:6-22,42-46）。`getBranchCommits` 返回 sha/subject/committedAt 列表并带 truncated 标记（review.ts:30-41）；preview 源带 diffHash、truncated、`patchesDeferred` 与逐文件 stat（changeType 五类 change/rename-pure/rename-changed/new/deleted 加 additions/deletions）（review.ts:58-82）；`getDiffFileContents` 返回单文件新旧全文，用于展开未变更 diff（review.ts:83-98）。
- git 实现：working-tree diff 经临时 index 生成——`read-tree --empty` 后加入 untracked 文件，超过 5,000 个文件或 256 MiB 直接不进 review 索引并报告 incomplete；staged deletions 仍从真实 index 读取（apps/server/src/vcs/GitVcsDriverCore.ts:96-98,3628-3735）。branch-range 的基点解析 merge-base，分支基点可固化在 git config `branch.<name>.t3-merge-base-ref`（GitVcsDriverCore.ts:2121,3356-3359,3836）；patch 输出上限 120,000 字节、元数据 16 MiB（GitVcsDriverCore.ts:93-94）。
- 客户端消费（packages/client-runtime/src/state/review.ts:23-51）：环境域查询原子族，staleTime 5 秒；旧 server 兼容预检——整仓 preview 未完成时先以 `trackedOnly: true` 取一轮（旧 server 忽略该参数、直接返回完整结果），不完整才先发 tracked 部分再取全量；patch 读取经 4 并发信号量。

## Linear issue 绑定与状态同步

**端口**：`IssueTrackerApi` 是每个 tracker 实现的中立端口：`capabilities` 声明能做什么（create/comment/edit/labels/assignees/reactions/templates/linkedPullRequests/events/search），服务层拒绝越界调用；统一失败形状 `IssueTrackerError`（missing-tool/unauthenticated/rate-limited/not-found/failed），前两者使整个 workspace 停用该 tracker（packages/source-control-core/src/server/IssueTracker.ts:1-56,97-190）。Git 主机型 tracker 由各 forge driver 的 `instance.issues` 提供（GitHub/GitLab/Azure DevOps/Forgejo 四家，docs/user/source-control.md:361-365）；独立凭据型 tracker 实现 `StandaloneIssueTrackerApi`：带 `standalone` 描述符、`parseIssueUrl`（URL 里携带 workspace 以区分同名 scope）与 `probeCredential`（存密前探测账号与可达 scope）（packages/source-control-core/src/server/IssueTracker.ts:192-216）。注册表把两类拼在一起，`STANDALONE_TRACKERS = [LinearDriver.make]`（apps/server/src/issue/IssueTrackerRegistry.ts:40-48）。

**Linear 实现**：scope 是 team key（`ENG`），issue key 为 `ENG-123`；凭据为 Personal API key（host `linear.app`），capabilities 全开（packages/issue-tracker-linear/src/server/LinearIssueTracker.ts:31-69）。状态映射：类型为 `completed`/`canceled`/`duplicate` 的工作流状态视为关闭，`setState` 的 closed 取该队第一个 completed 态、`canceled` 作关闭原因；列序按 Linear 固定类型序 + `position`；评论每页 50（LinearIssueTracker.ts:70-80）。凭据经 `IssueTrackerHost` 每次调用现读，设置里保存即生效（packages/source-control-core/src/server/IssueTrackerHost.ts:12-22）。

**项目绑定**：每项目至多绑定一个 standalone tracker scope，持久化为 `issue_tracker_bindings` 一行（projectId/tracker/scope）；删除凭据时级联解绑该 tracker 的全部项目（apps/server/src/persistence/IssueTrackerBindings.ts:11-25,76-94）。Git 主机型绑定不需要行：按项目远端的 provider kind 直接解析到同名 tracker，scope 取定义的 `issueScope`（Azure DevOps 为项目，其余为仓库路径）（apps/server/src/issue/IssueService.ts:1-4,84-94）。写入边界：issue 不在本项目 canonical 仓库（或绑定 scope）内时一律只读，标题/正文/labels/assignees/状态/评论/reaction 各写操作都要先过归属校验（IssueService.ts:134-143）；跨项目解析 URL 时优先指定项目，其余 scope 只读（IssueService.ts:164-174）。列表默认每 scope 取 50 条、scope 间并发 4，逐 tracker 分组返回（IssueService.ts:49-50）。

**agent 工具与线程链接**：MCP 工具集为 `list_issues`/`read_issue`/`create_issue`/`comment_on_issue`/`set_issue_state`/`link_issue`/`unlink_issue`/`list_thread_issues`（apps/server/src/mcp/toolkits/issues/tools.ts:241-370）；`link_issue` 把 issue 以链接挂到线程，线程详情里与 PR 并列展示。issue URL 由各定义的 `parseIssueUrl` 按认领序解析，与 PR 链接共用同一套主机路由识别（packages/source-control-core/src/shared/definition.ts:794-803）。

## GitHub stacks

provider 层为 GitHub（与 GitCafe）暴露 stack 成员关系：`getChangeRequestStack` 返回层列表（编号/分支/状态/标题/head sha）（packages/source-control-core/src/server/PullRequestProvider.ts:430-432,140-155）。同步 reactor 发现某链接属于一个 stack 时自动补链兄弟层，并在层列表变化时标记同 stack 的其他组重读（PullRequestSyncReactor.ts:467-496,582-608）。动作层提供 `runAction` 的 `stackNumber`/`expectedStackHeads`（乐观并发：期望的各层 head sha 不符则拒绝合并）（PullRequestProvider.ts:511-521）。GitHub 无 stack-rebase API，rebase 由本地按层重放实现：自底向上对每层 `rebase --onto`，失败时保留已完成层并在错误信息中指明停在几号 PR（packages/source-control-github/src/server/githubStackActions.ts:205-215；packages/source-control-github/src/server/githubStackRebase.ts:54-135）。
