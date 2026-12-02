/**
 * Synchronizes `workspaceGitStore` and the single-source `workspaceWriteLeaseStore` with the active
 * workspace, backend `.git` watcher, and unified external-change signals (window focus, Agent turn metadata).
 * Exposes a headless controller keyed strictly on `workspaceId` for deterministic unit testing plus a thin React hook.
 */

import type { GitChangedEvent, Workspace } from "@pamu/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { StoreApi } from "zustand/vanilla";
import { onGitChanged, watchWorkspaceGit } from "@/agent/client";
import { WORKSPACES_QUERY_KEY } from "@/features/workspaces/useWorkspaces";
import {
  createWorkspaceExternalChangeSubscription,
  type WorkspaceExternalSignalSources,
} from "@/features/workspaces/workspaceExternalChange";
import type { GitFileStatusKind } from "@/features/workspaces/workspacePath";
import { projectGitStatusByPath } from "./gitModel";
import {
  useWorkspaceGitStore,
  type WorkspaceGitStoreState,
  workspaceGitStore,
} from "./workspaceGitStore";
import { workspaceWriteLeaseStore } from "./writeLeaseStore";

export interface WorkspaceGitSyncControllerParams {
  workspaceId: string | null;
  gitStore?: StoreApi<WorkspaceGitStoreState>;
  watchGit?: (workspaceId: string | null) => Promise<void>;
  externalSources?: WorkspaceExternalSignalSources<GitChangedEvent>;
  onWorkspaceMetadataChanged?: () => void;
}

export interface WorkspaceGitSyncController {
  start: () => Promise<void>;
  dispose: () => void;
}

export interface UseWorkspaceGitSyncResult {
  gitStatusByPath: ReadonlyMap<string, GitFileStatusKind>;
}

// Creates a lifecycle-managed controller binding one `workspaceId` to Git status, `.git` watching, and external signals.
export function createWorkspaceGitSyncController(
  params: WorkspaceGitSyncControllerParams,
): WorkspaceGitSyncController {
  const {
    workspaceId,
    gitStore = workspaceGitStore,
    watchGit = watchWorkspaceGit,
    onWorkspaceMetadataChanged,
  } = params;

  let started = false;
  let disposed = false;
  const externalSignals = workspaceId
    ? createWorkspaceExternalChangeSubscription<GitChangedEvent>({
        sources: {
          subscribeWatcher: onGitChanged,
          ...params.externalSources,
        },
        onSignal: (event) => {
          if (disposed) return;
          if (event.kind === "watcher") {
            if (event.payload.workspaceId !== workspaceId) return;
            void gitStore.getState().handleGitChangedEvent(event.payload);
            onWorkspaceMetadataChanged?.();
            return;
          }
          void gitStore
            .getState()
            .refreshStatus({ silent: true, invalidateDiffs: true });
          if (event.kind === "turn-metadata") {
            onWorkspaceMetadataChanged?.();
          }
        },
      })
    : null;

  return {
    // Idempotently binds the workspace to `gitStore`, starts OS `.git` watching, and attaches external signals.
    start: async () => {
      if (disposed || started) return;
      started = true;
      void gitStore.getState().bindWorkspace(workspaceId);
      void watchGit(workspaceId).catch(() => {});
      if (externalSignals) {
        await externalSignals.start();
      }
    },

    // Releases external focus, turn-metadata, and `.git` watcher subscriptions idempotently.
    dispose: () => {
      if (disposed) return;
      disposed = true;
      externalSignals?.dispose();
    },
  };
}

// Binds the active workspace to `workspaceGitStore`, `workspaceWriteLeaseStore`, and unified external-change signals.
export function useWorkspaceGitSync(
  workspace: Workspace | null,
): UseWorkspaceGitSyncResult {
  const queryClient = useQueryClient();
  const workspaceId = workspace?.id ?? null;
  const status = useWorkspaceGitStore((state) => state.status);

  // Keeps write-lease workspace metadata (id + path) synced without resetting `workspaceGitStore` on query refetches.
  useEffect(() => {
    workspaceWriteLeaseStore.getState().bindWorkspace(workspace);
  }, [workspace]);

  // Syncs Git status, OS `.git` watcher, and external refresh triggers strictly when `workspaceId` changes.
  useEffect(() => {
    const controller = createWorkspaceGitSyncController({
      workspaceId,
      onWorkspaceMetadataChanged: () => {
        void queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      },
    });
    void controller.start();
    return () => {
      controller.dispose();
    };
  }, [queryClient, workspaceId]);

  // Releases the backend `.git` metadata watcher when the root shell unmounts.
  useEffect(
    () => () => {
      void watchWorkspaceGit(null).catch(() => {});
    },
    [],
  );

  const gitStatusByPath = useMemo(
    () => projectGitStatusByPath(status),
    [status],
  );

  return {
    gitStatusByPath,
  };
}
