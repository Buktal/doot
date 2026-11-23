/**
 * Renders the full-height ZCode-style workspace sidebar on the left edge of the outer shell.
 * Pairs a clean brand header, flat primary actions, expandable inline search, and compact footer.
 */
import {
  FolderOpen,
  Monitor,
  Moon,
  PlusCircle,
  Search,
  Settings,
  Sun,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ThemePreference } from "@/agent/shell";
import { BrandBadge } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useShellStore } from "@/features/shell/shellStore";
import { cn } from "@/lib/utils";

// Selects the icon representing the currently active theme preference.
function ThemeIcon({ theme }: { theme: ThemePreference }) {
  if (theme === "light") return <Sun />;
  if (theme === "dark") return <Moon />;
  return <Monitor />;
}

// Left navigation rail shown in workspace mode, mirroring ZCode's dark and light chrome.
export function Sidebar() {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const setActiveView = useShellStore((state) => state.setActiveView);
  const sidebarSearchOpen = useShellStore((state) => state.sidebarSearchOpen);
  const setSidebarSearchOpen = useShellStore(
    (state) => state.setSidebarSearchOpen,
  );
  const sidebarFilter = useShellStore((state) => state.sidebarFilter);
  const setSidebarFilter = useShellStore((state) => state.setSidebarFilter);
  const theme = useShellStore((state) => state.settings.theme);
  const cycleTheme = useShellStore((state) => state.cycleTheme);

  const isMac = platform === "macos";
  const hasFilter = sidebarFilter.trim().length > 0;

  return (
    <aside
      aria-label={t("sidebar.threadListHeading")}
      className="flex h-full w-64 shrink-0 flex-col bg-sidebar text-sidebar-foreground select-none"
    >
      <div
        data-tauri-drag-region
        className={cn(
          "flex h-12 shrink-0 items-center gap-2.5 px-3.5",
          isMac && "pl-20",
        )}
      >
        <BrandBadge />
        <span className="text-ui-base font-medium tracking-tight text-foreground">
          {t("app.name")}
        </span>
      </div>

      <div className="flex flex-col gap-0.5 px-2.5 pb-3">
        <Button
          type="button"
          variant="ghost"
          onClick={() => setActiveView("home")}
          className="h-9 w-full justify-between rounded-lg px-2.5 text-ui-control text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        >
          <span className="flex items-center gap-2.5">
            <PlusCircle className="size-4 text-muted-foreground" />
            <span>{t("sidebar.newTask")}</span>
          </span>
          <span className="font-mono text-ui-xs text-subtle-foreground">
            {isMac ? "⌘N" : "Ctrl+N"}
          </span>
        </Button>
      </div>

      <div className="mx-3 h-px bg-border-subtle" />

      <div className="flex min-h-0 flex-1 flex-col px-2.5 pt-3">
        <div className="flex items-center justify-between px-2 pb-2">
          <span className="text-ui-sm font-medium text-muted-foreground">
            {t("sidebar.threadListHeading")}
          </span>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("sidebar.searchToggle")}
                  aria-expanded={sidebarSearchOpen}
                  onClick={() => setSidebarSearchOpen(!sidebarSearchOpen)}
                  className="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                />
              }
            >
              <Search />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">{t("sidebar.searchToggle")}</span>
            </TooltipContent>
          </Tooltip>
        </div>

        {sidebarSearchOpen && (
          <div className="relative mb-2 flex items-center px-1">
            <Search className="pointer-events-none absolute left-3.5 size-3.5 text-subtle-foreground" />
            <input
              type="text"
              value={sidebarFilter}
              onChange={(event) => setSidebarFilter(event.target.value)}
              placeholder={t("sidebar.searchPlaceholder")}
              aria-label={t("sidebar.searchLabel")}
              className="h-8 w-full min-w-0 rounded-lg border border-border bg-surface pr-7 pl-8 text-ui-control text-foreground placeholder:text-subtle-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
            {hasFilter && (
              <button
                type="button"
                aria-label={t("sidebar.clearSearch")}
                onClick={() => setSidebarFilter("")}
                className="absolute right-2.5 inline-flex size-5 items-center justify-center rounded-sm text-subtle-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        )}

        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2">
          <div className="pb-2 text-ui-xs font-medium text-subtle-foreground">
            {t("sidebar.projectsGroup")}
          </div>
          <div className="flex flex-col gap-1 py-2">
            <div className="flex items-center gap-2 text-ui-control text-muted-foreground">
              <FolderOpen className="size-3.5 text-subtle-foreground" />
              <span>
                {hasFilter
                  ? t("sidebar.noMatchesTitle")
                  : t("sidebar.emptyTitle")}
              </span>
            </div>
            <p className="pl-5 text-ui-sm text-subtle-foreground">
              {hasFilter
                ? t("sidebar.noMatchesDescription")
                : t("sidebar.emptyDescription")}
            </p>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-surface text-ui-xs font-medium text-muted-foreground">
            D
          </span>
          <span className="truncate text-ui-control font-medium text-sidebar-foreground">
            {t("sidebar.localLabel")}
          </span>
        </div>

        <div className="flex items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("sidebar.quickTheme")}
                  onClick={() => void cycleTheme()}
                  className="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                />
              }
            >
              <ThemeIcon theme={theme} />
            </TooltipTrigger>
            <TooltipContent side="top">
              <span className="text-ui-sm">{t("sidebar.quickTheme")}</span>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("sidebar.settings")}
                  onClick={() => setActiveView("settings")}
                  className="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                />
              }
            >
              <Settings />
            </TooltipTrigger>
            <TooltipContent side="top">
              <span className="text-ui-sm">{t("sidebar.settings")}</span>
            </TooltipContent>
          </Tooltip>
        </div>
      </div>
    </aside>
  );
}
