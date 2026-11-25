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
        openWorkspace: "打开本地目录",
        newThreadInWorkspace: "在 {{name}} 中新建线程",
        relocateWorkspace: "重新定位目录",
        removeWorkspace: "移除空工作区",
        workspaceMissing: "目录已移走",
        emptyTitle: "暂无工作区",
        emptyDescription:
          "打开本地 Git 仓库或普通目录后，工作区与线程会显示在这里。",
        noThreadsInWorkspace: "暂无线程",
        noMatchesTitle: "没有匹配项",
        noMatchesDescription: "换个关键词试试，或清空搜索条件。",
        newThreadFallbackTitle: "新线程 · {{provider}}",
        localLabel: "本地工作台",
        settings: "全局设置",
        quickTheme: "切换外观主题",
      },
      home: {
        greetingMorning: "早上好呀，今天准备推进什么",
        greetingAfternoon: "下午好呀，继续推进代码吧",
        greetingEvening: "晚上好呀，今天辛苦啦",
        workspacePlaceholder: "选择工作区",
        openWorkspaceMenuAction: "打开本地目录…",
        recentWorkspacesLabel: "最近工作区",
        plainFolderLabel: "普通目录",
        workspaceMissingChip: "目录已移走 · 重新定位",
        branchPlaceholder: "未绑定分支",
        switchProviderLabel: "切换当前 Provider",
        manageProviders: "管理 Provider 与路径…",
        configureProviderCta: "配置 {{name}} CLI",
        configureLoginCta: "登录 {{name}} 账户",
        composerPlaceholder:
          "向 Doot 提问，使用 @ 添加上下文，或描述要修改的代码…",
        composerLabel: "对话输入框",
        permissionReadOnly: "只读模式",
        send: "发送消息",
        createEmptyThread: "创建空白线程",
        providerSetupRequiredNotice:
          "{{name}} 尚未就绪，请先在设置中完成 CLI 配置或账户登录。",
        workspaceNotSelectedNotice:
          "{{name}} 已就绪，请先打开或选择一个本地工作区。",
        workspaceMissingNotice:
          "当前工作区目录已移走，请先重新定位目录后再创建线程。",
        providerAuthUnknownNotice:
          "{{name}} CLI 可启动（登录状态待会话时校验），选择本地工作区即可创建线程。",
        providerCheckingNotice: "正在检测 {{name}}，请稍候…",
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
        navProviders: "模型与 Provider",
        navShortcuts: "键盘快捷键",
        navAbout: "关于与诊断",
        providersTitle: "模型与 Provider",
        providersDescription:
          "Doot 直接调用你本机安装的 Agent CLI 并沿用其账户凭据，不接管或保存你的密钥。",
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
        shortcutNewTask: "新建任务",
        shortcutToggleSidebar: "展开或收起侧栏",
        shortcutFindInThread: "在当前线程内搜索",
        shortcutOpenSettings: "打开全局设置",
        shortcutQuitApp: "退出 Doot",
        shortcutCloseView: "返回工作区",
        aboutTitle: "关于与诊断",
        aboutDescription:
          "启动与运行故障统一带有错误编号，可通过本地日志目录定位。",
        versionLabel: "当前版本",
        logDirLabel: "本地日志目录",
        logDirUnavailable: "仅在桌面宿主内可用",
        openLogDir: "打开日志目录",
      },
      onboarding: {
        title: "连接本地 Coding Agent",
        description:
          "首批支持 Codex、Claude Code 与 Google Antigravity（反重力）。Doot 直接复用本机 CLI 登录态，任意一家就绪即可进入主工作台。",
        checking: "正在检测本机已安装的 Coding Agent…",
        skipForNow: "稍后配置，先进入工作台",
        enterWorkbench: "进入主工作台",
      },
      provider: {
        tagNative: "原生",
        tagAcp: "ACP",
        codexName: "Codex",
        codexShortName: "Codex",
        codexSubtitle: "OpenAI 官方本地 Coding Agent CLI（codex app-server）",
        codexPathWindows:
          "留空以自动探测，例如 C:\\...\\codex.exe 或 codex.cmd",
        codexPathUnix: "留空以自动探测，例如 /usr/local/bin/codex",
        codexLoginHint:
          "按终端提示完成 ChatGPT 登录，或在本机环境中配置 OPENAI_API_KEY。",
        claudeName: "Claude Code",
        claudeShortName: "Claude Code",
        claudeSubtitle:
          "Anthropic 官方本地 Coding Agent CLI（需本机 Node.js 24+）",
        claudePathWindows:
          "留空以自动探测，例如 C:\\...\\claude.exe 或 claude.cmd",
        claudePathUnix: "留空以自动探测，例如 ~/.local/bin/claude",
        claudeLoginHint:
          "运行后按终端提示登录 Anthropic 账户，或配置 ANTHROPIC_API_KEY。",
        antigravityName: "Google Antigravity",
        antigravityShortName: "Antigravity",
        antigravitySubtitle: "Google Antigravity 本地 CLI（agy acp）",
        antigravityPathWindows:
          "留空以自动探测，例如 %LOCALAPPDATA%\\agy\\bin\\agy.exe",
        antigravityPathUnix: "留空以自动探测，例如 ~/.local/bin/agy",
        antigravityLoginHint:
          "在终端完成 Google 账号登录；首次启动或开启会话时会校验本机登录态。",
        statusReady: "已就绪",
        statusUnauthenticated: "未登录",
        statusAuthUnknown: "登录状态未知",
        statusPathInvalid: "路径失效",
        statusCliMissing: "未检测到 CLI",
        statusUnavailable: "环境未就绪",
        statusChecking: "检测中",
        previewUnavailable: "本地 CLI 探测仅在桌面端运行时可用。",
        recheck: "重新检测",
        recheckAll: "全部重新检测",
        probing: "检测中…",
        cliCardTitle: "CLI 可执行文件",
        cliLaunchable: "可启动",
        cliUnavailable: "不可用",
        cliMissingHint:
          "未在系统 PATH 或默认安装目录检测到该 CLI，可按下方指引安装或手动指定路径。",
        cliPathInvalidHint:
          "当前手动指定的路径无效或不可执行，请检查路径或恢复自动检测。",
        cliUnavailableHint:
          "CLI 环境未满足启动条件，请查看下方诊断信息并修复后重新检测。",
        copyPath: "复制可执行文件路径",
        authCardTitle: "账户登录状态",
        authWaitingCli: "待检测",
        authWaitingCliHint: "待 CLI 可启动后自动检查账户登录状态。",
        authAuthenticated: "已登录",
        authAuthenticatedFallback: "已通过本机 CLI 完成认证",
        authUnauthenticated: "未登录",
        authUnauthenticatedHint:
          "CLI 已可启动，但尚未登录账户。请在终端完成登录后点击「重新检测」。",
        authUnknown: "未知",
        authUnknownHint:
          "CLI 已可启动，但未能提前确认账户登录状态；可先进入工作台并在开启会话时校验。",
        antigravityAuthUnknownHint:
          "Antigravity CLI 已可启动；本机 Google 登录态将在开启对话时自动校验。",
        pathLabel: "自定义可执行文件路径",
        pathHint:
          "留空将自动从系统 PATH 与默认安装目录探测；也可直接粘贴或浏览选择文件。",
        browse: "浏览…",
        saveAndProbe: "保存并检测",
        resetAutoDetect: "恢复自动检测",
        guideTitle: "安装与登录指引",
        guideSubtitle:
          "在系统终端完成安装或登录后，回到此处点击「重新检测」即可。",
        openDocs: "查看官方文档",
        stepInstallTitle: "安装本地 CLI",
        stepLoginTitle: "登录本地账户",
        copyInstallCommand: "复制安装命令",
        copyNpmInstallCommand: "复制 npm 安装命令",
        copyBrewCommand: "复制 Homebrew 安装命令",
        copyLoginCommand: "复制登录命令",
        copied: "已复制",
      },
      about: {
        title: "关于 Doot",
        description: "桌面端本地 Coding Agent 工作台。",
        close: "关闭",
        goToSettings: "前往设置",
      },
      exit: {
        confirmTitle: "仍有任务未结束，确认退出？",
        confirmDescription:
          "确认退出后将停止接收新任务，尝试在限时内结算在途轮次，旧审批请求将失效，并回收 Doot 启动的子进程。",
        settlingTitle: "正在安全退出…",
        settlingDescription:
          "正在结算活跃会话并回收 Doot 启动的子进程，最长等待 15 秒。",
        activeTurnsHeading: "在途轮次（{{count}}）",
        pendingInteractionsHeading: "待处理审批与问答（{{count}}）",
        pendingInteractionFallback: "等待用户确认",
        kindApproval: "待审批",
        kindQuestion: "待问答",
        stayAction: "继续停留",
        confirmAction: "确认退出",
        settlingButton: "正在退出…",
      },
      recovery: {
        bannerTitle: "上次会话已中断",
        nativeSessionReady: "已保留原生会话",
        nativeSessionPending: "尚未绑定原生会话",
        interruptedDescription:
          "上一轮因 Doot 退出或重启中断，之前的审批与问答请求均已失效。Doot 不会自动续跑，请确认后再继续执行。",
        neverStartedDescription:
          "上次提交的消息在 Provider 确认接收前中断，旧请求已失效。可确认重新发送，或在下方直接输入新消息。",
        continueAction: "确认继续执行",
        resendAction: "确认重发上次消息",
        confirmingAction: "正在发送…",
        laterAction: "稍后再说",
        dismissAction: "关闭恢复提示",
        interruptedByRestartNotice: "Doot 重启前的轮次未结束。",
        interruptedUnstartedByRestartNotice:
          "Doot 重启前该消息尚未送达 Provider。",
        interruptedByExitNotice: "Doot 退出时已停止本轮。",
        interruptedUnstartedByExitNotice:
          "Doot 退出时该消息尚未送达 Provider。",
      },
      thread: {
        untitled: "新线程",
        backToHome: "新建任务",
        workspaceMissingTitle: "工作区目录已移走或不可访问",
        workspaceMissingDescription:
          "原路径 {{path}} 当前不存在。重新定位到新目录后，该工作区下的所有线程与原生会话绑定会自动保留。",
        relocateAction: "重新定位目录",
        bindingHeading: "线程绑定概览",
        bindingSubtitle:
          "工作区目录、Provider 连接配置与原生会话绑定已落盘至本地数据库。",
        workspaceLabel: "工作区路径",
        repoTypeGit: "Git 仓库",
        repoTypePlain: "普通目录",
        providerLabel: "绑定 Provider",
        executableLabel: "CLI 连接路径",
        executableAuto: "系统 PATH 自动探测",
        nativeSessionLabel: "原生会话",
        nativeSessionPending: "待首条消息建立原生会话",
        composerPlaceholder: "输入要发送给 {{provider}} 的消息…",
        sendLabel: "发送消息",
        stopLabel: "停止生成",
        stoppingLabel: "正在停止…",
        sendingTurnNotice: "当前轮次正在执行中，按 Esc 或点击停止可中断…",
        stoppingTurnNotice: "正在停止当前轮次，等待 Provider 结算…",
        searchToggle: "在线程内搜索",
        searchLabel: "在当前线程内搜索消息",
        searchPlaceholder: "搜索当前线程…",
        searchNoMatches: "0 / 0",
        searchPrev: "上一个匹配项",
        searchNext: "下一个匹配项",
        searchClose: "关闭搜索",
        scrollToBottom: "回到底部",
        scrollToBottomStreaming: "有新输出 · 回到底部",
        connectingStream: "正在连接会话流…",
        recoveringStream: "正在同步最新快照…",
        streamErrorTitle: "会话订阅已中断",
        streamErrorFallback: "无法连接到线程流，请点击重新连接。",
        streamRetryAction: "重新连接",
        statusStarting: "启动中",
        statusRunning: "输出中",
        statusStopping: "停止中",
        statusInterrupted: "已中断",
        statusFailed: "执行失败",
        statusStartingHint: "正在启动会话并等待响应…",
        statusRunningHint: "正在接收响应…",
        emptyResponse: "本轮未返回文本内容。",
        turnFailedTitle: "轮次执行失败",
        turnFailedFallback: "Provider 未能完成本轮，请查看本地诊断日志。",
        turnInterruptedNotice: "本轮已中断。",
        interactionQueueBadge: "待处理 {{current}} / {{total}}",
        approvalCardTitle: "需要工具审批",
        approvalImpactCommand: "执行命令",
        approvalImpactWrite: "修改文件",
        approvalImpactRead: "读取检查",
        approvalImpactNetwork: "网络请求",
        approvalImpactTool: "工具调用",
        approvalTargetLabel: "操作目标",
        approvalReasonLabel: "说明",
        approvalDetailsShow: "查看原始参数",
        approvalDetailsHide: "收起原始参数",
        approvalDismissAction: "取消请求",
        approvalKeyboardHint: "支持方向键与 Enter 选择，Esc 关闭",
        questionCardTitle: "需要补充信息",
        questionStepProgress: "第 {{current}} / {{total}} 题",
        questionAnsweredProgress: "已回答 {{answered}} / {{total}}",
        questionSingleHint: "单选",
        questionMultiHint: "多选",
        questionTextHint: "文本输入",
        questionSensitiveHint: "敏感信息",
        questionCustomInputLabel: "其他自定义回答",
        questionCustomInputPlaceholder: "输入你的回答…",
        questionSensitivePlaceholder: "输入敏感内容（将自动掩码显示）…",
        questionShowSecret: "显示内容",
        questionHideSecret: "隐藏内容",
        questionPrevAction: "上一题",
        questionNextAction: "下一题",
        questionSubmitAction: "提交回答",
        questionDismissAction: "取消",
        interactionSubmitting: "正在提交响应…",
        interactionExpiredNotice:
          "该交互请求已过期或已关闭，已自动同步最新状态。",
      },
      markdown: {
        copied: "已复制",
        copyCode: "复制代码",
        codeEnableWrap: "开启自动换行",
        codeDisableWrap: "关闭自动换行",
        copyTableMarkdown: "复制 Markdown 表格",
        copyLink: "复制链接",
        externalImageFallbackTitle: "外部图片",
        externalImageHint: "来自 {{host}} · 为保护隐私未自动加载",
        openExternalImage: "打开链接",
        blockedImageLabel: "已拦截不安全的图片地址",
      },
      errors: {
        title: "操作未能完成",
        dismiss: "关闭提示",
        sendTurnFailed: "发送消息失败，草稿已保留，请重试。",
        respondInteractionFailed: "提交交互响应失败，请重试。",
        interruptTurnFailed: "停止当前轮次失败，请重试。",
        loadSettingsFailed: "无法读取桌面设置，当前使用默认配置。",
        saveSettingsFailed: "无法保存设置更改，请检查用户数据目录权限后重试。",
        openLogDirFailed: "无法打开本地日志目录。",
        pickExecutableFailed: "无法打开系统文件选择对话框。",
        pickWorkspaceFailed: "无法打开系统目录选择对话框。",
        registerWorkspaceFailed: "无法登记所选工作区目录，请确认该目录可访问。",
        relocateWorkspaceFailed: "无法重新定位该工作区，请确认目标目录有效。",
        removeWorkspaceFailed: "无法移除工作区。",
        createThreadFailed: "无法创建线程，请检查工作区与 Provider 配置。",
        openDocsFailed: "无法在系统浏览器中打开官方文档。",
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
        openWorkspace: "Open local folder",
        newThreadInWorkspace: "New thread in {{name}}",
        relocateWorkspace: "Relocate folder",
        removeWorkspace: "Remove empty workspace",
        workspaceMissing: "Moved",
        emptyTitle: "No workspaces yet",
        emptyDescription:
          "Open a local Git repository or plain folder to see workspaces and threads here.",
        noThreadsInWorkspace: "No threads yet",
        noMatchesTitle: "No matches",
        noMatchesDescription: "Try another keyword or clear the filter.",
        newThreadFallbackTitle: "New thread · {{provider}}",
        localLabel: "Local workbench",
        settings: "Settings",
        quickTheme: "Cycle theme",
      },
      home: {
        greetingMorning: "Good morning — what shall we build?",
        greetingAfternoon: "Good afternoon — ready to ship?",
        greetingEvening: "Good evening — wrapping things up?",
        workspacePlaceholder: "Select workspace",
        openWorkspaceMenuAction: "Open local folder…",
        recentWorkspacesLabel: "Recent workspaces",
        plainFolderLabel: "Plain folder",
        workspaceMissingChip: "Folder moved · Relocate",
        branchPlaceholder: "No branch",
        switchProviderLabel: "Switch active Provider",
        manageProviders: "Manage Providers & paths…",
        configureProviderCta: "Configure {{name}} CLI",
        configureLoginCta: "Sign in to {{name}}",
        composerPlaceholder:
          "Ask Doot anything, use @ to add context, or describe a change…",
        composerLabel: "Message composer",
        permissionReadOnly: "Read-only",
        send: "Send message",
        createEmptyThread: "Create empty thread",
        providerSetupRequiredNotice:
          "{{name}} is not ready yet — configure its CLI or sign in from Settings first.",
        workspaceNotSelectedNotice:
          "{{name}} is ready — open or select a local workspace first.",
        workspaceMissingNotice:
          "This workspace folder was moved. Relocate it before creating a thread.",
        providerAuthUnknownNotice:
          "{{name}} CLI can launch (account login will be verified on session start) — select a workspace to create a thread.",
        providerCheckingNotice: "Checking {{name}} availability…",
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
        navProviders: "Models & Providers",
        navShortcuts: "Keyboard shortcuts",
        navAbout: "About & Diagnostics",
        providersTitle: "Models & Providers",
        providersDescription:
          "Doot connects directly to your locally installed Agent CLIs and reuses their credentials without storing keys.",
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
        shortcutNewTask: "New task",
        shortcutToggleSidebar: "Toggle sidebar",
        shortcutFindInThread: "Find in thread",
        shortcutOpenSettings: "Open settings",
        shortcutQuitApp: "Quit Doot",
        shortcutCloseView: "Return to workspace",
        aboutTitle: "About & Diagnostics",
        aboutDescription:
          "Startup and runtime failures share one incident number in the local log folder.",
        versionLabel: "Version",
        logDirLabel: "Local log directory",
        logDirUnavailable: "Available inside the desktop host",
        openLogDir: "Open log folder",
      },
      onboarding: {
        title: "Connect a local Coding Agent",
        description:
          "Supports Codex, Claude Code, and Google Antigravity out of the box. Doot reuses your local CLI sign-in; enter the workbench as soon as any provider is ready.",
        checking: "Checking locally installed Coding Agents…",
        skipForNow: "Skip for now",
        enterWorkbench: "Enter workbench",
      },
      provider: {
        tagNative: "Native",
        tagAcp: "ACP",
        codexName: "Codex",
        codexShortName: "Codex",
        codexSubtitle: "OpenAI local Coding Agent CLI (codex app-server)",
        codexPathWindows:
          "Leave blank for auto-detect, e.g. C:\\...\\codex.exe or codex.cmd",
        codexPathUnix: "Leave blank for auto-detect, e.g. /usr/local/bin/codex",
        codexLoginHint:
          "Complete ChatGPT sign-in in your terminal, or export OPENAI_API_KEY in your shell environment.",
        claudeName: "Claude Code",
        claudeShortName: "Claude Code",
        claudeSubtitle:
          "Anthropic local Coding Agent CLI (requires local Node.js 24+)",
        claudePathWindows:
          "Leave blank for auto-detect, e.g. C:\\...\\claude.exe or claude.cmd",
        claudePathUnix: "Leave blank for auto-detect, e.g. ~/.local/bin/claude",
        claudeLoginHint:
          "Complete Anthropic sign-in in your terminal, or configure ANTHROPIC_API_KEY.",
        antigravityName: "Google Antigravity",
        antigravityShortName: "Antigravity",
        antigravitySubtitle: "Google Antigravity local CLI (agy acp)",
        antigravityPathWindows:
          "Leave blank for auto-detect, e.g. %LOCALAPPDATA%\\agy\\bin\\agy.exe",
        antigravityPathUnix:
          "Leave blank for auto-detect, e.g. ~/.local/bin/agy",
        antigravityLoginHint:
          "Sign in with Google from your terminal; credentials are verified when starting a session.",
        statusReady: "Ready",
        statusUnauthenticated: "Not signed in",
        statusAuthUnknown: "Auth unknown",
        statusPathInvalid: "Invalid path",
        statusCliMissing: "CLI not found",
        statusUnavailable: "Unavailable",
        statusChecking: "Checking",
        previewUnavailable:
          "Local CLI probing is available only inside the desktop runtime.",
        recheck: "Re-check",
        recheckAll: "Re-check all",
        probing: "Checking…",
        cliCardTitle: "CLI Executable",
        cliLaunchable: "Launchable",
        cliUnavailable: "Unavailable",
        cliMissingHint:
          "No binary was found on PATH or default install directories. Install it below or set a custom path.",
        cliPathInvalidHint:
          "The configured path could not be executed. Check the path or reset to auto-detect.",
        cliUnavailableHint:
          "A local prerequisite failed. Review the diagnostic message below and click Re-check once resolved.",
        copyPath: "Copy resolved executable path",
        authCardTitle: "Account Status",
        authWaitingCli: "Pending",
        authWaitingCliHint:
          "Account login status will be checked once the CLI can launch.",
        authAuthenticated: "Signed in",
        authAuthenticatedFallback: "Authenticated via local CLI",
        authUnauthenticated: "Not signed in",
        authUnauthenticatedHint:
          "The CLI launched, but no active account was found. Sign in from your terminal, then click Re-check.",
        authUnknown: "Unknown",
        authUnknownHint:
          "The CLI launched, but account status could not be confirmed upfront. You can still enter the workbench and verify on session start.",
        antigravityAuthUnknownHint:
          "Antigravity CLI can launch; your local Google sign-in will be verified when starting a conversation.",
        pathLabel: "Custom executable path",
        pathHint:
          "Leave blank to auto-detect from PATH and default install folders, or browse for a local binary.",
        browse: "Browse…",
        saveAndProbe: "Save & check",
        resetAutoDetect: "Reset to auto-detect",
        guideTitle: "Install & Sign-in Guide",
        guideSubtitle:
          "Run these commands in your terminal, then click Re-check above.",
        openDocs: "Official docs",
        stepInstallTitle: "Install CLI",
        stepLoginTitle: "Sign in locally",
        copyInstallCommand: "Copy install command",
        copyNpmInstallCommand: "Copy npm install command",
        copyBrewCommand: "Copy Homebrew install command",
        copyLoginCommand: "Copy login command",
        copied: "Copied",
      },
      about: {
        title: "About Doot",
        description: "Local desktop workbench for coding agents.",
        close: "Close",
        goToSettings: "Open settings",
      },
      exit: {
        confirmTitle: "Active work is still running. Quit Doot?",
        confirmDescription:
          "Confirming stops new tasks, settles active turns within the exit budget, invalidates pending approvals, and reclaims Doot-started subprocesses.",
        settlingTitle: "Shutting down safely…",
        settlingDescription:
          "Settling active sessions and reclaiming Doot-started subprocesses (up to 15 seconds).",
        activeTurnsHeading: "Active turns ({{count}})",
        pendingInteractionsHeading: "Pending approvals & questions ({{count}})",
        pendingInteractionFallback: "Waiting for user response",
        kindApproval: "Approval",
        kindQuestion: "Question",
        stayAction: "Stay",
        confirmAction: "Confirm quit",
        settlingButton: "Quitting…",
      },
      recovery: {
        bannerTitle: "Previous turn was interrupted",
        nativeSessionReady: "Native session preserved",
        nativeSessionPending: "No native session bound yet",
        interruptedDescription:
          "The last turn stopped when Doot exited or restarted, and all earlier approvals or questions have expired. Doot will not resume automatically until you confirm.",
        neverStartedDescription:
          "Your previous prompt was interrupted before the provider confirmed receipt. Confirm to resend it, or write a new message below.",
        continueAction: "Confirm & continue",
        resendAction: "Confirm & resend",
        confirmingAction: "Sending…",
        laterAction: "Not now",
        dismissAction: "Dismiss recovery notice",
        interruptedByRestartNotice: "Interrupted before Doot restarted.",
        interruptedUnstartedByRestartNotice:
          "Interrupted before the provider accepted this message.",
        interruptedByExitNotice: "Stopped when Doot exited.",
        interruptedUnstartedByExitNotice:
          "Stopped during exit before the provider accepted this message.",
      },
      thread: {
        untitled: "New thread",
        backToHome: "New task",
        workspaceMissingTitle: "Workspace folder moved or unavailable",
        workspaceMissingDescription:
          "The original path {{path}} no longer exists. Relocate it to keep all threads and native session bindings intact.",
        relocateAction: "Relocate folder",
        bindingHeading: "Thread binding",
        bindingSubtitle:
          "Workspace location, provider connection settings, and native session binding are persisted locally.",
        workspaceLabel: "Workspace path",
        repoTypeGit: "Git repository",
        repoTypePlain: "Plain folder",
        providerLabel: "Bound provider",
        executableLabel: "CLI connection path",
        executableAuto: "Auto-detect on PATH",
        nativeSessionLabel: "Native session",
        nativeSessionPending: "Bound on first message",
        composerPlaceholder: "Write a message for {{provider}}…",
        sendLabel: "Send message",
        stopLabel: "Stop generation",
        stoppingLabel: "Stopping…",
        sendingTurnNotice:
          "Turn is in progress — press Esc or click Stop to interrupt…",
        stoppingTurnNotice: "Stopping current turn and settling with provider…",
        searchToggle: "Find in thread",
        searchLabel: "Search messages in this thread",
        searchPlaceholder: "Find in thread…",
        searchNoMatches: "0 / 0",
        searchPrev: "Previous match",
        searchNext: "Next match",
        searchClose: "Close search",
        scrollToBottom: "Jump to bottom",
        scrollToBottomStreaming: "New output · Jump to bottom",
        connectingStream: "Connecting to thread stream…",
        recoveringStream: "Syncing latest snapshot…",
        streamErrorTitle: "Thread stream disconnected",
        streamErrorFallback:
          "Could not subscribe to this thread stream. Click Reconnect to try again.",
        streamRetryAction: "Reconnect",
        statusStarting: "Starting",
        statusRunning: "Streaming",
        statusStopping: "Stopping",
        statusInterrupted: "Interrupted",
        statusFailed: "Failed",
        statusStartingHint: "Starting session and waiting for response…",
        statusRunningHint: "Receiving response…",
        emptyResponse: "No text response was returned for this turn.",
        turnFailedTitle: "Turn failed",
        turnFailedFallback:
          "The provider could not complete this turn. Check the local diagnostic log for details.",
        turnInterruptedNotice: "Turn was interrupted.",
        interactionQueueBadge: "Pending {{current}} / {{total}}",
        approvalCardTitle: "Tool approval required",
        approvalImpactCommand: "Run command",
        approvalImpactWrite: "Modify files",
        approvalImpactRead: "Read & inspect",
        approvalImpactNetwork: "Network access",
        approvalImpactTool: "Tool call",
        approvalTargetLabel: "Target",
        approvalReasonLabel: "Reason",
        approvalDetailsShow: "Show raw payload",
        approvalDetailsHide: "Hide raw payload",
        approvalDismissAction: "Cancel request",
        approvalKeyboardHint: "Use arrow keys + Enter to select, Esc to cancel",
        questionCardTitle: "Additional input needed",
        questionStepProgress: "Question {{current}} / {{total}}",
        questionAnsweredProgress: "Answered {{answered}} / {{total}}",
        questionSingleHint: "Single choice",
        questionMultiHint: "Multi-select",
        questionTextHint: "Free text",
        questionSensitiveHint: "Sensitive",
        questionCustomInputLabel: "Custom answer",
        questionCustomInputPlaceholder: "Type your answer…",
        questionSensitivePlaceholder: "Enter sensitive value (masked)…",
        questionShowSecret: "Show value",
        questionHideSecret: "Hide value",
        questionPrevAction: "Previous",
        questionNextAction: "Next",
        questionSubmitAction: "Submit answers",
        questionDismissAction: "Cancel",
        interactionSubmitting: "Submitting response…",
        interactionExpiredNotice:
          "This interaction already expired or closed; synced to the latest state.",
      },
      markdown: {
        copied: "Copied",
        copyCode: "Copy code",
        codeEnableWrap: "Wrap long lines",
        codeDisableWrap: "Disable line wrap",
        copyTableMarkdown: "Copy Markdown table",
        copyLink: "Copy link",
        externalImageFallbackTitle: "External image",
        externalImageHint: "From {{host}} · Not fetched automatically",
        openExternalImage: "Open link",
        blockedImageLabel: "Blocked unsafe image source",
      },
      errors: {
        title: "Action could not be completed",
        dismiss: "Dismiss",
        sendTurnFailed:
          "Could not send the message. Your draft has been kept so you can retry.",
        respondInteractionFailed:
          "Could not submit the interaction response. Please try again.",
        interruptTurnFailed: "Could not interrupt the active turn.",
        loadSettingsFailed:
          "Could not read desktop settings; using defaults for now.",
        saveSettingsFailed:
          "Could not save settings; check permissions on your data directory.",
        openLogDirFailed: "Could not open the local log directory.",
        pickExecutableFailed: "Could not open the system file picker.",
        pickWorkspaceFailed: "Could not open the system folder picker.",
        registerWorkspaceFailed:
          "Could not register the selected workspace folder.",
        relocateWorkspaceFailed:
          "Could not relocate this workspace; check that the target folder exists.",
        removeWorkspaceFailed: "Could not remove this workspace.",
        createThreadFailed:
          "Could not create a thread; check the workspace and provider settings.",
        openDocsFailed:
          "Could not open the official documentation link in your browser.",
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
    (typeof navigator !== "undefined"
      ? (navigator.languages?.[0] ?? navigator.language)
      : "") ?? ""
  ).toLowerCase();
  if (candidate.startsWith("en")) return "en-US";
  return "zh-CN";
}

// Applies the resolved locale to i18next and syncs the document lang attribute.
export function applyLanguagePreference(preference: LanguagePreference): void {
  const locale = resolveLocale(preference);
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale;
  }
  if (i18n.language !== locale) {
    void i18n.changeLanguage(locale);
  }
}

if (!i18n.isInitialized) {
  const initialLocale = resolveLocale("system");
  if (typeof document !== "undefined") {
    document.documentElement.lang = initialLocale;
  }
  void i18n.use(initReactI18next).init({
    resources,
    lng: initialLocale,
    fallbackLng: "zh-CN",
    interpolation: { escapeValue: false },
  });
}

export default i18n;
