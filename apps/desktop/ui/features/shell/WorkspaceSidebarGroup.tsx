/**
 * Renders one workspace folder header and its paginated list of active threads inside the left sidebar.
 * Always displays all pinned threads first plus recent unpinned items with incremental "Show more" expansion.
 */

import type { Thread, ThreadExportFormat, Workspace } from "@pamu/contracts";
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
import { Button } from "@/components/Button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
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
    <Collapsible
      open={!isCollapsed}
      onOpenChange={onToggleCollapse}
      className="flex flex-col gap-0.5"
    >
      <div
        className={cn(
          "group flex h-8 items-center justify-between gap-1 rounded-lg px-1.5 transition-colors hover:bg-sidebar-accent",
          isSelectedWorkspace && "bg-selected",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <CollapsibleTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={workspace.name}
                className="size-5 shrink-0 rounded-sm text-subtle-foreground hover:bg-transparent hover:text-foreground"
              />
            }
          >
            {isCollapsed ? <ChevronRight /> : <ChevronDown />}
          </CollapsibleTrigger>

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
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={!hostActionsAvailable}
              title={t("sidebar.relocateWorkspace")}
              onClick={onRelocate}
              className="gap-1 rounded-md px-1.5 font-medium text-warning hover:text-warning"
            >
              <RefreshCw />
              <span>{t("sidebar.workspaceMissing")}</span>
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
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
                className="text-subtle-foreground opacity-0 transition-opacity focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-40 group-hover:opacity-100"
              >
                <Plus className="size-3.5" />
              </Button>
              {canRemoveWorkspace(threads.length, hasArchivedThreads) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("sidebar.removeWorkspace")}
                  title={t("sidebar.removeWorkspace")}
                  onClick={onRemoveEmpty}
                  className="text-subtle-foreground opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      <CollapsibleContent className="flex flex-col gap-0.5 pl-5">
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
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() =>
                  setVisibleUnpinnedLimit(
                    (prev) => prev + SHOW_MORE_THREADS_STEP,
                  )
                }
                className="mt-0.5 h-7 w-full justify-start rounded-lg px-2 font-normal text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              >
                {t("sidebar.showMoreThreads", { count: remainingCount })}
              </Button>
            )}
          </>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
