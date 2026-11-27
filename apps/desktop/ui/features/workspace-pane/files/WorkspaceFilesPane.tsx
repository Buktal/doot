/**
 * Complete Files workbench view mounted in the right sibling sheet's `filesSlot`.
 * Combines workspace path search, virtualized lazy file tree, expanded-directory watching,
 * and responsive split/stacked read-only multi-type file preview.
 */
import { FolderOpen, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openWorkspacePath, revealWorkspacePath } from "@/agent/shell";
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
import { sanitizePreviewErrorMessage } from "./filePreviewModel";
import {
  type GitFileStatusKind,
  joinWorkspaceAbsolutePath,
} from "./fileTreeModel";
import { useWorkspaceFileTree } from "./useWorkspaceFileTree";
import { WorkspaceFilePreviewPane } from "./WorkspaceFilePreviewPane";
import { WorkspaceFileSearchBar } from "./WorkspaceFileSearchBar";
import { WorkspaceFileTree } from "./WorkspaceFileTree";

const WIDE_SPLIT_BREAKPOINT_PX = 560;

export interface WorkspaceFilesPaneProps {
  workspace: Workspace | null;
  gitStatusByPath?: ReadonlyMap<string, GitFileStatusKind>;
}

// Mounts the workspace file explorer + read-only preview split inside the right sibling workspace sheet.
export function WorkspaceFilesPane({
  workspace,
  gitStatusByPath,
}: WorkspaceFilesPaneProps) {
  const { t } = useTranslation();
  const setNoticeMessage = useShellStore((state) => state.setNoticeMessage);
  const setErrorMessage = useShellStore((state) => state.setErrorMessage);

  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [previewRefreshNonce, setPreviewRefreshNonce] = useState(0);
  const [isWideLayout, setIsWideLayout] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  // Clears the selected file preview whenever the active workspace changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: workspace?.id intentionally resets selected preview path.
  useEffect(() => {
    setSelectedFilePath(null);
    setPreviewRefreshNonce(0);
  }, [workspace?.id]);

  // Adapts tree + preview layout cleanly between horizontal split (wide pane) and vertical split (narrow pane).
  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const syncWidth = () => {
      setIsWideLayout(element.clientWidth >= WIDE_SPLIT_BREAKPOINT_PX);
    };
    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const bumpPreviewRefresh = useCallback(() => {
    setPreviewRefreshNonce((prev) => prev + 1);
  }, []);

  const tree = useWorkspaceFileTree({
    workspace,
    onSelectFile: setSelectedFilePath,
    onFilesRefreshed: bumpPreviewRefresh,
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
    (entry: WorkspaceDirectoryEntry) => {
      void navigator.clipboard
        .writeText(entry.relativePath)
        .then(() => setNoticeMessage(t("files.copiedRelativePath")))
        .catch(() => setErrorMessage(t("files.copyFailed")));
    },
    [setErrorMessage, setNoticeMessage, t],
  );

  // Copies the workspace entry's native absolute path from the tree context menu.
  const handleCopyAbsolutePath = useCallback(
    (entry: WorkspaceDirectoryEntry) => {
      if (!workspace) return;
      const absolutePath = joinWorkspaceAbsolutePath(
        workspace.path,
        entry.relativePath,
      );
      void navigator.clipboard
        .writeText(absolutePath)
        .then(() => setNoticeMessage(t("files.copiedAbsolutePath")))
        .catch(() => setErrorMessage(t("files.copyFailed")));
    },
    [setErrorMessage, setNoticeMessage, t, workspace],
  );

  // Reveals a file or folder in the OS file manager through the host boundary command.
  const handleRevealInFileManager = useCallback(
    (entry: WorkspaceDirectoryEntry) => {
      if (!workspace) return;
      void revealWorkspacePath({
        workspaceId: workspace.id,
        relativePath: entry.relativePath,
      }).catch((err) =>
        setErrorMessage(sanitizePreviewErrorMessage(err, workspace.path)),
      );
    },
    [setErrorMessage, workspace],
  );

  // Opens a file or folder with the OS default application through the host boundary command.
  const handleOpenExternal = useCallback(
    (entry: WorkspaceDirectoryEntry) => {
      if (!workspace) return;
      void openWorkspacePath({
        workspaceId: workspace.id,
        relativePath: entry.relativePath,
      }).catch((err) =>
        setErrorMessage(sanitizePreviewErrorMessage(err, workspace.path)),
      );
    },
    [setErrorMessage, workspace],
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
        selectedPath={tree.state.selectedPath}
        highlightedPath={tree.state.highlightedPath}
        revealTarget={tree.revealTarget}
        rootLoading={tree.rootLoading}
        rootError={tree.rootError}
        rootTruncated={tree.rootTruncated}
        gitStatusByPath={gitStatusByPath}
        onExpandedDirsChange={tree.setExpandedDirs}
        onToggleDirectory={tree.toggleDirectory}
        onSelectFile={setSelectedFilePath}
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
      relativePath={selectedFilePath}
      refreshNonce={previewRefreshNonce}
      onClosePreview={
        selectedFilePath ? () => setSelectedFilePath(null) : undefined
      }
      onNotice={setNoticeMessage}
      onError={setErrorMessage}
    />
  );

  return (
    <div
      ref={containerRef}
      data-testid="workspace-files-pane"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {isWideLayout ? (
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
      ) : selectedFilePath ? (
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
