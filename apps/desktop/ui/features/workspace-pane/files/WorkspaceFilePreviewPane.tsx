/**
 * Multi-type read-only file preview pane for the right workspace sheet.
 * Coordinates preview loading, clipboard copy, host open/reveal actions, and delegates
 * header controls and multi-type body rendering to dedicated subcomponents.
 */
import { FileCode2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import type { Workspace } from "@/agent/types";
import { useWorkspacePathActions } from "../useWorkspacePathActions";
import {
  classifyWorkspaceFilePreview,
  splitBreadcrumbSegments,
} from "./filePreviewModel";
import { createWorkspaceFilePreviewStore } from "./filePreviewStore";
import { WorkspaceFilePreviewBody } from "./WorkspaceFilePreviewBody";
import { WorkspaceFilePreviewHeader } from "./WorkspaceFilePreviewHeader";

export interface WorkspaceFilePreviewPaneProps {
  workspace: Workspace;
  relativePath: string | null;
  refreshNonce: number;
  onClosePreview?: () => void;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

// Renders the read-only preview pane for the currently selected workspace file.
export function WorkspaceFilePreviewPane({
  workspace,
  relativePath,
  refreshNonce,
  onClosePreview,
  onNotice,
  onError,
}: WorkspaceFilePreviewPaneProps) {
  const { t } = useTranslation();
  const previewStore = useMemo(() => createWorkspaceFilePreviewStore(), []);
  const preview = useStore(previewStore, (state) => state.preview);
  const loading = useStore(previewStore, (state) => state.loading);
  const error = useStore(previewStore, (state) => state.error);
  const viewMode = useStore(previewStore, (state) => state.viewMode);
  const setViewMode = useStore(previewStore, (state) => state.setViewMode);
  const [wrapLines, setWrapLines] = useState(false);
  const [copied, setCopied] = useState(false);
  const [imageDimensions, setImageDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const pathActions = useWorkspacePathActions({ workspace, onNotice, onError });

  // Loads the 8 MiB hard-bounded file preview whenever workspace, path, or refreshNonce changes.
  useEffect(() => {
    setImageDimensions(null);
    void previewStore.getState().loadPreview({
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      relativePath,
      refreshNonce,
    });
    return () => {
      previewStore.getState().cancelInFlight();
    };
  }, [previewStore, refreshNonce, relativePath, workspace.id, workspace.path]);

  const classified = useMemo(
    () => (preview ? classifyWorkspaceFilePreview(preview) : null),
    [preview],
  );
  const segments = useMemo(
    () => (relativePath ? splitBreadcrumbSegments(relativePath) : []),
    [relativePath],
  );
  const fileName = segments[segments.length - 1] ?? "";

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

  // Opens the current file in the OS default external application through the host path boundary.
  const handleOpenExternal = useCallback(
    () => pathActions.openPathExternal(relativePath),
    [pathActions, relativePath],
  );

  // Reveals the current file in the OS file manager through the host path boundary.
  const handleRevealInFileManager = useCallback(
    () => pathActions.revealPathInFileManager(relativePath),
    [pathActions, relativePath],
  );

  if (!relativePath) {
    return (
      <div
        data-testid="workspace-file-preview-empty"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
      >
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
    );
  }

  const supportsModeToggle =
    classified?.kind === "markdown" ||
    (classified?.kind === "svg" && classified.safeDataUrl !== null);
  const showingCodeView =
    classified?.kind === "code" ||
    ((classified?.kind === "markdown" || classified?.kind === "svg") &&
      viewMode === "source");
  const canCopyContent =
    classified?.kind === "code" ||
    classified?.kind === "markdown" ||
    classified?.kind === "svg";

  return (
    <section
      data-testid="workspace-file-preview"
      aria-label={t("files.previewAriaLabel", { path: relativePath })}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <WorkspaceFilePreviewHeader
        fileName={fileName}
        segments={segments}
        highLineMode={Boolean(
          classified?.kind === "code" && classified.highLineMode,
        )}
        supportsModeToggle={supportsModeToggle}
        viewMode={viewMode}
        showingCodeView={showingCodeView}
        wrapLines={wrapLines}
        canCopyContent={canCopyContent}
        copied={copied}
        onViewModeChange={setViewMode}
        onToggleWrapLines={() => setWrapLines((prev) => !prev)}
        onCopyContent={() => void handleCopyContent()}
        onRevealInFileManager={handleRevealInFileManager}
        onOpenExternal={handleOpenExternal}
        onClosePreview={onClosePreview}
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <WorkspaceFilePreviewBody
          fileName={fileName}
          loading={loading}
          error={error}
          classified={classified}
          viewMode={viewMode}
          wrapLines={wrapLines}
          imageDimensions={imageDimensions}
          onImageDimensionsChange={setImageDimensions}
          onRevealInFileManager={handleRevealInFileManager}
          onOpenExternal={handleOpenExternal}
        />
      </div>
    </section>
  );
}
