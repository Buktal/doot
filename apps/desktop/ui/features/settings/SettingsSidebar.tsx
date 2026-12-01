/**
 * Renders the ZCode-style settings navigation sidebar that replaces the workspace rail in Settings mode.
 * Provides a back-to-workspace pill, live settings search input, and grouped category links.
 */
import {
  Archive,
  ArrowLeft,
  Box,
  Info,
  Keyboard,
  Palette,
  Search,
  Settings,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { BrandBadge } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import type { SimpleTranslateFn, TranslationKey } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  type SettingsSection,
  useNavigationStore,
  useSettingsStore,
} from "@/state";

interface SettingsNavItem {
  id: SettingsSection;
  group: "basic" | "data" | "diagnostics";
  labelKey: TranslationKey;
  keywords: readonly string[];
  icon: typeof SlidersHorizontal;
}

const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = [
  {
    id: "general",
    group: "basic",
    labelKey: "settings.navGeneral",
    keywords: [
      "language",
      "locale",
      "terminal",
      "shell",
      "pwsh",
      "bash",
      "zsh",
      "语言",
      "常规",
      "终端",
      "默认终端",
    ],
    icon: SlidersHorizontal,
  },
  {
    id: "appearance",
    group: "basic",
    labelKey: "settings.navAppearance",
    keywords: ["theme", "dark", "light", "主题", "外观"],
    icon: Palette,
  },
  {
    id: "providers",
    group: "basic",
    labelKey: "settings.navProviders",
    keywords: [
      "codex",
      "claude",
      "antigravity",
      "agy",
      "反重力",
      "cli",
      "provider",
      "model",
      "auth",
      "模型",
      "登录",
      "路径",
    ],
    icon: Box,
  },
  {
    id: "shortcuts",
    group: "basic",
    labelKey: "settings.navShortcuts",
    keywords: ["keyboard", "hotkey", "快捷键"],
    icon: Keyboard,
  },
  {
    id: "archive",
    group: "data",
    labelKey: "settings.navArchive",
    keywords: [
      "archive",
      "archived",
      "history",
      "cleanup",
      "delete",
      "restore",
      "归档",
      "归档管理",
      "历史",
      "清理",
      "恢复",
    ],
    icon: Archive,
  },
  {
    id: "about",
    group: "diagnostics",
    labelKey: "settings.navAbout",
    keywords: [
      "version",
      "update",
      "release",
      "log",
      "diagnostics",
      "bundle",
      "export",
      "版本",
      "更新",
      "日志",
      "诊断包",
      "导出",
      "关于",
    ],
    icon: Info,
  },
];

// Filters Settings sidebar navigation items against localized labels and curated search keywords.
export function filterSettingsNavItems(
  rawQuery: string,
  translate: SimpleTranslateFn,
): readonly SettingsNavItem[] {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) {
    return SETTINGS_NAV_ITEMS;
  }
  return SETTINGS_NAV_ITEMS.filter(
    (item) =>
      translate(item.labelKey).toLowerCase().includes(query) ||
      item.keywords.some((keyword) => keyword.toLowerCase().includes(query)),
  );
}

// Full-height left rail displayed when Settings mode is active, modeled on zcode-settings-dark.png.
export function SettingsSidebar() {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const settingsSection = useNavigationStore((state) => state.settingsSection);
  const setSettingsSection = useNavigationStore(
    (state) => state.setSettingsSection,
  );
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const setSettingsSearch = useNavigationStore(
    (state) => state.setSettingsSearch,
  );
  const setActiveView = useNavigationStore((state) => state.setActiveView);

  const isMac = platform === "macos";
  const query = settingsSearch.trim().toLowerCase();
  const filtered = filterSettingsNavItems(settingsSearch, t);
  const basicItems = filtered.filter((item) => item.group === "basic");
  const dataItems = filtered.filter((item) => item.group === "data");
  const diagnosticItems = filtered.filter(
    (item) => item.group === "diagnostics",
  );

  return (
    <aside
      aria-label={t("sidebar.settings")}
      className="flex h-full w-64 shrink-0 flex-col bg-sidebar text-sidebar-foreground select-none"
    >
      <div
        data-tauri-drag-region
        className={cn(
          "flex h-12 shrink-0 items-center gap-2 px-3.5",
          isMac && "pl-20",
        )}
      >
        <BrandBadge />
      </div>

      <div className="flex flex-col gap-2 px-3 pb-3">
        <button
          type="button"
          onClick={() => setActiveView("home")}
          className="flex h-9 w-full items-center gap-2 rounded-lg bg-surface px-3 text-ui-control text-sidebar-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="size-3.5 text-muted-foreground" />
          <span>{t("settings.backToWorkspace")}</span>
        </button>

        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 size-3.5 text-subtle-foreground" />
          <input
            type="text"
            value={settingsSearch}
            onChange={(event) => setSettingsSearch(event.target.value)}
            placeholder={t("settings.searchPlaceholder")}
            aria-label={t("settings.searchLabel")}
            className="h-8 w-full min-w-0 rounded-lg border border-border bg-transparent pr-7 pl-8 text-ui-control text-foreground placeholder:text-subtle-foreground transition-colors hover:border-border-hover focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          {query.length > 0 && (
            <button
              type="button"
              aria-label={t("sidebar.clearSearch")}
              onClick={() => setSettingsSearch("")}
              className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded-sm text-subtle-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      </div>

      <nav className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2.5 py-1">
        {basicItems.length > 0 && (
          <div className="flex flex-col gap-0.5">
            <div className="px-2.5 pb-1 text-ui-xs font-medium text-subtle-foreground">
              {t("settings.groupBasic")}
            </div>
            {basicItems.map((item) => {
              const Icon = item.icon;
              const active = settingsSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSettingsSection(item.id)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-ui-control transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  <Icon className="size-4 shrink-0" />
                  <span className="truncate">{t(item.labelKey)}</span>
                </button>
              );
            })}
          </div>
        )}

        {dataItems.length > 0 && (
          <div className="flex flex-col gap-0.5">
            <div className="px-2.5 pb-1 text-ui-xs font-medium text-subtle-foreground">
              {t("settings.groupData")}
            </div>
            {dataItems.map((item) => {
              const Icon = item.icon;
              const active = settingsSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSettingsSection(item.id)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-ui-control transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  <Icon className="size-4 shrink-0" />
                  <span className="truncate">{t(item.labelKey)}</span>
                </button>
              );
            })}
          </div>
        )}

        {diagnosticItems.length > 0 && (
          <div className="flex flex-col gap-0.5">
            <div className="px-2.5 pb-1 text-ui-xs font-medium text-subtle-foreground">
              {t("settings.groupDiagnostics")}
            </div>
            {diagnosticItems.map((item) => {
              const Icon = item.icon;
              const active = settingsSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSettingsSection(item.id)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-ui-control transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  <Icon className="size-4 shrink-0" />
                  <span className="truncate">{t(item.labelKey)}</span>
                </button>
              );
            })}
          </div>
        )}

        {filtered.length === 0 && (
          <p className="px-2.5 py-2 text-ui-sm text-subtle-foreground">
            {t("settings.noSearchMatch")}
          </p>
        )}
      </nav>

      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-surface text-ui-xs font-medium text-muted-foreground">
            D
          </span>
          <span className="truncate text-ui-control font-medium text-sidebar-foreground">
            {t("sidebar.localLabel")}
          </span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("settings.backToWorkspace")}
          onClick={() => setActiveView("home")}
          className="text-foreground hover:bg-sidebar-accent"
        >
          <Settings />
        </Button>
      </div>
    </aside>
  );
}
