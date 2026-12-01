/**
 * Multi-tab workspace file preview and lazy CodeMirror 6 editor pane for the right sibling sheet.
 * Renders the horizontal multi-file tab strip, calm 40px header with tree-collapse toggle and edit controls,
 * capacity/save-error/conflict/path-changed banners, read-only multi-type preview body, and
 * dynamically imported CodeMirror 6 editing surface.
 */

import type { HostPlatform, Workspace } from "@pamu/contracts";
import { FileCode2 } from "lucide-react";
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
import { Spinner } from "@/components/ui/spinner";
import { matchAppShortcut } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import { useWorkspacePathActions } from "../useWorkspacePathActions";
import { FileTreeToggleButton } from "./FileTreeToggleButton";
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
  type ClassifiedFilePreview,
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
  /** Optional interception hook before closing an open (possibly dirty) file tab. */
  onRequestCloseTab?: (workspaceId: string, relativePath: string) => void;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

// Renders the empty state when no file tabs are open in the active workspace.
function EmptyFilePreviewPane({
  fileTreeCollapsed,
  onToggleFileTree,
  limitNoticeBanner,
}: {
  fileTreeCollapsed: boolean;
  onToggleFileTree: () => void;
  limitNoticeBanner: ReactNode;
}) {
  const { t } = useTranslation();

  return (
    <section
      data-testid="workspace-file-preview-empty"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <header className="flex h-10 shrink-0 items-center border-b border-border-subtle px-2.5">
        <FileTreeToggleButton
          collapsed={fileTreeCollapsed}
          onToggle={onToggleFileTree}
        />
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

// Renders the active tab's save-error, conflict, or path-changed banner from its discriminated `editState`.
function ActiveFileStatusBanners({
  activeTab,
  onRetrySave,
  onDismissSaveError,
  onToggleConflictDiff,
  onAdoptDisk,
  onOverwriteDisk,
  onRecreateMissing,
  onDiscard,
}: {
  activeTab: WorkspaceFileTabState;
  onRetrySave: () => void;
  onDismissSaveError: () => void;
  onToggleConflictDiff: () => void;
  onAdoptDisk: () => void;
  onOverwriteDisk: () => void;
  onRecreateMissing: () => void;
  onDiscard: () => void;
}) {
  const { editState } = activeTab;
  switch (editState.kind) {
    case "save_error":
      return (
        <WorkspaceFileSaveErrorBanner
          error={editState.error}
          saving={false}
          onRetry={onRetrySave}
          onDismiss={onDismissSaveError}
        />
      );
    case "conflict":
      return (
        <>
          {editState.saveError && (
            <WorkspaceFileSaveErrorBanner
              error={editState.saveError}
              saving={editState.saving}
              onRetry={onOverwriteDisk}
              onDismiss={onDismissSaveError}
            />
          )}
          <WorkspaceFileConflictBanner
            conflict={editState.conflict}
            saving={editState.saving}
            onToggleDiff={onToggleConflictDiff}
            onAdoptDisk={onAdoptDisk}
            onOverwriteDisk={onOverwriteDisk}
          />
        </>
      );
    case "missing":
      if (!editState.dirty) return null;
      return (
        <>
          {editState.saveError && (
            <WorkspaceFileSaveErrorBanner
              error={editState.saveError}
              saving={editState.saving}
              onRetry={onRecreateMissing}
              onDismiss={onDismissSaveError}
            />
          )}
          <WorkspaceFilePathChangedBanner
            pathChange={editState.pathChange}
            saving={editState.saving}
            onSaveToOriginalPath={onRecreateMissing}
            onDiscard={onDiscard}
          />
        </>
      );
    case "clean":
    case "dirty":
      return null;
  }
}

// Routes the active tab body between inline conflict diff, lazy CodeMirror 6 editor, and read-only preview.
function ActiveFilePreviewContent({
  workspaceId,
  activePath,
  fileName,
  activeTab,
  classified,
  overEditLimitReadOnly,
  platform,
  imageDimensions,
  onImageDimensionsChange,
  onCloseConflictDiff,
  onDraftChange,
  onSave,
  onRevealInFileManager,
  onOpenExternal,
  onRetryMissing,
  onCloseTab,
}: {
  workspaceId: string;
  activePath: string;
  fileName: string;
  activeTab: WorkspaceFileTabState;
  classified: ClassifiedFilePreview | null;
  overEditLimitReadOnly: boolean;
  platform: HostPlatform;
  imageDimensions: { width: number; height: number } | null;
  onImageDimensionsChange: (dims: { width: number; height: number }) => void;
  onCloseConflictDiff: () => void;
  onDraftChange: (nextValue: string) => boolean;
  onSave: () => void;
  onRevealInFileManager: () => void;
  onOpenExternal: () => void;
  onRetryMissing: () => void;
  onCloseTab: () => void;
}) {
  const { t } = useTranslation();
  const activeConflict =
    activeTab.editState.kind === "conflict"
      ? activeTab.editState.conflict
      : null;
  const activeMissing =
    activeTab.editState.kind === "missing"
      ? activeTab.editState.pathChange
      : null;
  const showingConflictDiff = Boolean(
    activeConflict?.showingDiff && activeTab.draftContent !== null,
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {showingConflictDiff &&
      activeConflict &&
      activeTab.draftContent !== null ? (
        <WorkspaceFileConflictDiffView
          relativePath={activePath}
          conflict={activeConflict}
          draftContent={activeTab.draftContent}
          baseHasUtf8Bom={activeTab.hasUtf8Bom}
          baseLineEnding={activeTab.lineEnding}
          wrapLines={activeTab.wrapLines}
          onCloseDiff={onCloseConflictDiff}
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
            workspaceId={workspaceId}
            relativePath={activePath}
            fileName={fileName}
            value={activeTab.draftContent}
            lineEnding={activeTab.lineEnding}
            wrapLines={activeTab.wrapLines}
            resetNonce={activeTab.editorResetNonce}
            platform={platform}
            onDraftChange={onDraftChange}
            onSave={onSave}
          />
        </Suspense>
      ) : (
        <WorkspaceFilePreviewBody
          fileName={fileName}
          loading={activeTab.loading}
          error={activeTab.previewError}
          missingOnDisk={activeMissing}
          overEditLimitReadOnly={overEditLimitReadOnly}
          classified={classified}
          viewMode={activeTab.viewMode}
          wrapLines={activeTab.wrapLines}
          imageDimensions={imageDimensions}
          onImageDimensionsChange={onImageDimensionsChange}
          onRevealInFileManager={onRevealInFileManager}
          onOpenExternal={onOpenExternal}
          onRetryMissing={onRetryMissing}
          onCloseTab={onCloseTab}
        />
      )}
    </div>
  );
}

// Encapsulates active-tab save, conflict resolution, copy, close, and keyboard handlers for `WorkspaceFilePreviewPane`.
function useFilePreviewPaneHandlers(params: {
  workspace: Workspace;
  editorStore: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  activePath: string | null;
  activeMode: WorkspaceFileTabState["mode"] | null;
  classified: ClassifiedFilePreview | null;
  platform: HostPlatform;
  onRequestCloseTab?: (workspaceId: string, relativePath: string) => void;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}) {
  const {
    workspace,
    editorStore,
    activePath,
    activeMode,
    classified,
    platform,
    onRequestCloseTab,
    onNotice,
    onError,
  } = params;
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const pathActions = useWorkspacePathActions({ workspace, onNotice, onError });

  const handleSaveActive = useCallback(async () => {
    if (!activePath) return;
    const outcome = await editorStore
      .getState()
      .saveTab(workspace.id, activePath);
    if (outcome.kind === "saved") {
      onNotice?.(t("files.savedNotice", { path: activePath }));
    }
  }, [activePath, editorStore, onNotice, t, workspace.id]);

  const handleAdoptDiskActive = useCallback(async () => {
    if (!activePath) return;
    await editorStore
      .getState()
      .resolveConflictWithDisk(workspace.id, activePath);
    onNotice?.(t("files.conflictAdoptedNotice", { path: activePath }));
  }, [activePath, editorStore, onNotice, t, workspace.id]);

  const handleOverwriteDiskActive = useCallback(async () => {
    if (!activePath) return;
    const outcome = await editorStore
      .getState()
      .overwriteConflictWithDraft(workspace.id, activePath);
    if (outcome.kind === "saved") {
      onNotice?.(t("files.conflictOverwrittenNotice", { path: activePath }));
    }
  }, [activePath, editorStore, onNotice, t, workspace.id]);

  const handleRecreateMissingActive = useCallback(async () => {
    if (!activePath) return;
    const outcome = await editorStore
      .getState()
      .recreateMissingFileFromDraft(workspace.id, activePath);
    if (outcome.kind === "saved") {
      onNotice?.(t("files.savedNotice", { path: activePath }));
    }
  }, [activePath, editorStore, onNotice, t, workspace.id]);

  const handlePaneKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (activeMode !== "edit") return;
      if (matchAppShortcut(event.nativeEvent, platform) === "save-file") {
        event.preventDefault();
        event.stopPropagation();
        void handleSaveActive();
      }
    },
    [activeMode, handleSaveActive, platform],
  );

  const handleCloseTab = useCallback(
    (relativePath: string) => {
      if (onRequestCloseTab) {
        onRequestCloseTab(workspace.id, relativePath);
        return;
      }
      editorStore.getState().closeTab(workspace.id, relativePath);
    },
    [editorStore, onRequestCloseTab, workspace.id],
  );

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

  return {
    copied,
    handleSaveActive,
    handleAdoptDiskActive,
    handleOverwriteDiskActive,
    handleRecreateMissingActive,
    handlePaneKeyDown,
    handleCloseTab,
    handleCopyContent,
    handleOpenExternal: useCallback(
      () => pathActions.openPathExternal(activePath),
      [activePath, pathActions],
    ),
    handleRevealInFileManager: useCallback(
      () => pathActions.revealPathInFileManager(activePath),
      [activePath, pathActions],
    ),
  };
}

// Renders the multi-tab file preview & lazy CodeMirror 6 editor workbench pane for one workspace.
export function WorkspaceFilePreviewPane({
  workspace,
  editorStore = useWorkspaceFileEditorStore,
  onRequestCloseTab,
  onNotice,
  onError,
}: WorkspaceFilePreviewPaneProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const fileTreeCollapsed = editorStore((state) => state.fileTreeCollapsed);
  const byWorkspace = editorStore((state) => state.byWorkspace);
  const [imageDimensions, setImageDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);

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

  const handlers = useFilePreviewPaneHandlers({
    workspace,
    editorStore,
    activePath,
    activeMode: activeTab?.mode ?? null,
    classified,
    platform,
    onRequestCloseTab,
    onNotice,
    onError,
  });
  const actions = editorStore.getState();

  const limitNoticeBanner = slice.notice ? (
    <WorkspaceFileLimitNoticeBanner
      notice={slice.notice}
      onDismiss={() => actions.dismissNotice(workspace.id)}
    />
  ) : null;

  if (!activeTab || !activePath) {
    return (
      <EmptyFilePreviewPane
        fileTreeCollapsed={fileTreeCollapsed}
        onToggleFileTree={actions.toggleFileTreeCollapsed}
        limitNoticeBanner={limitNoticeBanner}
      />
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
  const isMissingOnDisk = activeTab.editState.kind === "missing";
  const overEditLimitReadOnly =
    !eligibility.editable && eligibility.reason === "exceeds_edit_limit";

  return (
    <section
      data-testid="workspace-file-preview"
      aria-label={t("files.previewAriaLabel", { path: activePath })}
      onKeyDown={handlers.handlePaneKeyDown}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <WorkspaceFileTabBar
        tabs={slice.tabs}
        activeTabPath={activePath}
        onSelectTab={(path) => actions.selectTab(workspace.id, path)}
        onCloseTab={handlers.handleCloseTab}
      />

      <WorkspaceFilePreviewHeader
        fileName={fileName}
        segments={segments}
        fileTreeCollapsed={fileTreeCollapsed}
        onToggleFileTree={actions.toggleFileTreeCollapsed}
        mode={activeTab.mode}
        canEdit={eligibility.editable && !isMissingOnDisk}
        overEditLimitReadOnly={overEditLimitReadOnly}
        dirty={activeTab.dirty}
        saving={activeTab.saving}
        highLineMode={Boolean(
          classified?.kind === "code" && classified.highLineMode,
        )}
        supportsModeToggle={supportsModeToggle && !isMissingOnDisk}
        viewMode={activeTab.viewMode}
        showingCodeView={showingCodeView && !isMissingOnDisk}
        wrapLines={activeTab.wrapLines}
        canCopyContent={canCopyContent && !isMissingOnDisk}
        copied={handlers.copied}
        platform={platform}
        onViewModeChange={(mode) =>
          actions.setTabViewMode(workspace.id, activePath, mode)
        }
        onEnterEdit={() => {
          actions.enterEditMode(workspace.id, activePath);
        }}
        onSave={() => void handlers.handleSaveActive()}
        onDiscard={() =>
          void actions.discardTabChanges(workspace.id, activePath)
        }
        onExitEdit={() => {
          actions.exitEditMode(workspace.id, activePath);
        }}
        onToggleWrapLines={() =>
          actions.toggleTabWrapLines(workspace.id, activePath)
        }
        onCopyContent={() => void handlers.handleCopyContent()}
        onRevealInFileManager={handlers.handleRevealInFileManager}
        onOpenExternal={handlers.handleOpenExternal}
      />

      {limitNoticeBanner}

      <ActiveFileStatusBanners
        activeTab={activeTab}
        onRetrySave={() => void handlers.handleSaveActive()}
        onDismissSaveError={() =>
          actions.dismissSaveError(workspace.id, activePath)
        }
        onToggleConflictDiff={() =>
          actions.setTabShowingConflictDiff(
            workspace.id,
            activePath,
            activeTab.editState.kind === "conflict"
              ? !activeTab.editState.conflict.showingDiff
              : false,
          )
        }
        onAdoptDisk={() => void handlers.handleAdoptDiskActive()}
        onOverwriteDisk={() => void handlers.handleOverwriteDiskActive()}
        onRecreateMissing={() => void handlers.handleRecreateMissingActive()}
        onDiscard={() =>
          void actions.discardTabChanges(workspace.id, activePath)
        }
      />

      <ActiveFilePreviewContent
        workspaceId={workspace.id}
        activePath={activePath}
        fileName={fileName}
        activeTab={activeTab}
        classified={classified}
        overEditLimitReadOnly={overEditLimitReadOnly}
        platform={platform}
        imageDimensions={imageDimensions}
        onImageDimensionsChange={setImageDimensions}
        onCloseConflictDiff={() =>
          actions.setTabShowingConflictDiff(workspace.id, activePath, false)
        }
        onDraftChange={(nextValue) =>
          actions.updateDraftContent(workspace.id, activePath, nextValue)
        }
        onSave={() => void handlers.handleSaveActive()}
        onRevealInFileManager={handlers.handleRevealInFileManager}
        onOpenExternal={handlers.handleOpenExternal}
        onRetryMissing={() =>
          void actions.refreshTabFromDisk(workspace.id, activePath, {
            silent: false,
          })
        }
        onCloseTab={() => handlers.handleCloseTab(activePath)}
      />
    </section>
  );
}
