/**
 * Bilingual copy for workspace checkpoint turn cards, status badges, restore availability tooltips,
 * and unified `<CodeView>` turn diff inspection. Owned by `features/checkpoints` and assembled by
 * `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const checkpointsLocale = defineLocaleBundle({
  "zh-CN": {
    checkpoints: {
      filesChanged: "{{count}} 个文件已更改",
      filesChangedOne: "1 个文件已更改",
      notCapturedLabel: "本轮未捕获工作区检查点",
      expandCard: "展开本轮更改文件列表",
      collapseCard: "收起本轮更改文件列表",
      restoreAction: "恢复",
      reviewAction: "审查",
      binaryShort: "二进制",
      statusRestored: "已恢复",
      statusPartiallyRestored: "部分恢复",
      statusPruned: "已清理",
      statusSkippedTimeout: "捕获超时",
      statusError: "捕获失败",
      fileKindAdded: "新增",
      fileKindModified: "已修改",
      fileKindDeleted: "已删除",
      fileKindRenamed: "重命名",
      renamedFrom: "原路径 {{oldPath}}",
      filesTruncatedNotice:
        "仅展示前 {{shown}} 个文件（本轮共更改 {{total}} 个文件）；恢复操作仍覆盖完整检查点。",
      skippedTimeoutDetail:
        "本轮执行前基线捕获超过 5 秒上限，已自动跳过检查点以保持启动流畅。",
      captureErrorDetail: "捕获本轮工作区检查点时发生错误，无法执行文件恢复。",
      noFilesDetail: "该检查点没有可展示的文件明细。",
      reviewPrunedTooltip: "该检查点已超过保留上限并被清理，无法查看差异。",
      disabledAlreadyRestored: "该轮检查点的更改已全部恢复。",
      disabledPruned: "该检查点已超过单会话 64 个上限并被清理，无法恢复。",
      disabledSkippedTimeout: "该轮基线捕获超时未生成检查点，无法恢复。",
      disabledCaptureError: "该轮检查点捕获失败，无法恢复。",
      disabledCheckpointUnavailable: "该检查点当前不可恢复。",
      disabledThreadArchived: "已归档会话为只读状态，请先恢复会话后再操作。",
      disabledWorkspaceMissing: "工作区目录不可访问，请先重新定位目录。",
      disabledWorktreeUnavailable:
        "该会话关联的受管 Worktree 缺失，请先重建或定位后再恢复。",
      disabledRestoreInProgress: "正在执行检查点恢复，请等待当前恢复完成。",
      disabledInterruptedRestorePending:
        "检测到未收口的中断恢复事务，请先处理顶部中断恢复横幅。",
      disabledPendingInteraction: "当前会话有待审批或待回复的交互，请先处理。",
      disabledTurnQueued: "当前会话有排队等待执行的轮次，暂不可恢复。",
      disabledTurnActive:
        "当前会话有正在执行的轮次，请等待完成或停止后再恢复。",
      disabledWriteLeaseBusy:
        "当前执行根目录正被其他写入轮次占用，请等待完成后再恢复。",
      diffDialogTitle: "本轮变更审查",
      diffDialogDescription:
        "对比本轮执行前（before）与执行后（after）的快照差异。",
      diffDialogAriaLabel: "文件 {{path}} 的本轮检查点差异",
      diffStyleUnified: "统一",
      diffStyleSplit: "分栏",
      diffWrapLines: "自动换行",
      diffHighLineBadge: "纯文本模式",
      diffLoading: "正在加载本轮文件差异…",
      diffErrorTitle: "无法加载检查点差异",
      diffRetry: "重试",
      diffClose: "关闭",
      diffBinaryTitle: "二进制文件变更",
      diffBinaryDescription:
        "检测到二进制文件「{{name}}」变更，不支持文本差异对比。",
      diffTruncatedTitle: "差异内容超出 8 MiB 预览上限，已截断显示",
      diffTruncatedDescription:
        "完整差异大小 {{size}}（上限 {{limit}}），以下展示安全截断后的纯文本内容。",
      diffEmptyTitle: "无文本差异内容",
      diffEmptyDescription:
        "该文件在本轮检查点中未产生可展示的文本差异（可能为空文件或仅模式变更）。",
    },
  },
  "en-US": {
    checkpoints: {
      filesChanged: "{{count}} files changed",
      filesChangedOne: "1 file changed",
      notCapturedLabel: "Workspace checkpoint not captured",
      expandCard: "Expand changed files for this turn",
      collapseCard: "Collapse changed files for this turn",
      restoreAction: "Restore",
      reviewAction: "Review",
      binaryShort: "BIN",
      statusRestored: "Restored",
      statusPartiallyRestored: "Partially restored",
      statusPruned: "Pruned",
      statusSkippedTimeout: "Timed out",
      statusError: "Capture failed",
      fileKindAdded: "Added",
      fileKindModified: "Modified",
      fileKindDeleted: "Deleted",
      fileKindRenamed: "Renamed",
      renamedFrom: "from {{oldPath}}",
      filesTruncatedNotice:
        "Showing the first {{shown}} of {{total}} changed files; restore still covers the full checkpoint.",
      skippedTimeoutDetail:
        "Baseline capture exceeded the 5-second budget before this turn started, so checkpoint capture was skipped to avoid blocking execution.",
      captureErrorDetail:
        "An error occurred while capturing this turn's workspace checkpoint, so file restore is unavailable.",
      noFilesDetail:
        "No changed file entries are available for this checkpoint.",
      reviewPrunedTooltip:
        "This checkpoint exceeded the retention limit and was pruned, so its diff is no longer available.",
      disabledAlreadyRestored:
        "All changes in this turn checkpoint have already been restored.",
      disabledPruned:
        "This checkpoint exceeded the 64-checkpoint per-thread retention limit and was pruned.",
      disabledSkippedTimeout:
        "Baseline capture timed out for this turn, so no restorable checkpoint was recorded.",
      disabledCaptureError:
        "Checkpoint capture failed for this turn and cannot be restored.",
      disabledCheckpointUnavailable:
        "This checkpoint is not available for restore.",
      disabledThreadArchived:
        "Archived threads are read-only. Restore the thread first.",
      disabledWorkspaceMissing:
        "The workspace folder is unavailable. Relocate it before restoring.",
      disabledWorktreeUnavailable:
        "The managed worktree for this thread is missing. Rebuild it before restoring.",
      disabledRestoreInProgress:
        "A checkpoint restore is already in progress. Wait for it to finish.",
      disabledInterruptedRestorePending:
        "Resolve the interrupted restore banner at the top of this thread before starting another restore.",
      disabledPendingInteraction:
        "Resolve the pending approval or question in this thread before restoring.",
      disabledTurnQueued:
        "A turn is queued in this thread. Wait for it to finish or cancel it before restoring.",
      disabledTurnActive:
        "A turn is currently running in this thread. Wait for it to finish or stop it before restoring.",
      disabledWriteLeaseBusy:
        "Another active write turn holds the write lease for this execution root.",
      diffDialogTitle: "Turn checkpoint diff",
      diffDialogDescription:
        "Comparing this turn's before and after workspace checkpoint snapshots.",
      diffDialogAriaLabel: "Turn checkpoint diff for {{path}}",
      diffStyleUnified: "Unified",
      diffStyleSplit: "Split",
      diffWrapLines: "Wrap lines",
      diffHighLineBadge: "Plain text",
      diffLoading: "Loading turn checkpoint diff…",
      diffErrorTitle: "Unable to load checkpoint diff",
      diffRetry: "Retry",
      diffClose: "Close",
      diffBinaryTitle: "Binary file change",
      diffBinaryDescription:
        '"{{name}}" is a binary file; textual diff review is unavailable.',
      diffTruncatedTitle:
        "Diff exceeds the 8 MiB preview limit and was truncated",
      diffTruncatedDescription:
        "Full diff size is {{size}} (limit {{limit}}). Showing the truncated plain-text output below.",
      diffEmptyTitle: "No textual diff",
      diffEmptyDescription:
        "No displayable text diff was produced for this file in this turn checkpoint.",
    },
  },
});
