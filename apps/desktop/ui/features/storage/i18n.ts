/**
 * Bilingual copy for local history storage quota banners, cards, and thread export actions.
 * Owned alongside `features/storage` and assembled by `lib/i18n.ts`.
 */
import { defineLocaleBundle } from "@/lib/i18nBundle";

export const storageLocale = defineLocaleBundle({
  "zh-CN": {
    storage: {
      cardTitle: "本地历史存储",
      statusNormal: "正常",
      statusWarning: "接近上限",
      statusExceeded: "已达上限 · 只读",
      cardNormalHint:
        "本地会话历史受 1 GiB 容量预算约束，删除旧会话后会自动回收空闲空间。",
      cardWarningHint:
        "本地历史存储已超过 85% 预警阈值，建议导出重要会话并清理不需要的归档或旧会话。",
      cardExceededHint:
        "本地历史存储已达到 1 GiB 上限，当前仅允许只读浏览、搜索、导出与删除；清理至上限以下后将自动恢复写入，无需重启。",
      usageSummary: "已用 {{used}} / {{limit}}",
      warningThresholdMeta: "85% 预警线：{{threshold}}",
      reclaimableMeta: "可回收空闲页：{{amount}}",
      refreshAction: "刷新存储占用",
      loading: "正在读取存储占用…",
      loadFailed: "无法读取本地历史存储状态。",
      bannerWarningTitle: "本地历史存储已用 {{percent}}%",
      bannerWarningDescription:
        "当前已占用 {{used}} / {{limit}}，建议提前导出备份或清理不再需要的会话。",
      bannerExceededTitle: "本地历史存储已达上限 · 当前处于只读模式",
      bannerExceededDescription:
        "当前已占用 {{used}} / {{limit}}，暂不可新建会话或发送新消息；仍可浏览历史、搜索、导出与删除清理。",
      composerReadOnlyTitle: "历史存储已达 1 GiB 上限（只读）",
      composerReadOnlyDescription:
        "暂不可发送新消息。可先导出当前会话留存备份，或前往归档管理删除旧会话释放空间，清理后自动恢复。",
      homeReadOnlyNotice:
        "本地历史存储已达 1 GiB 上限，暂不可新建会话。请先清理旧会话或归档释放空间，释放后无需重启即可恢复。",
      goToCleanupAction: "前往清理",
    },
    export: {
      action: "导出会话",
      exportCurrentSession: "导出当前会话",
      exporting: "导出中…",
      markdownOption: "导出为 Markdown (.md)",
      jsonOption: "导出为 JSON (.json)",
      savedSuccess: "已导出为 {{format}}（共 {{turns}} 轮）。",
    },
  },
  "en-US": {
    storage: {
      cardTitle: "Local history storage",
      statusNormal: "Healthy",
      statusWarning: "Near limit",
      statusExceeded: "Limit reached · Read-only",
      cardNormalHint:
        "Local session history is budgeted at 1 GiB. Deleting sessions automatically reclaims freed SQLite pages.",
      cardWarningHint:
        "Local history storage passed the 85% warning threshold. Export important sessions or delete older ones to stay below the limit.",
      cardExceededHint:
        "Local history storage reached the 1 GiB limit. Browsing, search, export, and deletion stay available; writing resumes automatically once usage drops below the cap.",
      usageSummary: "{{used}} / {{limit}} used",
      warningThresholdMeta: "85% warning: {{threshold}}",
      reclaimableMeta: "Reclaimable free pages: {{amount}}",
      refreshAction: "Refresh storage usage",
      loading: "Checking storage usage…",
      loadFailed: "Could not read local history storage status.",
      bannerWarningTitle: "Local history storage at {{percent}}%",
      bannerWarningDescription:
        "Currently using {{used}} of {{limit}}. Export backups or remove unneeded sessions ahead of the 1 GiB cap.",
      bannerExceededTitle: "Local history storage full · Read-only mode",
      bannerExceededDescription:
        "Using {{used}} of {{limit}}. Creating sessions and sending turns are paused while browsing, search, export, and cleanup remain available.",
      composerReadOnlyTitle: "History storage reached 1 GiB limit (read-only)",
      composerReadOnlyDescription:
        "Sending new messages is paused. Export this session or delete older sessions to reclaim space; sending resumes automatically.",
      homeReadOnlyNotice:
        "Local history storage reached the 1 GiB limit. Delete older or archived sessions to reclaim space and resume creating sessions.",
      goToCleanupAction: "Clean up storage",
    },
    export: {
      action: "Export",
      exportCurrentSession: "Export current session",
      exporting: "Exporting…",
      markdownOption: "Export as Markdown (.md)",
      jsonOption: "Export as JSON (.json)",
      savedSuccess: "Exported as {{format}} ({{turns}} turn(s)).",
    },
  },
});
