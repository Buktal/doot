/**
 * Synchronizes the shared `workspaceGitStore` with the active workspace's backend `.git` watcher,
 * window focus events, Agent turn terminal events, and live write-lease activity projections.
 * Exposes derived `gitStatusByPath` for `WorkspaceFilesPane` and effective `writeLeaseBusy` for Git UI.
 */

import type { Workspace } from "@pamu/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { useStore } from "zustand";
import { onGitChanged, watchWorkspaceGit } from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import type { GitFileStatusKind } from "@/features/workspace-pane/files";
import { WORKSPACES_QUERY_KEY } from "@/features/workspaces/useWorkspaces";
import {
  hasActiveMutatingTurnForWorkspace,
  projectGitStatusByPath,
  resolveEffectiveWriteLeaseBusy,
} from "./gitModel";
import { useWorkspaceGitStore, workspaceGitStore } from "./workspaceGitStore";

export interface UseWorkspaceGitSyncResult {
  gitStatusByPath: ReadonlyMap<string, GitFileStatusKind>;
  writeLeaseBusy: boolean;
}

// Binds the active workspace to `workspaceGitStore`, backend `.git` watcher, focus/turn refreshes, and write-lease state.
export function useWorkspaceGitSync(
  workspace: Workspace | null,
): UseWorkspaceGitSyncResult {
  const queryClient = useQueryClient();
  const workspaceId = workspace?.id ?? null;
  const status = useWorkspaceGitStore((state) => state.status);
  const mutationWriteLeaseBlocked = useWorkspaceGitStore(
    (state) => state.mutationWriteLeaseBlocked,
  );
  const projections = useStore(
    threadProjectionStore,
    (state) => state.projections,
  );

  // Binds the shared store and backend `.git` metadata watcher to the active workspace.
  useEffect(() => {
    void workspaceGitStore.getState().bindWorkspace(workspaceId);
    void watchWorkspaceGit(workspaceId).catch(() => {});
  }, [workspaceId]);

  // Releases the backend `.git` metadata watcher when the root shell unmounts.
  useEffect(
    () => () => {
      void watchWorkspaceGit(null).catch(() => {});
    },
    [],
  );

  // Subscribes to debounced `.git` watcher events, refreshing status, invalidating diffs, and syncing branch metadata.
  useEffect(() => {
    if (!workspaceId) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void onGitChanged((event) => {
      if (!active || event.workspaceId !== workspaceId) return;
      void workspaceGitStore.getState().handleGitChangedEvent(event);
      void queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
    }).then((dispose) => {
      if (active) {
        unlisten = dispose;
      } else {
        dispose();
      }
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [queryClient, workspaceId]);

  // Refreshes Git status silently whenever the desktop window regains focus.
  useEffect(() => {
    if (!workspaceId || typeof window === "undefined") return;
    // Triggers a silent status refresh and diff invalidation on window focus.
    const handleFocus = () => {
      void workspaceGitStore
        .getState()
        .refreshStatus({ silent: true, invalidateDiffs: true });
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [workspaceId]);

  // Refreshes Git status silently whenever an active Agent turn starts, completes, or settles.
  useEffect(() => {
    if (!workspaceId) return;
    return threadProjectionStore.getState().subscribeMetadataChanges(() => {
      void workspaceGitStore
        .getState()
        .refreshStatus({ silent: true, invalidateDiffs: true });
      void queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
    });
  }, [queryClient, workspaceId]);

  const activeMutatingTurn = useMemo(
    () => hasActiveMutatingTurnForWorkspace(projections, workspace),
    [projections, workspace],
  );

  const writeLeaseBusy = useMemo(
    () =>
      resolveEffectiveWriteLeaseBusy({
        status,
        activeMutatingTurn,
        mutationWriteLeaseBlocked,
      }),
    [activeMutatingTurn, mutationWriteLeaseBlocked, status],
  );

  // Mirrors live effective write-lease state into `workspaceGitStore` so shell-level controls stay in sync.
  useEffect(() => {
    workspaceGitStore.getState().setWriteLeaseBusy(writeLeaseBusy);
  }, [writeLeaseBusy]);

  const gitStatusByPath = useMemo(
    () => projectGitStatusByPath(status),
    [status],
  );

  return {
    gitStatusByPath,
    writeLeaseBusy,
  };
}
