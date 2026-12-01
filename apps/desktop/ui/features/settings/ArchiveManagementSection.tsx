/**
 * ZCode-aligned Settings -> Archive Management section.
 * Provides keyword search, updated/created sort, workspace filtering, collapsible workspace groups,
 * read-only thread opening, single/group restore, and impact-confirmed single/batch permanent deletion.
 */

import type { ArchivedThreadSort, Thread } from "@pamu/contracts";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, Search, Trash2, X } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { listArchivedThreads } from "@/agent/client";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  type BatchDeleteTarget,
  BatchThreadDeleteDialog,
} from "@/features/shell/BatchThreadDeleteDialog";
import { ThreadDeleteDialog } from "@/features/shell/ThreadDeleteDialog";
import { useUnsavedGuardStore } from "@/features/workspace-pane/files/unsavedGuardStore";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  useWorkspaces,
} from "@/features/workspaces/useWorkspaces";
import type { TranslationKey } from "@/lib/i18n";
import { useNavigationStore } from "@/state";
import { ArchiveGroupCard } from "./ArchiveGroupCard";
import {
  type ArchiveWorkspaceGroup,
  buildArchiveWorkspaceOptions,
  groupArchivedThreadsByWorkspace,
  resolveArchiveWorkspaceFilter,
} from "./archiveUtils";

interface ArchiveManagementSectionProps {
  /** Optional slot above the archived sessions header (reserved for Step 11 storage quota card). */
  headerSlot?: ReactNode;
}

const SORT_OPTIONS: readonly {
  value: ArchivedThreadSort;
  labelKey: TranslationKey;
}[] = [
  { value: "updatedAt", labelKey: "archive.sortUpdated" },
  { value: "createdAt", labelKey: "archive.sortCreated" },
];

// Renders the Archive Management panel inside SettingsView aligned with zcode-settings-archive-dark.png.
export function ArchiveManagementSection({
  headerSlot,
}: ArchiveManagementSectionProps) {
  const { t, i18n } = useTranslation();
  const sortLabelId = useId();
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const selectThread = useNavigationStore((state) => state.selectThread);
  const requestWorkspaceSwitch = useUnsavedGuardStore(
    (state) => state.requestWorkspaceSwitch,
  );

  const {
    workspaces,
    archivedThreads: allArchivedThreads,
    restoreWorkspaceThread,
    inspectThreadDeleteImpact,
    inspectBatchThreadDeleteImpact,
    deleteWorkspaceThread,
    deleteArchivedWorkspaceThreads,
  } = useWorkspaces();

  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ArchivedThreadSort>("updatedAt");
  const [workspaceFilter, setWorkspaceFilter] = useState<string>("all");
  const [busyRestoringGroup, setBusyRestoringGroup] = useState(false);
  const [pendingSingleDelete, setPendingSingleDelete] = useState<Thread | null>(
    null,
  );
  const [pendingBatchDelete, setPendingBatchDelete] =
    useState<BatchDeleteTarget | null>(null);

  const normalizedQuery = query.trim();
  const workspaceOptions = useMemo(
    () => buildArchiveWorkspaceOptions(workspaces, allArchivedThreads),
    [allArchivedThreads, workspaces],
  );
  const effectiveWorkspaceFilter = resolveArchiveWorkspaceFilter(
    workspaceFilter,
    workspaceOptions,
  );
  // Reset a stale workspace filter automatically when that workspace's last archived thread is restored or deleted.
  useEffect(() => {
    if (workspaceFilter !== effectiveWorkspaceFilter) {
      setWorkspaceFilter(effectiveWorkspaceFilter);
    }
  }, [effectiveWorkspaceFilter, workspaceFilter]);

  const selectedWorkspaceId =
    effectiveWorkspaceFilter === "all" ? null : effectiveWorkspaceFilter;

  const filteredQuery = useQuery({
    queryKey: [
      ...ARCHIVED_THREADS_QUERY_KEY,
      { workspaceId: selectedWorkspaceId, query: normalizedQuery, sort },
    ],
    queryFn: () =>
      listArchivedThreads({
        workspaceId: selectedWorkspaceId,
        query: normalizedQuery.length > 0 ? normalizedQuery : null,
        sort,
      }),
    staleTime: 10_000,
  });

  const filteredThreads = filteredQuery.data ?? [];
  const groups = useMemo(
    () => groupArchivedThreadsByWorkspace(workspaces, filteredThreads, sort),
    [filteredThreads, sort, workspaces],
  );

  const isFiltered = normalizedQuery.length > 0 || selectedWorkspaceId !== null;
  const activeSortOption =
    SORT_OPTIONS.find((item) => item.value === sort) ?? SORT_OPTIONS[0];
  const selectedWorkspaceOption = workspaceOptions.find(
    (option) => option.id === effectiveWorkspaceFilter,
  );

  // Opens an archived thread directly in the main workspace canvas, guarding cross-workspace switches with unsaved buffers.
  const handleOpenThread = useCallback(
    (thread: Thread) => {
      requestWorkspaceSwitch({
        fromWorkspaceId: activeWorkspaceId,
        toWorkspaceId: thread.workspaceId,
        onProceed: () => selectThread(thread.id, thread.workspaceId),
      });
    },
    [activeWorkspaceId, requestWorkspaceSwitch, selectThread],
  );

  // Restores one archived thread back into its workspace's active list.
  const handleRestoreThread = useCallback(
    async (thread: Thread) => {
      await restoreWorkspaceThread(thread.id);
    },
    [restoreWorkspaceThread],
  );

  // Restores every archived thread belonging to one workspace group.
  const handleRestoreGroup = useCallback(
    async (groupThreads: Thread[]) => {
      setBusyRestoringGroup(true);
      try {
        for (const thread of groupThreads) {
          await restoreWorkspaceThread(thread.id);
        }
      } finally {
        setBusyRestoringGroup(false);
      }
    },
    [restoreWorkspaceThread],
  );

  // Executes confirmed permanent deletion of one archived thread.
  const handleConfirmSingleDelete = useCallback(
    async (thread: Thread): Promise<boolean> => {
      const result = await deleteWorkspaceThread(thread);
      return result !== null;
    },
    [deleteWorkspaceThread],
  );

  // Executes confirmed permanent batch deletion of archived threads.
  const handleConfirmBatchDelete = useCallback(
    async (threadIds: string[]): Promise<boolean> => {
      const result = await deleteArchivedWorkspaceThreads(threadIds);
      return result !== null;
    },
    [deleteArchivedWorkspaceThreads],
  );

  // Opens batch delete confirmation for all currently visible archived threads.
  const handleRequestDeleteVisible = () => {
    if (filteredThreads.length === 0) return;
    setPendingBatchDelete({
      title: isFiltered
        ? t("archive.batchDeleteFilteredTarget", {
            count: filteredThreads.length,
          })
        : t("archive.batchDeleteAllTarget", {
            count: filteredThreads.length,
          }),
      threadIds: filteredThreads.map((thread) => thread.id),
    });
  };

  // Opens batch delete confirmation for every archived thread inside one workspace group.
  const handleRequestDeleteGroup = (group: ArchiveWorkspaceGroup) => {
    setPendingBatchDelete({
      title: t("archive.batchDeleteGroupTarget", {
        name: group.workspaceName,
        count: group.threads.length,
      }),
      threadIds: group.threads.map((thread) => thread.id),
    });
  };

  return (
    <div
      data-testid="archive-management"
      className="flex min-w-0 flex-col gap-6"
    >
      <div className="flex flex-col gap-1.5">
        <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
          {t("settings.archiveTitle")}
        </h1>
        <p className="text-ui-sm text-muted-foreground">
          {t("settings.archiveDescription")}
        </p>
      </div>

      {headerSlot}

      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-ui-lg font-medium text-foreground">
            {t("archive.sectionTitle")}
          </h2>

          <Button
            type="button"
            data-testid="archive-delete-all"
            variant="ghost"
            size="sm"
            disabled={
              busyRestoringGroup ||
              filteredQuery.isLoading ||
              filteredThreads.length === 0
            }
            onClick={handleRequestDeleteVisible}
            className="gap-1.5 rounded-lg border border-destructive bg-destructive-surface text-ui-control text-destructive-surface-foreground hover:bg-destructive hover:text-destructive-foreground"
          >
            <Trash2 className="size-3.5" />
            <span>
              {isFiltered
                ? t("archive.deleteFilteredAction")
                : t("archive.deleteAllAction")}
            </span>
          </Button>
        </div>

        <div
          data-testid="archive-filters"
          className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,13rem)]"
        >
          <div className="relative flex min-w-0 items-center sm:col-span-2 lg:col-span-1">
            <Search className="pointer-events-none absolute left-3 size-3.5 text-subtle-foreground" />
            <input
              type="text"
              data-testid="archive-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("archive.searchPlaceholder")}
              aria-label={t("archive.searchPlaceholder")}
              className="h-9 w-full min-w-0 rounded-lg border border-input-border bg-input pr-8 pl-9 text-ui-control text-foreground placeholder:text-subtle-foreground transition-colors hover:border-border-hover focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
            {query.length > 0 && (
              <button
                type="button"
                aria-label={t("sidebar.clearSearch")}
                onClick={() => setQuery("")}
                className="absolute right-2 inline-flex size-5 items-center justify-center rounded-sm text-subtle-foreground hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-3" />
              </button>
            )}
          </div>

          <div className="flex min-w-0 items-center gap-2">
            <span
              id={sortLabelId}
              className="shrink-0 text-ui-control text-muted-foreground"
            >
              {t("archive.sortLabel")}
            </span>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    data-testid="archive-sort"
                    aria-labelledby={sortLabelId}
                    className="inline-flex h-9 min-w-32 flex-1 items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 text-ui-control text-foreground transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                }
              >
                <span className="truncate">
                  {activeSortOption ? t(activeSortOption.labelKey) : ""}
                </span>
                <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                side="bottom"
                sideOffset={6}
                className="w-40 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground"
              >
                {SORT_OPTIONS.map((option) => (
                  <DropdownMenuItem
                    key={option.value}
                    data-testid={`archive-sort-${option.value}`}
                    onClick={() => setSort(option.value)}
                    className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-ui-control"
                  >
                    <span>{t(option.labelKey)}</span>
                    {option.value === sort && (
                      <Check className="size-3.5 shrink-0 text-foreground" />
                    )}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  data-testid="archive-workspace-filter"
                  aria-label={t("archive.workspaceFilterLabel")}
                  className="inline-flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 text-ui-control text-foreground transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              }
            >
              <span className="truncate">
                {selectedWorkspaceOption
                  ? selectedWorkspaceOption.name
                  : t("archive.allWorkspaces")}
              </span>
              <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              side="bottom"
              sideOffset={6}
              className="w-56 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground"
            >
              <DropdownMenuItem
                data-testid="archive-workspace-all"
                onClick={() => setWorkspaceFilter("all")}
                className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-ui-control"
              >
                <span>{t("archive.allWorkspaces")}</span>
                {effectiveWorkspaceFilter === "all" && (
                  <Check className="size-3.5 shrink-0 text-foreground" />
                )}
              </DropdownMenuItem>
              {workspaceOptions.map((option) => (
                <DropdownMenuItem
                  key={option.id}
                  data-testid={`archive-workspace-option-${option.id}`}
                  onClick={() => setWorkspaceFilter(option.id)}
                  className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-ui-control"
                >
                  <span className="min-w-0 truncate">{option.name}</span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    <span className="font-mono text-ui-xs tabular-nums text-muted-foreground">
                      {option.count}
                    </span>
                    {effectiveWorkspaceFilter === option.id && (
                      <Check className="size-3.5 shrink-0 text-foreground" />
                    )}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {filteredQuery.isError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-3 rounded-xl border border-destructive bg-destructive-surface px-4 py-3 text-ui-control text-destructive-surface-foreground"
          >
            <span>{t("archive.loadFailed")}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void filteredQuery.refetch()}
            >
              {t("archive.retry")}
            </Button>
          </div>
        ) : filteredQuery.isLoading ? (
          <div
            role="status"
            className="flex items-center justify-center gap-2 py-10 text-ui-control text-muted-foreground"
          >
            <Spinner className="size-4" />
            <span>{t("archive.loading")}</span>
          </div>
        ) : groups.length === 0 ? (
          <div className="rounded-xl border border-border-subtle bg-panel px-6 py-12 text-center">
            <p className="text-ui-base text-muted-foreground">
              {allArchivedThreads.length > 0
                ? t("archive.noMatches")
                : t("archive.empty")}
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {groups.map((group) => (
              <ArchiveGroupCard
                key={group.key}
                group={group}
                sort={sort}
                locale={i18n.language}
                busy={busyRestoringGroup}
                defaultOpen={groups.length === 1 || isFiltered}
                isFiltered={isFiltered}
                onOpenThread={handleOpenThread}
                onRestoreThread={handleRestoreThread}
                onRestoreGroup={handleRestoreGroup}
                onRequestDeleteThread={setPendingSingleDelete}
                onRequestDeleteGroup={handleRequestDeleteGroup}
              />
            ))}
          </div>
        )}
      </div>

      <ThreadDeleteDialog
        thread={pendingSingleDelete}
        onInspectImpact={inspectThreadDeleteImpact}
        onConfirmDelete={handleConfirmSingleDelete}
        onClose={() => setPendingSingleDelete(null)}
      />

      <BatchThreadDeleteDialog
        target={pendingBatchDelete}
        onInspectImpact={inspectBatchThreadDeleteImpact}
        onConfirmDelete={handleConfirmBatchDelete}
        onClose={() => setPendingBatchDelete(null)}
      />
    </div>
  );
}
