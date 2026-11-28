/**
 * Complete Files workbench view mounted in the right sibling sheet's `filesSlot`.
 * Combines workspace path search, virtualized collapsible lazy file tree with unsaved indicators,
 * expanded-directory watching, and persistent per-workspace multi-tab preview & CodeMirror 6 editing.
 */
import { FolderOpen, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { Workspace, WorkspaceDirectoryEntry } from "@/agent/types";
import { Button } from "@/components/ui/button";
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
import { useWorkspaceGitStore, workspaceGitStore } from "@/features/git";
import { useShellStore } from "@/features/shell/shellStore";
import { cn } from "@/lib/utils";
import { useWideSplitPane } from "../useWideSplitPane";
import { useWorkspacePathActions } from "../useWorkspacePathActions";
import {
  getWorkspaceFileEditorSlice,
  useWorkspaceFileEditorStore,
} from "./fileEditorStore";
import type { GitFileStatusKind } from "./fileTreeModel";
import { useWorkspaceFileTree } from "./useWorkspaceFileTree";
import { WorkspaceFilePreviewPane } from "./WorkspaceFilePreviewPane";
import { WorkspaceFileSearchBar } from "./WorkspaceFileSearchBar";
import { WorkspaceFileTree } from "./WorkspaceFileTree";

export interface WorkspaceFilesPaneProps {
  workspace: Workspace | null;
  gitStatusByPath?: ReadonlyMap<string, GitFileStatusKind>;
  /** Optional Ticket #75 interception hook before closing an open (possibly dirty) file tab. */
  onRequestCloseTab?: (workspaceId: string, relativePath: string) => void;
}

// Mounts the workspace file explorer + multi-tab preview/editor split inside the right sibling workspace sheet.
export function WorkspaceFilesPane({
  workspace,
  gitStatusByPath,
  onRequestCloseTab,
}: WorkspaceFilesPaneProps) {
  const { t } = useTranslation();
  const setNoticeMessage = useShellStore((state) => state.setNoticeMessage);
  const setErrorMessage = useShellStore((state) => state.setErrorMessage);

  const fileTreeCollapsed = useWorkspaceFileEditorStore(
    (state) => state.fileTreeCollapsed,
  );
  const byWorkspace = useWorkspaceFileEditorStore((state) => state.byWorkspace);
  const openFileTab = useWorkspaceFileEditorStore((state) => state.openFileTab);
  const setWorkspaceMetadata = useWorkspaceFileEditorStore(
    (state) => state.setWorkspaceMetadata,
  );
  const refreshTabFromDisk = useWorkspaceFileEditorStore(
    (state) => state.refreshTabFromDisk,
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

  // Silently refreshes the active open tab when directory refreshes detect external changes without flicker.
  const handleFilesRefreshed = useCallback(() => {
    if (!workspace) return;
    const slice = getWorkspaceFileEditorSlice(
      useWorkspaceFileEditorStore.getState().byWorkspace,
      workspace.id,
    );
    if (slice.activeTabPath) {
      void refreshTabFromDisk(workspace.id, slice.activeTabPath, {
        silent: true,
      });
    }
  }, [refreshTabFromDisk, workspace]);

  const tree = useWorkspaceFileTree({
    workspace,
    onSelectFile: handleSelectFile,
    onFilesRefreshed: handleFilesRefreshed,
  });

  const pendingFileReveal = useWorkspaceGitStore(
    (state) => state.pendingFileReveal,
  );

  // Consumes cross-pane "Reveal in File Tree" requests triggered from the Changes tab.
  useEffect(() => {
    if (!workspace || !pendingFileReveal) return;
    if (pendingFileReveal.workspaceId !== workspace.id) return;
    workspaceGitStore
      .getState()
      .clearPendingFileReveal(pendingFileReveal.nonce);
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
      <div
        data-testid="workspace-files-no-workspace"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
      >
        <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-muted-foreground">
          <FolderOpen className="size-4" />
        </div>
        <p className="text-ui-control font-medium text-foreground">
          {t("sidePane.noWorkspaceTitle")}
        </p>
        <p className="max-w-64 text-ui-sm text-muted-foreground">
          {t("sidePane.noWorkspaceDescription")}
        </p>
      </div>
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
                className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              />
            }
          >
            <RefreshCw
              className={cn("size-3.5", tree.isRefreshing && "animate-spin")}
            />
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
