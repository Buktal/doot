/**
 * Shared host-boundary workspace path actions (copy relative/absolute path, reveal in OS file manager,
 * and open with OS default app) reused across Files explorer, Changes pane, and File Preview pane.
 */

import type { Workspace } from "@pamu/contracts";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { openWorkspacePath, revealWorkspacePath } from "@/agent/shell";
import { sanitizePreviewErrorMessage } from "./file-preview/filePreviewModel";
import { joinWorkspaceAbsolutePath } from "./file-tree/fileTreeModel";

export interface UseWorkspacePathActionsOptions {
  workspace: Workspace | null;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

export interface WorkspacePathActions {
  copyRelativePath: (relativePath: string) => void;
  copyAbsolutePath: (relativePath: string, baseRootOverride?: string) => void;
  revealPathInFileManager: (relativePath: string | null) => void;
  openPathExternal: (relativePath: string | null) => void;
}

// Provides memoized clipboard and host-boundary OS open/reveal handlers for a bound workspace.
export function useWorkspacePathActions({
  workspace,
  onNotice,
  onError,
}: UseWorkspacePathActionsOptions): WorkspacePathActions {
  const { t } = useTranslation();

  // Copies a POSIX relative path to the system clipboard with localized status feedback.
  const copyRelativePath = useCallback(
    (relativePath: string) => {
      void navigator.clipboard
        .writeText(relativePath)
        .then(() => onNotice?.(t("files.copiedRelativePath")))
        .catch(() => onError?.(t("files.copyFailed")));
    },
    [onError, onNotice, t],
  );

  // Copies the native absolute path constructed from `baseRootOverride ?? workspace.path` to clipboard.
  const copyAbsolutePath = useCallback(
    (relativePath: string, baseRootOverride?: string) => {
      const baseRoot = baseRootOverride ?? workspace?.path;
      if (!baseRoot) return;
      const absolutePath = joinWorkspaceAbsolutePath(baseRoot, relativePath);
      void navigator.clipboard
        .writeText(absolutePath)
        .then(() => onNotice?.(t("files.copiedAbsolutePath")))
        .catch(() => onError?.(t("files.copyFailed")));
    },
    [onError, onNotice, t, workspace?.path],
  );

  // Reveals a workspace-relative path in the OS file manager through the host path boundary.
  const revealPathInFileManager = useCallback(
    (relativePath: string | null) => {
      if (!workspace || !relativePath) return;
      void revealWorkspacePath({
        workspaceId: workspace.id,
        relativePath,
      }).catch((err) => {
        onError?.(sanitizePreviewErrorMessage(err, workspace.path));
      });
    },
    [onError, workspace],
  );

  // Opens a workspace-relative path with the OS default application through the host path boundary.
  const openPathExternal = useCallback(
    (relativePath: string | null) => {
      if (!workspace || !relativePath) return;
      void openWorkspacePath({
        workspaceId: workspace.id,
        relativePath,
      }).catch((err) => {
        onError?.(sanitizePreviewErrorMessage(err, workspace.path));
      });
    },
    [onError, workspace],
  );

  return {
    copyRelativePath,
    copyAbsolutePath,
    revealPathInFileManager,
    openPathExternal,
  };
}
