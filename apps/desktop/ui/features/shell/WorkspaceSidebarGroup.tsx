/**
 * Renders one workspace folder header and its paginated list of active threads inside the left sidebar.
 * Always displays all pinned threads first plus recent unpinned items with incremental "Show more" expansion.
 */

import type { Thread, ThreadExportFormat, Workspace } from "@doot/contracts";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  canRemoveWorkspace,
  DEFAULT_VISIBLE_UNPINNED_THREADS,
  SHOW_MORE_THREADS_STEP,
  sliceVisibleWorkspaceThreads,
} from "@/features/workspaces/workspaceUtils";
import { cn } from "@/lib/utils";
import { SidebarThreadRow } from "./SidebarThreadRow";

export interface WorkspaceSidebarGroupProps {
  workspace: Workspace;
  threads: Thread[];
  activeThreadId: string | null;
  isSelectedWorkspace: boolean;
  isCollapsed: boolean;
  hasArchivedThreads: boolean;
  locale: string;
  hostActionsAvailable: boolean;
  quotaReadOnly: boolean;
  onToggleCollapse: () => void;
  onSelectWorkspace: () => void;
  onSelectThread: (thread: Thread) => void;
  onQuickNewThread: () => void;
  onRelocate: () => void;
  onRemoveEmpty: () => void;
  onRenameThread: (thread: Thread, title: string) => Promise<boolean>;
  onTogglePinThread: (thread: Thread, pinned: boolean) => Promise<void>;
  onArchiveThread: (thread: Thread) => Promise<void>;
  onExportThread: (thread: Thread, format: ThreadExportFormat) => Promise<void>;
  onRequestDeleteThread: (thread: Thread) => void;
}

// Renders one workspace folder group with its pinned/recent threads and batched expansion button.
export function WorkspaceSidebarGroup({
  workspace,
  threads,
  activeThreadId,
  isSelectedWorkspace,
  isCollapsed,
  hasArchivedThreads,
  locale,
  hostActionsAvailable,
  quotaReadOnly,
  onToggleCollapse,
  onSelectWorkspace,
  onSelectThread,
  onQuickNewThread,
  onRelocate,
  onRemoveEmpty,
  onRenameThread,
  onTogglePinThread,
  onArchiveThread,
  onExportThread,
  onRequestDeleteThread,
}: WorkspaceSidebarGroupProps) {
  const { t } = useTranslation();
  const [visibleUnpinnedLimit, setVisibleUnpinnedLimit] = useState(
    DEFAULT_VISIBLE_UNPINNED_THREADS,
  );

  const { visible, remainingCount } = sliceVisibleWorkspaceThreads(
    threads,
    visibleUnpinnedLimit,
    false,
  );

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
                disabled={quotaReadOnly}
                aria-label={t("sidebar.newThreadInWorkspace", {
                  name: workspace.name,
                })}
                title={
                  quotaReadOnly
                    ? t("sidebar.newThreadBlockedByQuota")
                    : t("sidebar.newThreadInWorkspace", {
                        name: workspace.name,
                      })
                }
                onClick={onQuickNewThread}
                className="inline-flex size-6 items-center justify-center rounded-md text-subtle-foreground opacity-0 transition-opacity hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 group-hover:opacity-100"
              >
                <Plus className="size-3.5" />
              </button>
              {canRemoveWorkspace(threads.length, hasArchivedThreads) && (
                <button
                  type="button"
                  aria-label={t("sidebar.removeWorkspace")}
                  title={t("sidebar.removeWorkspace")}
                  onClick={onRemoveEmpty}
                  className="inline-flex size-6 items-center justify-center rounded-md text-subtle-foreground opacity-0 transition-opacity hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100"
                >
                  <Trash2 className="size-3.5" />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {!isCollapsed && (
        <div className="flex flex-col gap-0.5 pl-5">
          {visible.length === 0 ? (
            <span className="px-2 py-1 text-ui-xs text-subtle-foreground">
              {t("sidebar.noThreadsInWorkspace")}
            </span>
          ) : (
            <>
              {visible.map((thread) => (
                <SidebarThreadRow
                  key={thread.id}
                  thread={thread}
                  isSelected={activeThreadId === thread.id}
                  locale={locale}
                  onSelect={() => onSelectThread(thread)}
                  onRename={onRenameThread}
                  onTogglePin={onTogglePinThread}
                  onArchive={onArchiveThread}
                  onExport={onExportThread}
                  onRequestDelete={onRequestDeleteThread}
                />
              ))}

              {remainingCount > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    setVisibleUnpinnedLimit(
                      (prev) => prev + SHOW_MORE_THREADS_STEP,
                    )
                  }
                  className="mt-0.5 flex h-7 w-full items-center rounded-lg px-2 text-left text-ui-xs text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {t("sidebar.showMoreThreads", { count: remainingCount })}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
