/**
 * Initializes i18next for the desktop renderer with bundled Chinese and English resources.
 * Resolves the "system" preference against navigator languages, falling back to Simplified Chinese.
 */
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import type { LanguagePreference } from "@/agent/shell";

const resources = {
  "zh-CN": {
    translation: {
      app: {
        name: "Doot",
        tagline: "本地 Coding Agent 工作台",
      },
      titlebar: {
        toggleSidebar: "展开或收起侧栏",
        help: "帮助与关于",
        minimize: "最小化窗口",
        maximize: "最大化窗口",
        restore: "还原窗口",
        close: "关闭窗口",
      },
      sidebar: {
        newTask: "新建任务",
        threadListHeading: "任务列表",
        searchPlaceholder: "搜索任务或工作区…",
        searchLabel: "搜索任务或工作区",
        searchToggle: "搜索任务",
        clearSearch: "清除搜索",
        projectsGroup: "项目",
        emptyTitle: "暂无任务",
        emptyDescription: "选择本地目录后，工作区与对话会显示在这里。",
        noMatchesTitle: "没有匹配项",
        noMatchesDescription: "换个关键词试试，或清空搜索条件。",
        localLabel: "本地工作台",
        settings: "全局设置",
        quickTheme: "切换外观主题",
      },
      home: {
        greetingMorning: "早上好呀，今天准备推进什么",
        greetingAfternoon: "下午好呀，继续推进代码吧",
        greetingEvening: "晚上好呀，今天辛苦啦",
        workspacePlaceholder: "选择工作区",
        branchPlaceholder: "未绑定分支",
        providerPlaceholder: "Codex · 未连接",
        composerPlaceholder:
          "向 Doot 提问，使用 @ 添加上下文，或描述要修改的代码…",
        composerLabel: "对话输入框",
        permissionReadOnly: "只读模式",
        send: "发送",
        notReadyNotice: "请先完成首个 Provider 连接与工作区选择后再发起任务。",
        pillFixBug: "报错修复",
        pillFixBugPrompt:
          "帮我排查当前仓库里的报错，先定位根因再给出最小修复方案。",
        pillReview: "代码审查",
        pillReviewPrompt: "帮我审查最近的改动，指出潜在边界问题和可简化之处。",
        pillArch: "梳理结构",
        pillArchPrompt: "帮我梳理这个项目的目录结构、模块边界与核心数据流。",
        pillSettings: "外观与设置",
      },
      settings: {
        backToWorkspace: "返回工作区",
        searchPlaceholder: "搜索设置",
        searchLabel: "搜索设置",
        groupBasic: "基础设置",
        groupDiagnostics: "诊断与信息",
        navGeneral: "常规",
        navAppearance: "外观",
        navShortcuts: "键盘快捷键",
        navAbout: "关于与诊断",
        noSearchMatch: "没有匹配的设置项",
        generalTitle: "常规",
        generalDescription: "配置界面语言及基础使用习惯，修改后立即生效。",
        languageLabel: "界面语言",
        languageHint: "跟随系统或手动固定为简体中文 / English。",
        languageSystem: "跟随系统",
        languageZh: "简体中文",
        languageEn: "English",
        appearanceTitle: "外观",
        appearanceDescription:
          "切换浅色、深色或跟随系统，重启后在窗口首帧前恢复。",
        themeLabel: "主题模式",
        themeHint: "采用中性舒适灰黑与纯净浅色，适合长时间阅读与编码。",
        themeSystem: "跟随系统",
        themeLight: "浅色",
        themeDark: "深色",
        shortcutsTitle: "键盘快捷键",
        shortcutsDescription:
          "输入法组合态下自动让位给选词，避免误触应用快捷键。",
        shortcutToggleSidebar: "展开或收起侧栏",
        shortcutOpenSettings: "打开全局设置",
        shortcutCloseView: "返回工作区",
        aboutTitle: "关于与诊断",
        aboutDescription:
          "启动与运行故障统一带有错误编号，可通过本地日志目录定位。",
        versionLabel: "当前版本",
        logDirLabel: "本地日志目录",
        logDirUnavailable: "仅在桌面宿主内可用",
        openLogDir: "打开日志目录",
      },
      about: {
        title: "关于 Doot",
        description: "桌面端本地 Coding Agent 工作台。",
        close: "关闭",
        goToSettings: "前往设置",
      },
      errors: {
        title: "操作未能完成",
        dismiss: "关闭提示",
        loadSettingsFailed: "无法读取桌面设置，当前使用默认配置。",
        saveSettingsFailed: "无法保存设置更改，请检查用户数据目录权限后重试。",
        openLogDirFailed: "无法打开本地日志目录。",
      },
    },
  },
  "en-US": {
    translation: {
      app: {
        name: "Doot",
        tagline: "Local Coding Agent Workbench",
      },
      titlebar: {
        toggleSidebar: "Toggle sidebar",
        help: "Help & About",
        minimize: "Minimize window",
        maximize: "Maximize window",
        restore: "Restore window",
        close: "Close window",
      },
      sidebar: {
        newTask: "New task",
        threadListHeading: "Tasks",
        searchPlaceholder: "Search tasks or workspaces…",
        searchLabel: "Search tasks or workspaces",
        searchToggle: "Search tasks",
        clearSearch: "Clear search",
        projectsGroup: "Projects",
        emptyTitle: "No tasks yet",
        emptyDescription:
          "Choose a local folder to see workspaces and threads here.",
        noMatchesTitle: "No matches",
        noMatchesDescription: "Try another keyword or clear the filter.",
        localLabel: "Local workbench",
        settings: "Settings",
        quickTheme: "Cycle theme",
      },
      home: {
        greetingMorning: "Good morning — what shall we build?",
        greetingAfternoon: "Good afternoon — ready to ship?",
        greetingEvening: "Good evening — wrapping things up?",
        workspacePlaceholder: "Select workspace",
        branchPlaceholder: "No branch",
        providerPlaceholder: "Codex · Not connected",
        composerPlaceholder:
          "Ask Doot anything, use @ to add context, or describe a change…",
        composerLabel: "Message composer",
        permissionReadOnly: "Read-only",
        send: "Send",
        notReadyNotice:
          "Connect a Provider and pick a workspace before starting a task.",
        pillFixBug: "Fix an error",
        pillFixBugPrompt:
          "Inspect the failing error in this repo, trace the root cause, and propose the minimal fix.",
        pillReview: "Code review",
        pillReviewPrompt:
          "Review the latest changes for edge cases, bugs, and simplification opportunities.",
        pillArch: "Map codebase",
        pillArchPrompt:
          "Summarize this project's directory layout, module boundaries, and core data flow.",
        pillSettings: "Preferences",
      },
      settings: {
        backToWorkspace: "Back to workspace",
        searchPlaceholder: "Search settings",
        searchLabel: "Search settings",
        groupBasic: "General",
        groupDiagnostics: "Diagnostics",
        navGeneral: "General",
        navAppearance: "Appearance",
        navShortcuts: "Keyboard shortcuts",
        navAbout: "About & Diagnostics",
        noSearchMatch: "No matching settings",
        generalTitle: "General",
        generalDescription:
          "Configure language and core preferences; changes apply immediately.",
        languageLabel: "Interface language",
        languageHint: "Follow OS locale or pin Simplified Chinese / English.",
        languageSystem: "System",
        languageZh: "简体中文",
        languageEn: "English",
        appearanceTitle: "Appearance",
        appearanceDescription:
          "Switch light, dark, or system mode; restored before first paint on launch.",
        themeLabel: "Theme mode",
        themeHint:
          "Comfortable matte neutral charcoal and crisp light surfaces for long sessions.",
        themeSystem: "System",
        themeLight: "Light",
        themeDark: "Dark",
        shortcutsTitle: "Keyboard shortcuts",
        shortcutsDescription:
          "Yields to active IME composition so CJK input is never interrupted.",
        shortcutToggleSidebar: "Toggle sidebar",
        shortcutOpenSettings: "Open settings",
        shortcutCloseView: "Return to workspace",
        aboutTitle: "About & Diagnostics",
        aboutDescription:
          "Startup and runtime failures share one incident number in the local log folder.",
        versionLabel: "Version",
        logDirLabel: "Local log directory",
        logDirUnavailable: "Available inside the desktop host",
        openLogDir: "Open log folder",
      },
      about: {
        title: "About Doot",
        description: "Local desktop workbench for coding agents.",
        close: "Close",
        goToSettings: "Open settings",
      },
      errors: {
        title: "Action could not be completed",
        dismiss: "Dismiss",
        loadSettingsFailed:
          "Could not read desktop settings; using defaults for now.",
        saveSettingsFailed:
          "Could not save settings; check permissions on your data directory.",
        openLogDirFailed: "Could not open the local log directory.",
      },
    },
  },
} as const;

export type ResolvedLocale = keyof typeof resources;

// Maps the persisted language preference to a bundled i18next locale code.
export function resolveLocale(preference: LanguagePreference): ResolvedLocale {
  if (preference === "zh-cn") return "zh-CN";
  if (preference === "en-us") return "en-US";
  const candidate = (
    navigator.languages?.[0] ??
    navigator.language ??
    ""
  ).toLowerCase();
  if (candidate.startsWith("en")) return "en-US";
  return "zh-CN";
}

// Applies the resolved locale to i18next and syncs the document lang attribute.
export function applyLanguagePreference(preference: LanguagePreference): void {
  const locale = resolveLocale(preference);
  document.documentElement.lang = locale;
  if (i18n.language !== locale) {
    void i18n.changeLanguage(locale);
  }
}

if (!i18n.isInitialized) {
  const initialLocale = resolveLocale("system");
  document.documentElement.lang = initialLocale;
  void i18n.use(initReactI18next).init({
    resources,
    lng: initialLocale,
    fallbackLng: "zh-CN",
    interpolation: { escapeValue: false },
  });
}

export default i18n;
