# GitHub Issues

在 `Buktal/Doot` 的 GitHub Issues 存放 issue 和 spec。用 `gh` 操作，在支持 `--repo` 的命令中指定此仓库，并替换 `gh api` 路径中的 `{owner}/{repo}`。

## Issue 操作

- 发布 spec 或 ticket 时，用 `gh issue create --title "<标题>" --body-file <文件>` 创建 issue。
- 用 `gh issue view <issue> --json number,title,body,state,labels,author,createdAt,updatedAt,comments` 读取 issue。
- 用 `gh issue list` 列出 issue，按需加 `--state` 和 `--label`。
- 用 `gh issue comment <issue> --body-file <文件>` 评论，用 `gh issue edit <issue>` 的 `--add-label` 和 `--remove-label` 调整标签。关闭时先评论说明，再用 `gh issue close <issue>`。

## 子 issue 与依赖

- 创建子 issue 时给 `gh issue create` 加 `--parent <父 issue>`，或用 `gh issue edit <父 issue> --add-sub-issue <子 issue>` 关联已有 issue。
- 创建被阻塞的 issue 时给 `gh issue create` 加 `--blocked-by <阻塞 issue>`，或用 `gh issue edit <issue> --add-blocked-by <阻塞 issue>` 添加依赖。用 `gh issue view <issue> --json blockedBy` 查看阻塞项。所有阻塞项关闭后可领取该 issue。
- 原生关系不可用时，在子 issue 正文开头写 `Part of #<父 issue>`，并把子 issue 加入父 issue 的任务列表。在被阻塞的 issue 正文开头写 `Blocked by: #<阻塞 issue>`。

## PR 分诊

**PRs as a request surface: no.**

启用后，用 `gh pr view <编号> --json number,title,body,state,labels,comments` 和 `gh pr diff <编号>` 读取 PR，用 `gh pr comment`、`gh pr edit` 和 `gh pr close` 应用分诊结果。分诊队列用 `gh api --paginate 'repos/{owner}/{repo}/pulls?state=open'` 列出开放 PR，按 `author_association` 排除 `OWNER`、`MEMBER` 和 `COLLABORATOR`。Issue 和 PR 共用编号，只有编号时先查 PR，再按需查 issue。

## Wayfinder

- 用带 `wayfinder:map` 标签的 issue 记录 map。子 issue 按类型用 `wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling` 或 `wayfinder:task`。首次使用缺失的标签时，用 `gh label create <标签>` 创建。
- 用 `gh api --paginate 'repos/{owner}/{repo}/issues/<map>/sub_issues'` 读取子 issue，原生关系不可用时读 map 的任务列表。按 map 的顺序查找仍开放且已解除全部阻塞的子 issue。
- 领取时用 `gh issue edit <issue> --add-assignee @me`。完成后评论并关闭子 issue，再把决定和链接补入 map。
