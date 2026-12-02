/**
 * Complete Files workbench view mounted in the right sibling sheet's `filesSlot`.
 * Combines workspace path search, virtualized collapsible lazy file tree with unsaved indicators,
 * expanded-directory watching, and persistent per-workspace multi-tab preview & CodeMirror 6 editing.
 */

import type { Workspace, WorkspaceDirectoryEntry } from "@pamu/contracts";
import { FolderOpen, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { insertWorkspaceReferenceIntoActiveComposer } from "@/features/composer";
import type { GitFileStatusKind } from "@/features/workspaces";
import { cn } from "@/lib/utils";
import { useNoticeStore } from "@/state";
import {
  getWorkspaceFileEditorSlice,
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorStoreState,
} from "./file-editor/fileEditorStore";
import { WorkspaceFilePreviewPane } from "./file-preview/WorkspaceFilePreviewPane";
import {
  fileTreeRevealStore,
  useFileTreeRevealStore,
} from "./file-tree/fileTreeRevealStore";
import { useWorkspaceFileTree } from "./file-tree/useWorkspaceFileTree";
import { WorkspaceFileSearchBar } from "./file-tree/WorkspaceFileSearchBar";
import { WorkspaceFileTree } from "./file-tree/WorkspaceFileTree";
import { useWideSplitPane } from "./useWideSplitPane";
import { useWorkspacePathActions } from "./useWorkspacePathActions";

export interface WorkspaceFilesPaneProps {
  workspace: Workspace | null;
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  gitStatusByPath?: ReadonlyMap<string, GitFileStatusKind>;
  /** Optional interception hook before closing an open (possibly dirty) file tab. */
  onRequestCloseTab?: (workspaceId: string, relativePath: string) => void;
}

// Mounts the workspace file explorer + multi-tab preview/editor split inside the right sibling workspace sheet.
export function WorkspaceFilesPane({
  workspace,
  editorStore = useWorkspaceFileEditorStore,
  gitStatusByPath,
  onRequestCloseTab,
}: WorkspaceFilesPaneProps) {
  const { t } = useTranslation();
  const setNoticeMessage = useNoticeStore((state) => state.setNoticeMessage);
  const setErrorMessage = useNoticeStore((state) => state.setErrorMessage);

  const fileTreeCollapsed = editorStore((state) => state.fileTreeCollapsed);
  const byWorkspace = editorStore((state) => state.byWorkspace);
  const openFileTab = editorStore((state) => state.openFileTab);
  const setWorkspaceMetadata = editorStore(
    (state) => state.setWorkspaceMetadata,
  );

  const { containerRef, isWideLayout } = useWideSplitPane();
  const pathActions = useWorkspacePathActions({
    workspace,
    onNotice: setNoticeMessage,
    onError: setErrorMessage,
  });

  const editorSlice = getWorkspaceFileEditorSlice(
    byWorkspace,
    workspace?.id ?? null,
  );
  const hasOpenTabs = editorSlice.tabs.length > 0;
  const dirtyPaths = useMemo(() => {
    const set = new Set<string>();
    for (const tab of editorSlice.tabs) {
      if (tab.dirty) set.add(tab.relativePath);
    }
    return set;
  }, [editorSlice.tabs]);

  // Keeps workspace display metadata synced inside the editor store for error sanitization and exit summaries.
  useEffect(() => {
    if (!workspace) return;
    setWorkspaceMetadata(workspace.id, {
      name: workspace.name,
      path: workspace.path,
    });
  }, [setWorkspaceMetadata, workspace]);

  // Opens or focuses a clicked file inside the persistent per-workspace multi-file tab store.
  const handleSelectFile = useCallback(
    (relativePath: string) => {
      if (!workspace) return;
      void openFileTab({
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        workspacePath: workspace.path,
        relativePath,
      });
    },
    [openFileTab, workspace],
  );

  const tree = useWorkspaceFileTree({
    workspace,
    editorStore,
    onSelectFile: handleSelectFile,
  });

  const pendingFileReveal = useFileTreeRevealStore(
    (state) => state.pendingReveal,
  );

  // Consumes cross-pane "Reveal in File Tree" requests triggered from the Changes tab.
  useEffect(() => {
    if (!workspace || !pendingFileReveal) return;
    if (pendingFileReveal.workspaceId !== workspace.id) return;
    fileTreeRevealStore.getState().clearPendingReveal(pendingFileReveal.nonce);
    const leafName =
      pendingFileReveal.path.split("/").pop() ?? pendingFileReveal.path;
    void tree.revealMatch({
      relativePath: pendingFileReveal.path,
      label: leafName,
      kind: "file",
    });
  }, [pendingFileReveal, tree.revealMatch, workspace]);

  // Copies a POSIX workspace-relative path from the tree context menu.
  const handleCopyRelativePath = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.copyRelativePath(entry.relativePath),
    [pathActions],
  );

  // Copies the workspace entry's native absolute path from the tree context menu.
  const handleCopyAbsolutePath = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.copyAbsolutePath(entry.relativePath),
    [pathActions],
  );

  // Reveals a file or folder in the OS file manager through the host boundary command.
  const handleRevealInFileManager = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.revealPathInFileManager(entry.relativePath),
    [pathActions],
  );

  // Opens a file or folder with the OS default application through the host boundary command.
  const handleOpenExternal = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.openPathExternal(entry.relativePath),
    [pathActions],
  );

  // Inserts a structured `@` workspace reference into whichever Lexical composer is active.
  const handleInsertMention = useCallback(
    (entry: WorkspaceDirectoryEntry) => {
      const inserted = insertWorkspaceReferenceIntoActiveComposer({
        relativePath: entry.relativePath,
        label: entry.name,
        kind: entry.kind,
      });
      if (inserted) {
        setNoticeMessage(
          t("files.insertedMentionNotice", { path: entry.relativePath }),
        );
      } else {
        setNoticeMessage(t("files.noActiveComposerForMention"));
      }
    },
    [setNoticeMessage, t],
  );

  if (!workspace) {
    return (
      <EmptyState
        compact
        data-testid="workspace-files-no-workspace"
        icon={<FolderOpen className="size-4" />}
        title={t("sidePane.noWorkspaceTitle")}
        description={t("sidePane.noWorkspaceDescription")}
        className="min-h-0 flex-1"
      />
    );
  }

  const treeSection = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border-subtle px-2.5 py-2">
        <WorkspaceFileSearchBar
          workspace={workspace}
          onRevealMatch={tree.revealMatch}
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="workspace-files-refresh"
                aria-label={t("files.refresh")}
                disabled={tree.isRefreshing}
                onClick={() => void tree.refreshAll()}
                className="shrink-0 text-muted-foreground"
              />
            }
          >
            <RefreshCw className={cn(tree.isRefreshing && "animate-spin")} />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span className="text-ui-sm">{t("files.refresh")}</span>
          </TooltipContent>
        </Tooltip>
      </div>

      <WorkspaceFileTree
        workspace={workspace}
        nodes={tree.nodes}
        expandedDirs={tree.state.expandedDirs}
        selectedPath={editorSlice.activeTabPath ?? tree.state.selectedPath}
        highlightedPath={tree.state.highlightedPath}
        revealTarget={tree.revealTarget}
        rootLoading={tree.rootLoading}
        rootError={tree.rootError}
        rootTruncated={tree.rootTruncated}
        gitStatusByPath={gitStatusByPath}
        dirtyPaths={dirtyPaths}
        onExpandedDirsChange={tree.setExpandedDirs}
        onToggleDirectory={tree.toggleDirectory}
        onSelectFile={handleSelectFile}
        onSelectPath={tree.selectPath}
        onCopyRelativePath={handleCopyRelativePath}
        onCopyAbsolutePath={handleCopyAbsolutePath}
        onRevealInFileManager={handleRevealInFileManager}
        onOpenExternal={handleOpenExternal}
        onInsertMention={handleInsertMention}
        onRetryRoot={() => void tree.refreshAll()}
      />
    </div>
  );

  const previewSection = (
    <WorkspaceFilePreviewPane
      workspace={workspace}
      editorStore={editorStore}
      onRequestCloseTab={onRequestCloseTab}
      onNotice={setNoticeMessage}
      onError={setErrorMessage}
    />
  );

  return (
    <div
      ref={containerRef}
      data-testid="workspace-files-pane"
      data-tree-collapsed={fileTreeCollapsed ? "true" : "false"}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {fileTreeCollapsed ? (
        previewSection
      ) : isWideLayout ? (
        <ResizablePanelGroup
          key="files-horizontal"
          orientation="horizontal"
          className="min-h-0 min-w-0 flex-1"
        >
          <ResizablePanel
            id="files-tree"
            defaultSize="38%"
            minSize={180}
            maxSize="60%"
            className="flex min-h-0 min-w-0"
          >
            {treeSection}
          </ResizablePanel>
          <ResizableHandle className="w-px bg-border-subtle hover:bg-border-hover focus-visible:ring-1 focus-visible:ring-ring" />
          <ResizablePanel
            id="files-preview"
            defaultSize="62%"
            minSize={240}
            className="flex min-h-0 min-w-0"
          >
            {previewSection}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : hasOpenTabs ? (
        <ResizablePanelGroup
          key="files-vertical"
          orientation="vertical"
          className="min-h-0 min-w-0 flex-1"
        >
          <ResizablePanel
            id="files-tree-stack"
            defaultSize="42%"
            minSize={120}
            className="flex min-h-0 min-w-0"
          >
            {treeSection}
          </ResizablePanel>
          <ResizableHandle className="h-px bg-border-subtle hover:bg-border-hover focus-visible:ring-1 focus-visible:ring-ring" />
          <ResizablePanel
            id="files-preview-stack"
            defaultSize="58%"
            minSize={160}
            className="flex min-h-0 min-w-0"
          >
            {previewSection}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        treeSection
      )}
    </div>
  );
}
