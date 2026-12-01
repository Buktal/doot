/**
 * Bilingual copy for local Git status, diff viewer, branch switching, and commit workflows.
 * Owned alongside `features/git` and assembled by `lib/i18n.ts`.
 */
import { defineLocaleBundle } from "@/lib/i18nBundle";

export const gitLocale = defineLocaleBundle({
  "zh-CN": {
    git: {
      sourceUnstaged: "未暂存",
      sourceStaged: "已暂存",
      sectionConflicted: "冲突",
      sectionModified: "已修改",
      sectionUntracked: "未跟踪",
      stageAll: "全部暂存",
      unstageAll: "全部取消暂存",
      stageFile: "暂存",
      unstageFile: "取消暂存",
      refresh: "刷新变更状态",
      revealInFileTree: "在文件树中定位",
      binaryShort: "二进制",
      statusModified: "已修改",
      statusAdded: "新增",
      statusDeleted: "已删除",
      statusRenamed: "重命名",
      statusUntracked: "未跟踪",
      statusConflicted: "冲突",
      loadingStatus: "正在读取 Git 变更状态…",
      statusErrorTitle: "无法读取 Git 状态",
      notRepositoryTitle: "当前目录不是 Git 仓库",
      notRepositoryDescription:
        "「{{name}}」为普通本地目录，可在「文件」标签页中浏览项目文件。",
      gitUnavailableTitle: "未检测到本机 git CLI",
      gitUnavailableDescription:
        "当前环境不可执行本机 git 命令，请先安装 Git 并确保其位于系统 PATH 后重试。",
      workspaceUnavailableTitle: "工作区目录不可访问",
      workspaceUnavailableDescription:
        "该工作区目录可能已被移动或删除，请先重新定位目录。",
      cleanTreeTitle: "工作区很干净",
      cleanTreeDescription: "当前没有未暂存或已暂存的本地变更。",
      cleanTreeDescriptionBranch:
        "分支 {{branch}} 当前没有未暂存或已暂存的本地变更。",
      noUnstagedTitle: "暂无未暂存变更",
      noUnstagedDescription: "当前有 {{count}} 项改动位于已暂存列表。",
      noStagedTitle: "暂无已暂存变更",
      noStagedDescription: "当前有 {{count}} 项未暂存改动等待暂存。",
      switchToUnstaged: "查看未暂存",
      switchToStaged: "查看已暂存",
      writeLeaseBusyTitle: "Agent 正在写入当前工作区",
      writeLeaseBlockedDescription:
        "当前工作区有正在执行的 Agent 写入轮次，暂存与取消暂存已暂时禁用；仍可只读查看状态与 Diff。",
      writeLeaseBlockedTooltip:
        "当前工作区有正在执行的 Agent 写入轮次，完成后恢复操作",
      diffSelectFileTitle: "选择变更文件查看 Diff",
      diffSelectFileDescription:
        "从变更列表中选择任一文件，即可在此对比修改细节并按文件暂存。",
      diffViewerAriaLabel: "文件 {{path}} 的 Git 差异对比",
      diffStyleUnified: "统一",
      diffStyleSplit: "分栏",
      closeDiff: "关闭差异视图",
      loadingDiff: "正在加载文件差异…",
      diffErrorTitle: "无法加载文件差异",
      binaryDiffDescription:
        "检测到二进制文件变更，不支持文本差异对比，可通过外部应用或文件管理器查看。",
      truncatedDiffTitle: "文件差异超出 8 MiB 预览上限，已截取安全前段",
      truncatedDiffDescription:
        "完整差异大小 {{size}}（上限 {{limit}}），以下仅展示前 256 KiB 纯文本内容。",
      emptyDiffTitle: "无文本差异内容",
      emptyDiffDescription:
        "该文件未产生可展示的文本差异（可能仅变更了文件模式或为空文件）。",
      branchSwitcherHeading: "切换本地分支",
      branchSwitcherBack: "返回变更摘要",
      branchSwitcherAria: "当前 Git 分支：{{branch}}，点击切换或新建分支",
      branchSearchPlaceholder: "搜索本地分支…",
      branchClearSearch: "清除分支搜索",
      detachedHeadLabel: "分离头指针 · {{shortOid}}",
      detachedHeadHint:
        "当前处于分离头指针（{{shortOid}}），切换分支或新建分支即可绑定。",
      branchFallbackLabel: "Git 分支",
      loadingBranches: "正在读取本地分支…",
      branchSearchEmpty: "未找到匹配「{{query}}」的本地分支",
      branchListEmpty: "当前仓库暂无本地分支",
      branchDirtyCount: "{{count}} 项未提交变更",
      createBranchAction: "新建分支…",
      createBranchDialogTitle: "新建本地分支",
      createBranchDialogDescription:
        "基于当前 HEAD 创建新的本地分支并立即切换过去。",
      createBranchNameLabel: "分支名称",
      createBranchNamePlaceholder: "例如 feat/workspace-git",
      createBranchNameHelper:
        "仅允许合法 Git 分支名，不包含空格或连续双点（..）。",
      createBranchConfirm: "创建并切换",
      createBranchSuccess: "已创建并切换到分支 {{branch}}",
      switchBranchSuccess: "已切换到分支 {{branch}}",
      switchAssistBlockedTitle: "切换分支被本地更改阻塞",
      switchAssistBlockedTrackedDescription:
        "切换到 {{branch}} 会覆盖以下已跟踪文件的本地修改。",
      switchAssistBlockedUntrackedDescription:
        "切换到 {{branch}} 会覆盖以下未跟踪的本地文件。",
      switchAssistBlockedHelper:
        "可以先将当前本地更改提交到当前分支，再自动重试切换。",
      switchAssistAffectedFilesLabel: "受影响的本地文件",
      switchAssistProceedCommit: "提交当前更改并切换",
      switchAssistCommitTitle: "提交当前更改并切换分支",
      switchAssistCommitDescription:
        "提交全部当前本地更改后，将自动重试切换到 {{branch}}。",
      switchAssistRouteLabel: "目标切换路径",
      switchAssistCommitHelper:
        "输入提交说明（按 {{shortcut}} 快速提交并切换）；若提交或切换失败，已输入内容会保留。",
      switchAssistBack: "返回文件列表",
      switchAssistCommitAndSwitch: "提交并切换",
      switchAssistRetryTitle: "提交已完成，重试切换分支",
      switchAssistCommitSucceededNotice:
        "当前本地更改已提交。请处理以下问题后直接重试切换到 {{branch}}。",
      switchAssistRetryAction: "重试切换分支",
      commitDialogTitle: "本地提交",
      commitDialogDescription:
        "为本次本地更改填写提交说明；仅创建本地提交，不自动推送到远程。",
      commitScopeSummaryLabel: "本次提交范围",
      commitScopeAllLabel: "已暂存 + 未暂存更改",
      commitScopeStagedOnlyLabel: "仅提交已暂存更改",
      commitScopeCountsBreakdown:
        "已暂存 {{staged}} 项 · 未暂存 {{unstaged}} 项",
      commitMessageLabel: "提交说明",
      commitMessagePlaceholder: "输入提交说明，支持多行正文…",
      commitIncludeUnstaged: "包含未暂存更改",
      commitUnstagedBadge: "{{count}} 项未暂存",
      commitNoChangesInScope:
        "当前提交范围内没有可提交文件。请先暂存文件或勾选「包含未暂存更改」。",
      commitShortcutHint: "{{shortcut}} 提交",
      commitConfirmAction: "提交",
      commitActionShort: "提交",
      commitSuccess: "已创建本地提交 {{shortOid}}",
      commitIdentityMissing:
        "未检测到完整的 Git 提交身份（user.name / user.email），请先在终端配置 git config 后再提交。",
      commitMessageRequired: "请输入提交说明后再提交。",
      fileCountLabel: "{{count}} 个文件",
      composerPillChangedFiles: "{{count}} 个文件变更",
      composerPillDirtyAria:
        "{{count}} 个文件变更，新增 {{additions}} 行，删除 {{deletions}} 行",
      composerPillCleanAria: "当前分支 {{branch}}，工作区干净",
      composerPillCommitCleanTooltip: "当前没有可提交的本地更改",
      viewAllChanges: "查看全部变更",
      commitChangesAction: "提交更改",
      errorInvalidBranchName: "分支名称无效，请检查命名格式后重试。",
      errorBranchAlreadyExists: "分支「{{branch}}」已存在，请换一个名称。",
      errorTargetBranchNotFound: "未找到目标本地分支「{{branch}}」。",
      errorTrackedOverwrite:
        "切换到「{{branch}}」会覆盖本地已跟踪修改，请先处理冲突文件。",
      errorUntrackedOverwrite:
        "切换到「{{branch}}」会覆盖本地未跟踪文件，请先处理冲突文件。",
      errorConflictsPresent:
        "当前仓库存在未解决的合并冲突，请先解决冲突后再执行该操作。",
      errorOperationInProgress:
        "检测到正在进行的合并、变基或拣选操作，请先完成或中止后再执行。",
      errorBranchInOtherWorktree:
        "分支「{{branch}}」已在其他 Git worktree 中检出，无法在此切换。",
      errorWriteLeaseBusy:
        "当前工作区有正在执行的 Agent 写入轮次，请等待完成或停止后再执行 Git 写操作。",
      errorBranchMutationGeneric:
        "Git 分支操作未能完成，请检查仓库状态后重试。",
    },
  },
  "en-US": {
    git: {
      sourceUnstaged: "Unstaged",
      sourceStaged: "Staged",
      sectionConflicted: "Conflicted",
      sectionModified: "Modified",
      sectionUntracked: "Untracked",
      stageAll: "Stage all",
      unstageAll: "Unstage all",
      stageFile: "Stage",
      unstageFile: "Unstage",
      refresh: "Refresh changes",
      revealInFileTree: "Reveal in File Tree",
      binaryShort: "BIN",
      statusModified: "Modified",
      statusAdded: "Added",
      statusDeleted: "Deleted",
      statusRenamed: "Renamed",
      statusUntracked: "Untracked",
      statusConflicted: "Conflicted",
      loadingStatus: "Loading Git status…",
      statusErrorTitle: "Unable to load Git status",
      notRepositoryTitle: "Not a Git repository",
      notRepositoryDescription:
        '"{{name}}" is a plain local folder. Switch to the Files tab to browse its contents.',
      gitUnavailableTitle: "Local git CLI unavailable",
      gitUnavailableDescription:
        "Could not find an executable local git CLI. Install Git and ensure it is available on PATH.",
      workspaceUnavailableTitle: "Workspace folder unavailable",
      workspaceUnavailableDescription:
        "This workspace directory may have been moved or removed. Relocate it to inspect changes.",
      cleanTreeTitle: "Working tree is clean",
      cleanTreeDescription: "There are no unstaged or staged local changes.",
      cleanTreeDescriptionBranch:
        "Branch {{branch}} has no unstaged or staged local changes.",
      noUnstagedTitle: "No unstaged changes",
      noUnstagedDescription: "{{count}} change(s) are currently staged.",
      noStagedTitle: "No staged changes",
      noStagedDescription: "{{count}} unstaged change(s) are ready to stage.",
      switchToUnstaged: "View unstaged",
      switchToStaged: "View staged",
      writeLeaseBusyTitle: "Agent is writing to this workspace",
      writeLeaseBlockedDescription:
        "An active Agent turn holds this workspace's write lease. Staging is paused while status and diffs stay read-only.",
      writeLeaseBlockedTooltip:
        "Paused while an active Agent turn writes to this workspace",
      diffSelectFileTitle: "Select a changed file to inspect diff",
      diffSelectFileDescription:
        "Choose any file from the change list to review its diff and stage or unstage it.",
      diffViewerAriaLabel: "Git diff for {{path}}",
      diffStyleUnified: "Unified",
      diffStyleSplit: "Split",
      closeDiff: "Close diff viewer",
      loadingDiff: "Loading diff…",
      diffErrorTitle: "Unable to load diff",
      binaryDiffDescription:
        "Binary file change detected. Built-in text diff is unavailable; open it externally or in your file manager.",
      truncatedDiffTitle: "Diff exceeds 8 MiB limit; showing safe prefix",
      truncatedDiffDescription:
        "Total diff size is {{size}} (limit {{limit}}). Showing the first 256 KiB as plain text.",
      emptyDiffTitle: "No textual diff",
      emptyDiffDescription:
        "This entry has no displayable text diff (for example, an empty file or mode-only change).",
      branchSwitcherHeading: "Switch local branch",
      branchSwitcherBack: "Back to changes summary",
      branchSwitcherAria:
        "Current Git branch: {{branch}}. Click to switch or create branch.",
      branchSearchPlaceholder: "Search local branches…",
      branchClearSearch: "Clear branch filter",
      detachedHeadLabel: "Detached · {{shortOid}}",
      detachedHeadHint:
        "Detached HEAD at {{shortOid}}. Switch to or create a branch to reattach.",
      branchFallbackLabel: "Git branch",
      loadingBranches: "Loading local branches…",
      branchSearchEmpty: 'No local branches matching "{{query}}"',
      branchListEmpty: "No local branches found",
      branchDirtyCount: "{{count}} uncommitted change(s)",
      createBranchAction: "New branch…",
      createBranchDialogTitle: "Create local branch",
      createBranchDialogDescription:
        "Create a new local branch from the current HEAD and switch to it.",
      createBranchNameLabel: "Branch name",
      createBranchNamePlaceholder: "e.g. feat/workspace-git",
      createBranchNameHelper:
        "Must be a valid Git branch name without spaces or '..'.",
      createBranchConfirm: "Create & switch",
      createBranchSuccess: "Created and switched to branch {{branch}}",
      switchBranchSuccess: "Switched to branch {{branch}}",
      switchAssistBlockedTitle: "Branch switch blocked by local changes",
      switchAssistBlockedTrackedDescription:
        "Switching to {{branch}} would overwrite local edits in these tracked files.",
      switchAssistBlockedUntrackedDescription:
        "Switching to {{branch}} would overwrite these untracked local files.",
      switchAssistBlockedHelper:
        "You can commit your current local changes to this branch and automatically retry switching.",
      switchAssistAffectedFilesLabel: "Affected local files",
      switchAssistProceedCommit: "Commit changes & switch",
      switchAssistCommitTitle: "Commit current changes & switch branch",
      switchAssistCommitDescription:
        "All current local changes will be committed before retrying the switch to {{branch}}.",
      switchAssistRouteLabel: "Target switch",
      switchAssistCommitHelper:
        "Enter a commit message ({{shortcut}} to commit and switch). Your draft is kept if an error occurs.",
      switchAssistBack: "Back to files",
      switchAssistCommitAndSwitch: "Commit & switch",
      switchAssistRetryTitle: "Commit succeeded — retry branch switch",
      switchAssistCommitSucceededNotice:
        "Your local changes have been committed. Resolve the issue below and retry switching to {{branch}}.",
      switchAssistRetryAction: "Retry branch switch",
      commitDialogTitle: "Local commit",
      commitDialogDescription:
        "Write a commit message for your local changes. This creates a local commit without pushing.",
      commitScopeSummaryLabel: "Commit scope",
      commitScopeAllLabel: "Staged + unstaged changes",
      commitScopeStagedOnlyLabel: "Staged changes only",
      commitScopeCountsBreakdown: "{{staged}} staged · {{unstaged}} unstaged",
      commitMessageLabel: "Commit message",
      commitMessagePlaceholder: "Write a commit message (multiline supported)…",
      commitIncludeUnstaged: "Include unstaged changes",
      commitUnstagedBadge: "{{count}} unstaged",
      commitNoChangesInScope:
        "No files are selected in the current commit scope. Stage files first or enable 'Include unstaged changes'.",
      commitShortcutHint: "{{shortcut}} to commit",
      commitConfirmAction: "Commit",
      commitActionShort: "Commit",
      commitSuccess: "Created local commit {{shortOid}}",
      commitIdentityMissing:
        "Git user.name or user.email is not configured. Configure git config in your terminal before committing.",
      commitMessageRequired: "Enter a commit message before committing.",
      fileCountLabel: "{{count}} file(s)",
      composerPillChangedFiles: "{{count}} file(s) changed",
      composerPillDirtyAria:
        "{{count}} file(s) changed, +{{additions}} additions, -{{deletions}} deletions",
      composerPillCleanAria: "Branch {{branch}}, working tree clean",
      composerPillCommitCleanTooltip: "No local changes to commit",
      viewAllChanges: "View all changes",
      commitChangesAction: "Commit changes",
      errorInvalidBranchName:
        "Branch name is invalid. Check the name format and try again.",
      errorBranchAlreadyExists:
        'Branch "{{branch}}" already exists. Choose a different name.',
      errorTargetBranchNotFound:
        'Target local branch "{{branch}}" was not found.',
      errorTrackedOverwrite:
        'Switching to "{{branch}}" would overwrite local tracked changes.',
      errorUntrackedOverwrite:
        'Switching to "{{branch}}" would overwrite local untracked files.',
      errorConflictsPresent:
        "Unresolved merge conflicts exist. Resolve conflicts before running this Git action.",
      errorOperationInProgress:
        "A Git merge, rebase, or cherry-pick is in progress. Complete or abort it first.",
      errorBranchInOtherWorktree:
        'Branch "{{branch}}" is already checked out in another Git worktree.',
      errorWriteLeaseBusy:
        "An active Agent turn holds this workspace's write lease. Wait for it to finish or stop it before running Git write operations.",
      errorBranchMutationGeneric:
        "Git branch action failed. Check repository status and try again.",
    },
  },
});
