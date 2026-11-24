/**
 * Renders the full-height ZCode-style workspace sidebar on the left edge of the outer shell.
 * Pairs a clean brand header, flat primary actions, expandable search, recent workspace/thread tree, and compact footer.
 */
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  FolderPlus,
  Monitor,
  Moon,
  Plus,
  PlusCircle,
  RefreshCw,
  Search,
  Settings,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ThemePreference } from "@/agent/shell";
import type { Thread, Workspace } from "@/agent/types";
import { BrandBadge } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useCoreProviders } from "@/features/providers/useCoreProviders";
import { useShellStore } from "@/features/shell/shellStore";
import { useWorkspaces } from "@/features/workspaces/useWorkspaces";
import {
  formatRelativeTime,
  groupThreadsByWorkspace,
  providerDisplayLabel,
} from "@/features/workspaces/workspaceUtils";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

// Selects the icon representing the currently active theme preference.
function ThemeIcon({ theme }: { theme: ThemePreference }) {
  if (theme === "light") return <Sun />;
  if (theme === "dark") return <Moon />;
  return <Monitor />;
}

// Left navigation rail shown in workspace mode, mirroring ZCode's dark and light chrome.
export function Sidebar() {
  const { t, i18n } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const activeWorkspaceId = useShellStore((state) => state.activeWorkspaceId);
  const activeThreadId = useShellStore((state) => state.activeThreadId);
  const setActiveView = useShellStore((state) => state.setActiveView);
  const selectThread = useShellStore((state) => state.selectThread);
  const startNewTask = useShellStore((state) => state.startNewTask);
  const sidebarSearchOpen = useShellStore((state) => state.sidebarSearchOpen);
  const setSidebarSearchOpen = useShellStore(
    (state) => state.setSidebarSearchOpen,
  );
  const sidebarFilter = useShellStore((state) => state.sidebarFilter);
  const setSidebarFilter = useShellStore((state) => state.setSidebarFilter);
  const theme = useShellStore((state) => state.settings.theme);
  const cycleTheme = useShellStore((state) => state.cycleTheme);

  const { activeProvider } = useCoreProviders();
  const {
    workspaces,
    threads,
    hostActionsAvailable,
    openWorkspaceWithPicker,
    relocateWorkspaceWithPicker,
    removeEmptyWorkspace,
    createWorkspaceThread,
  } = useWorkspaces();

  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({});

  const isMac = platform === "macos";
  const hasFilter = sidebarFilter.trim().length > 0;
  const newTaskShortcut = formatShortcutKeys(
    getShortcutSpec("new-task"),
    platform,
  ).join(isMac ? "" : "+");

  const grouped = useMemo(
    () => groupThreadsByWorkspace(workspaces, threads, sidebarFilter),
    [sidebarFilter, threads, workspaces],
  );

  // Toggles expanded/collapsed state for a single workspace folder group.
  const toggleWorkspaceCollapsed = (workspaceId: string) => {
    setCollapsedIds((prev) => ({
      ...prev,
      [workspaceId]: !prev[workspaceId],
    }));
  };

  // Creates a new thread bound to a specific workspace using the currently active provider.
  const handleQuickNewThread = (workspace: Workspace) => {
    void createWorkspaceThread({
      workspace,
      providerId: activeProvider.meta.id,
    });
  };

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
          onClick={() => startNewTask()}
          className="h-9 w-full justify-between rounded-lg px-2.5 text-ui-control text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        >
          <span className="flex items-center gap-2.5">
            <PlusCircle className="size-4 text-muted-foreground" />
            <span>{t("sidebar.newTask")}</span>
          </span>
          <span className="font-mono text-ui-xs text-subtle-foreground">
            {newTaskShortcut}
          </span>
        </Button>
      </div>

      <div className="mx-3 h-px bg-border-subtle" />

      <div className="flex min-h-0 flex-1 flex-col px-2.5 pt-3">
        <div className="flex items-center justify-between px-2 pb-2">
          <span className="text-ui-sm font-medium text-muted-foreground">
            {t("sidebar.threadListHeading")}
          </span>
          <div className="flex items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={!hostActionsAvailable}
                    aria-label={t("sidebar.openWorkspace")}
                    onClick={() => void openWorkspaceWithPicker()}
                    className="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                  />
                }
              >
                <FolderPlus />
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <span className="text-ui-sm">{t("sidebar.openWorkspace")}</span>
              </TooltipContent>
            </Tooltip>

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

        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-1">
          <div className="px-1.5 pb-1.5 text-ui-xs font-medium text-subtle-foreground">
            {t("sidebar.projectsGroup")}
          </div>

          {grouped.groups.length === 0 ? (
            <div className="flex flex-col gap-2 px-1.5 py-2">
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
              {!hasFilter && hostActionsAvailable && (
                <div className="pl-5 pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => void openWorkspaceWithPicker()}
                    className="gap-1.5 border-border bg-surface text-ui-xs text-foreground hover:bg-surface-hover"
                  >
                    <FolderPlus className="size-3" />
                    <span>{t("sidebar.openWorkspace")}</span>
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-1.5 pb-2">
              {grouped.groups.map(({ workspace, threads: ownedThreads }) => {
                const isCollapsed =
                  Boolean(collapsedIds[workspace.id]) && !hasFilter;
                const isSelectedWorkspace =
                  activeWorkspaceId === workspace.id && activeThreadId === null;
                return (
                  <WorkspaceSidebarGroup
                    key={workspace.id}
                    workspace={workspace}
                    threads={ownedThreads}
                    activeThreadId={activeThreadId}
                    isSelectedWorkspace={isSelectedWorkspace}
                    isCollapsed={isCollapsed}
                    locale={i18n.language}
                    hostActionsAvailable={hostActionsAvailable}
                    onToggleCollapse={() =>
                      toggleWorkspaceCollapsed(workspace.id)
                    }
                    onSelectWorkspace={() => startNewTask(workspace.id)}
                    onSelectThread={(thread) =>
                      selectThread(thread.id, workspace.id)
                    }
                    onQuickNewThread={() => handleQuickNewThread(workspace)}
                    onRelocate={() =>
                      void relocateWorkspaceWithPicker(workspace.id)
                    }
                    onRemoveEmpty={() =>
                      void removeEmptyWorkspace(workspace.id)
                    }
                  />
                );
              })}
            </div>
          )}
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

interface WorkspaceSidebarGroupProps {
  workspace: Workspace;
  threads: Thread[];
  activeThreadId: string | null;
  isSelectedWorkspace: boolean;
  isCollapsed: boolean;
  locale: string;
  hostActionsAvailable: boolean;
  onToggleCollapse: () => void;
  onSelectWorkspace: () => void;
  onSelectThread: (thread: Thread) => void;
  onQuickNewThread: () => void;
  onRelocate: () => void;
  onRemoveEmpty: () => void;
}

// Renders one workspace folder header and its bound thread list in ZCode's sidebar style.
function WorkspaceSidebarGroup({
  workspace,
  threads,
  activeThreadId,
  isSelectedWorkspace,
  isCollapsed,
  locale,
  hostActionsAvailable,
  onToggleCollapse,
  onSelectWorkspace,
  onSelectThread,
  onQuickNewThread,
  onRelocate,
  onRemoveEmpty,
}: WorkspaceSidebarGroupProps) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-0.5">
      <div
        className={cn(
          "group flex h-8 items-center justify-between gap-1 rounded-lg px-1.5 transition-colors hover:bg-sidebar-accent",
          isSelectedWorkspace && "bg-selected",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <button
            type="button"
            aria-label={workspace.name}
            aria-expanded={!isCollapsed}
            onClick={onToggleCollapse}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {isCollapsed ? (
              <ChevronRight className="size-3" />
            ) : (
              <ChevronDown className="size-3" />
            )}
          </button>

          <button
            type="button"
            title={workspace.path}
            onClick={onSelectWorkspace}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-ui-control font-medium text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {workspace.available ? (
              <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <AlertTriangle className="size-3.5 shrink-0 text-warning" />
            )}
            <span className="truncate">{workspace.name}</span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {!workspace.available ? (
            <button
              type="button"
              disabled={!hostActionsAvailable}
              title={t("sidebar.relocateWorkspace")}
              onClick={onRelocate}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-ui-xs font-medium text-warning hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RefreshCw className="size-3" />
              <span>{t("sidebar.workspaceMissing")}</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                aria-label={t("sidebar.newThreadInWorkspace", {
                  name: workspace.name,
                })}
                title={t("sidebar.newThreadInWorkspace", {
                  name: workspace.name,
                })}
                onClick={onQuickNewThread}
                className="inline-flex size-6 items-center justify-center rounded-md text-subtle-foreground opacity-0 transition-opacity hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
              >
                <Plus className="size-3.5" />
              </button>
              {threads.length === 0 && (
                <button
                  type="button"
                  aria-label={t("sidebar.removeWorkspace")}
                  title={t("sidebar.removeWorkspace")}
                  onClick={onRemoveEmpty}
                  className="inline-flex size-6 items-center justify-center rounded-md text-subtle-foreground opacity-0 transition-opacity hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
                >
                  <Trash2 className="size-3" />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {!isCollapsed && (
        <div className="flex flex-col gap-0.5 pl-5">
          {threads.length === 0 ? (
            <span className="px-2 py-1 text-ui-xs text-subtle-foreground">
              {t("sidebar.noThreadsInWorkspace")}
            </span>
          ) : (
            threads.map((thread) => {
              const isSelected = activeThreadId === thread.id;
              const providerLabel = providerDisplayLabel(
                thread.provider.provider,
              );
              const title =
                thread.title ??
                t("sidebar.newThreadFallbackTitle", {
                  provider: providerLabel,
                });
              return (
                <button
                  key={thread.id}
                  type="button"
                  onClick={() => onSelectThread(thread)}
                  className={cn(
                    "flex h-8 w-full items-center justify-between gap-2 rounded-lg px-2 text-left text-ui-control transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isSelected
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  <span className="truncate">{title}</span>
                  <span className="shrink-0 font-mono text-ui-xs text-subtle-foreground">
                    {formatRelativeTime(thread.updatedAt, locale)}
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
