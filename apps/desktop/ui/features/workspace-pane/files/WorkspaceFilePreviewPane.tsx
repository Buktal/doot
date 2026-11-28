/**
 * Multi-tab workspace file preview and lazy CodeMirror 6 editor pane for the right sibling sheet.
 * Renders the horizontal multi-file tab strip, calm 40px header with tree-collapse toggle and edit controls,
 * capacity/save-error banners with traceable Doot Error IDs, read-only multi-type preview body, and
 * dynamically imported CodeMirror 6 editing surface.
 */
import { FileCode2, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import type { Workspace } from "@/agent/types";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useShellStore } from "@/features/shell/shellStore";
import { matchAppShortcut } from "@/lib/shortcuts";
import { useWorkspacePathActions } from "../useWorkspacePathActions";
import {
  getFileEditEligibility,
  type WorkspaceFileTabState,
} from "./fileEditorModel";
import {
  getWorkspaceFileEditorSlice,
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorStoreState,
} from "./fileEditorStore";
import {
  classifyWorkspaceFilePreview,
  splitBreadcrumbSegments,
} from "./filePreviewModel";
import { WorkspaceFileConflictBanner } from "./WorkspaceFileConflictBanner";
import { WorkspaceFileConflictDiffView } from "./WorkspaceFileConflictDiffView";
import {
  WorkspaceFileLimitNoticeBanner,
  WorkspaceFileSaveErrorBanner,
} from "./WorkspaceFileEditorBanners";
import { WorkspaceFilePathChangedBanner } from "./WorkspaceFilePathChangedBanner";
import { WorkspaceFilePreviewBody } from "./WorkspaceFilePreviewBody";
import { WorkspaceFilePreviewHeader } from "./WorkspaceFilePreviewHeader";
import { WorkspaceFileTabBar } from "./WorkspaceFileTabBar";

// CodeMirror 6 and `@codemirror/language-data` load strictly on demand in a dedicated Vite lazy chunk.
const LazyCodeMirrorEditor = lazy(() => import("./CodeMirrorEditor"));

export interface WorkspaceFilePreviewPaneProps {
  workspace: Workspace;
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  /** Optional Ticket #75 interception hook before closing an open (possibly dirty) file tab. */
  onRequestCloseTab?: (workspaceId: string, relativePath: string) => void;
  /** Optional Ticket #74 banner slot rendered above the active file preview/editor body. */
  statusBannerSlot?: ReactNode;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

// Renders the multi-tab file preview & lazy CodeMirror 6 editor workbench pane for one workspace.
export function WorkspaceFilePreviewPane({
  workspace,
  editorStore = useWorkspaceFileEditorStore,
  onRequestCloseTab,
  statusBannerSlot,
  onNotice,
  onError,
}: WorkspaceFilePreviewPaneProps) {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const fileTreeCollapsed = editorStore((state) => state.fileTreeCollapsed);
  const toggleFileTreeCollapsed = editorStore(
    (state) => state.toggleFileTreeCollapsed,
  );
  const byWorkspace = editorStore((state) => state.byWorkspace);
  const selectTab = editorStore((state) => state.selectTab);
  const closeTab = editorStore((state) => state.closeTab);
  const setTabViewMode = editorStore((state) => state.setTabViewMode);
  const toggleTabWrapLines = editorStore((state) => state.toggleTabWrapLines);
  const enterEditMode = editorStore((state) => state.enterEditMode);
  const updateDraftContent = editorStore((state) => state.updateDraftContent);
  const saveTab = editorStore((state) => state.saveTab);
  const discardTabChanges = editorStore((state) => state.discardTabChanges);
  const exitEditMode = editorStore((state) => state.exitEditMode);
  const dismissSaveError = editorStore((state) => state.dismissSaveError);
  const dismissNotice = editorStore((state) => state.dismissNotice);
  const refreshTabFromDisk = editorStore((state) => state.refreshTabFromDisk);
  const setTabShowingConflictDiff = editorStore(
    (state) => state.setTabShowingConflictDiff,
  );
  const resolveConflictWithDisk = editorStore(
    (state) => state.resolveConflictWithDisk,
  );
  const overwriteConflictWithDraft = editorStore(
    (state) => state.overwriteConflictWithDraft,
  );
  const recreateMissingFileFromDraft = editorStore(
    (state) => state.recreateMissingFileFromDraft,
  );

  const [copied, setCopied] = useState(false);
  const [imageDimensions, setImageDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const pathActions = useWorkspacePathActions({ workspace, onNotice, onError });

  const slice = getWorkspaceFileEditorSlice(byWorkspace, workspace.id);
  const activeTab: WorkspaceFileTabState | null =
    slice.tabs.find((tab) => tab.relativePath === slice.activeTabPath) ??
    slice.tabs[0] ??
    null;
  const activePath = activeTab?.relativePath ?? null;

  // Resets image natural dimensions whenever the active tab path changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: activePath intentionally clears stale image dimensions.
  useEffect(() => {
    setImageDimensions(null);
  }, [activePath]);

  const classified = useMemo(
    () =>
      activeTab?.preview
        ? classifyWorkspaceFilePreview(activeTab.preview)
        : null,
    [activeTab?.preview],
  );
  const segments = useMemo(
    () => (activePath ? splitBreadcrumbSegments(activePath) : []),
    [activePath],
  );
  const fileName = segments[segments.length - 1] ?? "";

  const eligibility = useMemo(
    () =>
      activeTab
        ? getFileEditEligibility(activeTab.preview, activeTab.viewMode)
        : ({ editable: false, reason: "no_preview" } as const),
    [activeTab],
  );

  // Saves the active edited file via the ordered per-file save queue and surfaces a brief confirmation notice.
  const handleSaveActive = useCallback(async () => {
    if (!activePath) return;
    const outcome = await saveTab(workspace.id, activePath);
    if (outcome.kind === "saved") {
      onNotice?.(t("files.savedNotice", { path: activePath }));
    }
  }, [activePath, onNotice, saveTab, t, workspace.id]);

  // Adopts the authoritative disk version for a conflicted active tab and surfaces a confirmation notice.
  const handleAdoptDiskActive = useCallback(async () => {
    if (!activePath) return;
    await resolveConflictWithDisk(workspace.id, activePath);
    onNotice?.(t("files.conflictAdoptedNotice", { path: activePath }));
  }, [activePath, onNotice, resolveConflictWithDisk, t, workspace.id]);

  // Explicitly force-overwrites disk with the user's unsaved edits for a conflicted active tab.
  const handleOverwriteDiskActive = useCallback(async () => {
    if (!activePath) return;
    const outcome = await overwriteConflictWithDraft(workspace.id, activePath);
    if (outcome.kind === "saved") {
      onNotice?.(t("files.conflictOverwrittenNotice", { path: activePath }));
    }
  }, [activePath, onNotice, overwriteConflictWithDraft, t, workspace.id]);

  // Recreates a missing file on disk at its original path using the preserved in-memory buffer.
  const handleRecreateMissingActive = useCallback(async () => {
    if (!activePath) return;
    const outcome = await recreateMissingFileFromDraft(
      workspace.id,
      activePath,
    );
    if (outcome.kind === "saved") {
      onNotice?.(t("files.savedNotice", { path: activePath }));
    }
  }, [activePath, onNotice, recreateMissingFileFromDraft, t, workspace.id]);

  // Handles pane-level IME-safe Mod+S when the active tab is in edit mode (even if focus is on header buttons).
  const handlePaneKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (activeTab?.mode !== "edit") return;
      if (matchAppShortcut(event.nativeEvent, platform) === "save-file") {
        event.preventDefault();
        event.stopPropagation();
        void handleSaveActive();
      }
    },
    [activeTab?.mode, handleSaveActive, platform],
  );

  // Delegates tab close requests to Ticket #75's confirmation hook when provided, otherwise closes directly.
  const handleCloseTab = useCallback(
    (relativePath: string) => {
      if (onRequestCloseTab) {
        onRequestCloseTab(workspace.id, relativePath);
        return;
      }
      closeTab(workspace.id, relativePath);
    },
    [closeTab, onRequestCloseTab, workspace.id],
  );

  // Copies text/code preview content to the clipboard with brief visual confirmation.
  const handleCopyContent = useCallback(async () => {
    if (!classified) return;
    if (
      classified.kind !== "code" &&
      classified.kind !== "markdown" &&
      classified.kind !== "svg"
    ) {
      return;
    }
    try {
      await navigator.clipboard.writeText(classified.content);
      setCopied(true);
      onNotice?.(t("files.copiedContent"));
      window.setTimeout(() => setCopied(false), 1_500);
    } catch {
      onError?.(t("files.copyFailed"));
    }
  }, [classified, onError, onNotice, t]);

  // Opens the active file in the OS default external application through the host path boundary.
  const handleOpenExternal = useCallback(
    () => pathActions.openPathExternal(activePath),
    [activePath, pathActions],
  );

  // Reveals the active file in the OS file manager through the host path boundary.
  const handleRevealInFileManager = useCallback(
    () => pathActions.revealPathInFileManager(activePath),
    [activePath, pathActions],
  );

  const limitNoticeBanner = slice.notice ? (
    <WorkspaceFileLimitNoticeBanner
      notice={slice.notice}
      onDismiss={() => dismissNotice(workspace.id)}
    />
  ) : null;

  if (!activeTab || !activePath) {
    return (
      <section
        data-testid="workspace-file-preview-empty"
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
      >
        <header className="flex h-10 shrink-0 items-center border-b border-border-subtle px-2.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="workspace-files-toggle-tree"
                  aria-label={
                    fileTreeCollapsed
                      ? t("files.expandFileTree")
                      : t("files.collapseFileTree")
                  }
                  aria-pressed={fileTreeCollapsed}
                  onClick={toggleFileTreeCollapsed}
                  className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                />
              }
            >
              {fileTreeCollapsed ? (
                <PanelLeftOpen className="size-3.5" />
              ) : (
                <PanelLeftClose className="size-3.5" />
              )}
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">
                {fileTreeCollapsed
                  ? t("files.expandFileTree")
                  : t("files.collapseFileTree")}
              </span>
            </TooltipContent>
          </Tooltip>
        </header>
        {limitNoticeBanner}
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-muted-foreground">
            <FileCode2 className="size-4" />
          </div>
          <p className="text-ui-control font-medium text-foreground">
            {t("files.previewEmptyTitle")}
          </p>
          <p className="max-w-64 text-ui-sm text-muted-foreground">
            {t("files.previewEmptyDescription")}
          </p>
        </div>
      </section>
    );
  }

  const supportsModeToggle =
    classified?.kind === "markdown" ||
    (classified?.kind === "svg" && classified.safeDataUrl !== null);
  const showingCodeView =
    classified?.kind === "code" ||
    ((classified?.kind === "markdown" || classified?.kind === "svg") &&
      activeTab.viewMode === "source");
  const canCopyContent =
    classified?.kind === "code" ||
    classified?.kind === "markdown" ||
    classified?.kind === "svg";
  const overEditLimitReadOnly =
    !eligibility.editable && eligibility.reason === "exceeds_edit_limit";

  const canEditActive =
    eligibility.editable && activeTab.missingOnDisk === null;
  const showingConflictDiff = Boolean(
    activeTab.conflict?.showingDiff && activeTab.draftContent !== null,
  );

  return (
    <section
      data-testid="workspace-file-preview"
      aria-label={t("files.previewAriaLabel", { path: activePath })}
      onKeyDown={handlePaneKeyDown}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <WorkspaceFileTabBar
        tabs={slice.tabs}
        activeTabPath={activePath}
        onSelectTab={(path) => selectTab(workspace.id, path)}
        onCloseTab={handleCloseTab}
      />

      <WorkspaceFilePreviewHeader
        fileName={fileName}
        segments={segments}
        fileTreeCollapsed={fileTreeCollapsed}
        onToggleFileTree={toggleFileTreeCollapsed}
        mode={activeTab.mode}
        canEdit={canEditActive}
        overEditLimitReadOnly={overEditLimitReadOnly}
        dirty={activeTab.dirty}
        saving={activeTab.saving}
        highLineMode={Boolean(
          classified?.kind === "code" && classified.highLineMode,
        )}
        supportsModeToggle={supportsModeToggle && !activeTab.missingOnDisk}
        viewMode={activeTab.viewMode}
        showingCodeView={showingCodeView && !activeTab.missingOnDisk}
        wrapLines={activeTab.wrapLines}
        canCopyContent={canCopyContent && !activeTab.missingOnDisk}
        copied={copied}
        platform={platform}
        onViewModeChange={(mode) =>
          setTabViewMode(workspace.id, activePath, mode)
        }
        onEnterEdit={() => {
          enterEditMode(workspace.id, activePath);
        }}
        onSave={() => void handleSaveActive()}
        onDiscard={() => discardTabChanges(workspace.id, activePath)}
        onExitEdit={() => {
          exitEditMode(workspace.id, activePath);
        }}
        onToggleWrapLines={() => toggleTabWrapLines(workspace.id, activePath)}
        onCopyContent={() => void handleCopyContent()}
        onRevealInFileManager={handleRevealInFileManager}
        onOpenExternal={handleOpenExternal}
      />

      {limitNoticeBanner}

      {activeTab.saveError && (
        <WorkspaceFileSaveErrorBanner
          error={activeTab.saveError}
          saving={activeTab.saving}
          onRetry={() => void handleSaveActive()}
          onDismiss={() => dismissSaveError(workspace.id, activePath)}
        />
      )}

      {activeTab.conflict && (
        <WorkspaceFileConflictBanner
          conflict={activeTab.conflict}
          saving={activeTab.saving}
          onToggleDiff={() =>
            setTabShowingConflictDiff(
              workspace.id,
              activePath,
              !activeTab.conflict?.showingDiff,
            )
          }
          onAdoptDisk={() => void handleAdoptDiskActive()}
          onOverwriteDisk={() => void handleOverwriteDiskActive()}
        />
      )}

      {activeTab.dirty && activeTab.missingOnDisk && (
        <WorkspaceFilePathChangedBanner
          pathChange={activeTab.missingOnDisk}
          saving={activeTab.saving}
          onSaveToOriginalPath={() => void handleRecreateMissingActive()}
          onDiscard={() => discardTabChanges(workspace.id, activePath)}
        />
      )}

      {statusBannerSlot}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {showingConflictDiff &&
        activeTab.conflict &&
        activeTab.draftContent !== null ? (
          <WorkspaceFileConflictDiffView
            relativePath={activePath}
            conflict={activeTab.conflict}
            draftContent={activeTab.draftContent}
            baseHasUtf8Bom={activeTab.hasUtf8Bom}
            baseLineEnding={activeTab.lineEnding}
            wrapLines={activeTab.wrapLines}
            onCloseDiff={() =>
              setTabShowingConflictDiff(workspace.id, activePath, false)
            }
          />
        ) : activeTab.mode === "edit" && activeTab.draftContent !== null ? (
          <Suspense
            fallback={
              <div
                data-testid="workspace-file-editor-loading"
                className="flex min-h-0 flex-1 items-center justify-center gap-2 text-ui-sm text-muted-foreground"
              >
                <Spinner className="size-4" />
                <span>{t("files.loadingEditor")}</span>
              </div>
            }
          >
            <LazyCodeMirrorEditor
              workspaceId={workspace.id}
              relativePath={activePath}
              fileName={fileName}
              value={activeTab.draftContent}
              lineEnding={activeTab.lineEnding}
              wrapLines={activeTab.wrapLines}
              resetNonce={activeTab.editorResetNonce}
              platform={platform}
              onDraftChange={(nextValue) =>
                updateDraftContent(workspace.id, activePath, nextValue)
              }
              onSave={() => void handleSaveActive()}
            />
          </Suspense>
        ) : (
          <WorkspaceFilePreviewBody
            fileName={fileName}
            loading={activeTab.loading}
            error={activeTab.previewError}
            missingOnDisk={activeTab.missingOnDisk}
            classified={classified}
            viewMode={activeTab.viewMode}
            wrapLines={activeTab.wrapLines}
            imageDimensions={imageDimensions}
            onImageDimensionsChange={setImageDimensions}
            onRevealInFileManager={handleRevealInFileManager}
            onOpenExternal={handleOpenExternal}
            onRetryMissing={() =>
              void refreshTabFromDisk(workspace.id, activePath, {
                silent: false,
              })
            }
            onCloseTab={() => handleCloseTab(activePath)}
          />
        )}
      </div>
    </section>
  );
}
