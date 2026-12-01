/**
 * Coordinates workspace registration, missing-directory relocation, and thread creation via React Query.
 * All host IPC flows exclusively through `apps/desktop/ui/agent/{client,shell}.ts`.
 */

import type {
  BatchDeleteThreadsResult,
  BatchThreadDeletePreview,
  DeleteThreadResult,
  PermissionMode,
  ProviderSettings,
  Thread,
  ThreadDeletePreview,
  Workspace,
} from "@pamu/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import type { StoreApi, UseBoundStore } from "zustand";
import {
  archiveThread,
  createThread,
  deleteArchivedThreads,
  deleteThread,
  listArchivedThreads,
  listThreads,
  listWorkspaces,
  previewBatchThreadDelete,
  previewThreadDelete,
  registerWorkspace,
  relocateWorkspace,
  removeWorkspace,
  renameThread,
  restoreThread,
  setThreadPinned,
} from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import {
  getInstanceExecutablePath,
  isDesktopHost,
  pickWorkspaceDirectory,
} from "@/agent/shell";
import { buildInstanceProviderSettings } from "@/features/providers/providerCatalog";
import { useShellStore } from "@/features/shell/shellStore";
import { STORAGE_QUOTA_QUERY_KEY } from "@/features/storage/useStorageQuota";
import { clearThreadUiState } from "@/features/threads";
import { useWorkspaceFileEditorStore } from "@/features/workspace-pane/files/fileEditorStore";
import {
  type UnsavedGuardStoreState,
  useUnsavedGuardStore,
} from "@/features/workspace-pane/files/unsavedGuardStore";
import type { TranslationKey } from "@/lib/i18n";
import { extractErrorMessage } from "@/lib/utils";
import { selectNextActiveThreadAfterRemoval } from "./workspaceUtils";

export const WORKSPACES_QUERY_KEY = ["workspaces"] as const;
export const THREADS_QUERY_KEY = ["threads"] as const;
export const ARCHIVED_THREADS_QUERY_KEY = ["archived-threads"] as const;

// Selects a relocated workspace while guarding cross-workspace switches away from dirty active workspaces.
export function selectRelocatedWorkspace(
  workspaceId: string,
  deps?: {
    fromWorkspaceId?: string | null;
    selectWorkspace?: (id: string | null) => void;
    guardStore?: UseBoundStore<StoreApi<UnsavedGuardStoreState>>;
  },
): boolean {
  const fromWorkspaceId =
    deps?.fromWorkspaceId !== undefined
      ? deps.fromWorkspaceId
      : useShellStore.getState().activeWorkspaceId;
  const select =
    deps?.selectWorkspace ?? useShellStore.getState().selectWorkspace;
  const guard = deps?.guardStore ?? useUnsavedGuardStore;
  return guard.getState().requestWorkspaceSwitch({
    fromWorkspaceId,
    toWorkspaceId: workspaceId,
    onProceed: () => select(workspaceId),
  });
}

// Purges renderer-side projection caches, shell drafts, and thread UI memory for a single removed or archived thread.
async function purgeThreadRendererState(threadId: string): Promise<void> {
  await threadProjectionStore.getState().evictThread(threadId);
  useShellStore.getState().clearThreadEphemeralState(threadId);
  clearThreadUiState(threadId);
}

// Provides recent workspaces, bound threads, and mutations for opening, relocating, and creating threads.
export function useWorkspaces() {
  const queryClient = useQueryClient();
  const settings = useShellStore((state) => state.settings);
  const activeWorkspaceId = useShellStore((state) => state.activeWorkspaceId);
  const activeThreadId = useShellStore((state) => state.activeThreadId);
  const selectWorkspace = useShellStore((state) => state.selectWorkspace);
  const selectThread = useShellStore((state) => state.selectThread);
  const startNewTask = useShellStore((state) => state.startNewTask);
  const setThreadDraft = useShellStore((state) => state.setThreadDraft);
  const setErrorKey = useShellStore((state) => state.setErrorKey);
  const setErrorMessage = useShellStore((state) => state.setErrorMessage);

  const workspacesQuery = useQuery({
    queryKey: WORKSPACES_QUERY_KEY,
    queryFn: listWorkspaces,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });

  const threadsQuery = useQuery({
    queryKey: THREADS_QUERY_KEY,
    queryFn: listThreads,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });

  const archivedThreadsQuery = useQuery({
    queryKey: ARCHIVED_THREADS_QUERY_KEY,
    queryFn: () => listArchivedThreads(),
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });

  const workspaces = workspacesQuery.data ?? [];
  const threads = threadsQuery.data ?? [];
  const archivedThreads = archivedThreadsQuery.data ?? [];

  // Keep activeWorkspaceId pointing to a valid recent workspace whenever the list changes.
  useEffect(() => {
    if (workspaces.length === 0) {
      if (activeWorkspaceId !== null) {
        selectWorkspace(null);
      }
      return;
    }
    const exists = workspaces.some((ws) => ws.id === activeWorkspaceId);
    if (!exists) {
      const preferred =
        workspaces.find((ws) => ws.available) ?? workspaces[0] ?? null;
      selectWorkspace(preferred ? preferred.id : null);
    }
  }, [activeWorkspaceId, selectWorkspace, workspaces]);

  const activeWorkspace = useMemo(
    () => workspaces.find((ws) => ws.id === activeWorkspaceId) ?? null,
    [activeWorkspaceId, workspaces],
  );

  // Resolves activeThread across both active and archived lists so archived threads open directly in read-only mode.
  const activeThread = useMemo(
    () =>
      threads.find((thread) => thread.id === activeThreadId) ??
      archivedThreads.find((thread) => thread.id === activeThreadId) ??
      null,
    [activeThreadId, archivedThreads, threads],
  );

  // Surfaces numbered Rust errors directly or falls back to a localized generic error key.
  const reportError = useCallback(
    (error: unknown, fallbackKey: TranslationKey) => {
      const message = extractErrorMessage(error);
      if (message) {
        setErrorMessage(message);
      } else {
        setErrorKey(fallbackKey);
      }
    },
    [setErrorKey, setErrorMessage],
  );

  const registerMutation = useMutation({
    mutationFn: registerWorkspace,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
    },
    onError: (error) => reportError(error, "errors.registerWorkspaceFailed"),
  });

  const relocateMutation = useMutation({
    mutationFn: ({
      workspaceId,
      path,
    }: {
      workspaceId: string;
      path: string;
    }) => relocateWorkspace(workspaceId, path),
    onSuccess: async (workspace) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ARCHIVED_THREADS_QUERY_KEY }),
      ]);
      selectRelocatedWorkspace(workspace.id, {
        selectWorkspace,
      });
    },
    onError: (error) => reportError(error, "errors.relocateWorkspaceFailed"),
  });

  const removeMutation = useMutation({
    mutationFn: removeWorkspace,
    onSuccess: async (_result, workspaceId) => {
      useWorkspaceFileEditorStore.getState().closeWorkspaceTabs(workspaceId);
      await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      if (activeWorkspaceId === workspaceId) {
        selectWorkspace(null);
      }
    },
    onError: (error) => reportError(error, "errors.removeWorkspaceFailed"),
  });

  const createThreadMutation = useMutation({
    mutationFn: async ({
      workspace,
      instanceId,
      initialDraft,
      permissionMode,
      modelId,
      reasoningEffort,
    }: {
      workspace: Workspace;
      instanceId: string;
      initialDraft?: string;
      permissionMode?: PermissionMode;
      modelId?: string | null;
      reasoningEffort?: string | null;
    }) => {
      const providerInstance = settings.providerInstances[instanceId];
      const resolvedPermissionMode =
        permissionMode ?? providerInstance?.lastPermissionMode ?? "read_only";
      const provider: ProviderSettings = providerInstance
        ? buildInstanceProviderSettings(providerInstance)
        : {
            provider: instanceId,
            instanceId,
            executablePath: getInstanceExecutablePath(providerInstance),
            serverUrl: null,
            driverConfig: null,
          };
      const thread = await createThread({
        workspace: workspace.path,
        provider,
        instanceId,
        permissionMode: resolvedPermissionMode,
        modelId:
          modelId === undefined
            ? (providerInstance?.lastModelId ?? null)
            : modelId,
        reasoningEffort:
          reasoningEffort === undefined
            ? (providerInstance?.lastReasoningEffort ?? null)
            : reasoningEffort,
      });
      return { thread, initialDraft };
    },
    onSuccess: async ({ thread, initialDraft }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: STORAGE_QUOTA_QUERY_KEY }),
      ]);
      if (initialDraft && initialDraft.trim().length > 0) {
        setThreadDraft(thread.id, initialDraft);
      }
      selectThread(thread.id, thread.workspaceId);
    },
    onError: (error) => reportError(error, "errors.createThreadFailed"),
  });

  const renameThreadMutation = useMutation({
    mutationFn: ({ threadId, title }: { threadId: string; title: string }) =>
      renameThread({ threadId, title }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
    },
    onError: (error) => reportError(error, "errors.renameThreadFailed"),
  });

  const pinThreadMutation = useMutation({
    mutationFn: ({ threadId, pinned }: { threadId: string; pinned: boolean }) =>
      setThreadPinned({ threadId, pinned }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
    },
    onError: (error) => reportError(error, "errors.pinThreadFailed"),
  });

  const archiveThreadMutation = useMutation({
    mutationFn: async (thread: Thread) => {
      const archived = await archiveThread(thread.id);
      return { thread, archived };
    },
    onSuccess: async ({ thread }) => {
      await purgeThreadRendererState(thread.id);

      if (useShellStore.getState().activeThreadId === thread.id) {
        const currentThreads =
          queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY) ?? threads;
        const fallback = selectNextActiveThreadAfterRemoval(
          currentThreads,
          thread,
        );
        if (fallback.nextThreadId !== null) {
          selectThread(fallback.nextThreadId, fallback.workspaceId);
        } else {
          startNewTask(fallback.workspaceId);
        }
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ARCHIVED_THREADS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
      ]);
    },
    onError: (error) => reportError(error, "errors.archiveThreadFailed"),
  });

  const restoreThreadMutation = useMutation({
    mutationFn: (threadId: string) => restoreThread(threadId),
    onSuccess: async (restored) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ARCHIVED_THREADS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
      ]);
      if (useShellStore.getState().activeThreadId === restored.id) {
        await threadProjectionStore.getState().syncActiveThreadSnapshot();
      }
    },
    onError: (error) => reportError(error, "errors.restoreThreadFailed"),
  });

  const deleteThreadMutation = useMutation({
    mutationFn: async (thread: Thread) => {
      const result = await deleteThread(thread.id);
      return { thread, result };
    },
    onSuccess: async ({ thread }) => {
      // Purge all renderer-side caches and ephemeral drafts for the deleted thread before switching focus.
      await purgeThreadRendererState(thread.id);

      if (useShellStore.getState().activeThreadId === thread.id) {
        const currentThreads =
          queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY) ?? threads;
        const fallback = selectNextActiveThreadAfterRemoval(
          currentThreads,
          thread,
        );
        if (fallback.nextThreadId !== null) {
          selectThread(fallback.nextThreadId, fallback.workspaceId);
        } else {
          startNewTask(fallback.workspaceId);
        }
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ARCHIVED_THREADS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: STORAGE_QUOTA_QUERY_KEY }),
      ]);
    },
    onError: (error) => reportError(error, "errors.deleteThreadFailed"),
  });

  const batchDeleteArchivedMutation = useMutation({
    mutationFn: (threadIds: string[]) => deleteArchivedThreads(threadIds),
    onSuccess: async (result) => {
      const deletedSet = new Set(result.deletedThreadIds);
      for (const id of result.deletedThreadIds) {
        await purgeThreadRendererState(id);
      }

      const currentActiveId = useShellStore.getState().activeThreadId;
      if (currentActiveId !== null && deletedSet.has(currentActiveId)) {
        startNewTask(useShellStore.getState().activeWorkspaceId);
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ARCHIVED_THREADS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: STORAGE_QUOTA_QUERY_KEY }),
      ]);
    },
    onError: (error) => reportError(error, "errors.deleteThreadFailed"),
  });

  // Opens the native OS folder dialog, registers the selected directory, and guards switching away from dirty workspaces.
  const openWorkspaceWithPicker = useCallback(async () => {
    try {
      const picked = await pickWorkspaceDirectory();
      if (!picked) return null;
      const registered = await registerMutation.mutateAsync(picked);
      useUnsavedGuardStore.getState().requestWorkspaceSwitch({
        fromWorkspaceId: useShellStore.getState().activeWorkspaceId,
        toWorkspaceId: registered.id,
        onProceed: () => startNewTask(registered.id),
      });
      return registered;
    } catch (error) {
      reportError(error, "errors.pickWorkspaceFailed");
      return null;
    }
  }, [registerMutation, reportError, startNewTask]);

  // Opens the native OS folder dialog to relocate a moved workspace without losing its threads.
  const relocateWorkspaceWithPicker = useCallback(
    async (workspaceId: string) => {
      try {
        const picked = await pickWorkspaceDirectory();
        if (!picked) return null;
        return await relocateMutation.mutateAsync({
          workspaceId,
          path: picked,
        });
      } catch (error) {
        reportError(error, "errors.relocateWorkspaceFailed");
        return null;
      }
    },
    [relocateMutation, reportError],
  );

  // Removes an empty workspace from the recent list.
  const removeEmptyWorkspace = useCallback(
    async (workspaceId: string) => {
      try {
        await removeMutation.mutateAsync(workspaceId);
        return true;
      } catch {
        return false;
      }
    },
    [removeMutation],
  );

  // Creates a new thread bound to the specified workspace and provider instance configuration.
  const createWorkspaceThread = useCallback(
    async (params: {
      workspace: Workspace;
      instanceId: string;
      initialDraft?: string;
      permissionMode?: PermissionMode;
      modelId?: string | null;
      reasoningEffort?: string | null;
    }): Promise<Thread | null> => {
      try {
        const { thread } = await createThreadMutation.mutateAsync(params);
        return thread;
      } catch {
        return null;
      }
    },
    [createThreadMutation],
  );

  // Renames a thread manually and locks its title against future automatic overwrites.
  const renameWorkspaceThread = useCallback(
    async (threadId: string, title: string): Promise<Thread | null> => {
      try {
        return await renameThreadMutation.mutateAsync({ threadId, title });
      } catch {
        return null;
      }
    },
    [renameThreadMutation],
  );

  // Pins or unpins an active thread in its workspace list.
  const toggleThreadPinned = useCallback(
    async (threadId: string, pinned: boolean): Promise<Thread | null> => {
      try {
        return await pinThreadMutation.mutateAsync({ threadId, pinned });
      } catch {
        return null;
      }
    },
    [pinThreadMutation],
  );

  // Archives an idle thread, cleans up renderer state, and transitions active focus cleanly.
  const archiveWorkspaceThread = useCallback(
    async (thread: Thread): Promise<Thread | null> => {
      try {
        const { archived } = await archiveThreadMutation.mutateAsync(thread);
        return archived;
      } catch {
        return null;
      }
    },
    [archiveThreadMutation],
  );

  // Restores an archived thread back to its workspace's active thread list.
  const restoreWorkspaceThread = useCallback(
    async (threadId: string): Promise<Thread | null> => {
      try {
        return await restoreThreadMutation.mutateAsync(threadId);
      } catch {
        return null;
      }
    },
    [restoreThreadMutation],
  );

  // Queries local turn count, live execution state, and native session binding before thread deletion.
  const inspectThreadDeleteImpact = useCallback(
    async (threadId: string): Promise<ThreadDeletePreview> =>
      previewThreadDelete(threadId),
    [],
  );

  // Queries aggregated impact counts before permanently deleting a batch of archived threads.
  const inspectBatchThreadDeleteImpact = useCallback(
    async (threadIds: string[]): Promise<BatchThreadDeletePreview> =>
      previewBatchThreadDelete(threadIds),
    [],
  );

  // Permanently deletes a local thread, cleans up renderer caches, and selects the next active fallback.
  const deleteWorkspaceThread = useCallback(
    async (thread: Thread): Promise<DeleteThreadResult | null> => {
      try {
        const { result } = await deleteThreadMutation.mutateAsync(thread);
        return result;
      } catch {
        return null;
      }
    },
    [deleteThreadMutation],
  );

  // Permanently deletes a batch of archived threads and cleans up renderer caches.
  const deleteArchivedWorkspaceThreads = useCallback(
    async (threadIds: string[]): Promise<BatchDeleteThreadsResult | null> => {
      try {
        return await batchDeleteArchivedMutation.mutateAsync(threadIds);
      } catch {
        return null;
      }
    },
    [batchDeleteArchivedMutation],
  );

  // Re-checks workspace availability, Git branch state, thread lists, and storage quota from the host.
  const refreshWorkspaces = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: ARCHIVED_THREADS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: STORAGE_QUOTA_QUERY_KEY }),
    ]);
  }, [queryClient]);

  return {
    workspaces,
    threads,
    archivedThreads,
    activeWorkspace,
    activeThread,
    isLoading: workspacesQuery.isLoading || threadsQuery.isLoading,
    isBusy:
      registerMutation.isPending ||
      relocateMutation.isPending ||
      createThreadMutation.isPending ||
      renameThreadMutation.isPending ||
      pinThreadMutation.isPending ||
      archiveThreadMutation.isPending ||
      restoreThreadMutation.isPending ||
      deleteThreadMutation.isPending ||
      batchDeleteArchivedMutation.isPending,
    hostActionsAvailable: isDesktopHost(),
    openWorkspaceWithPicker,
    relocateWorkspaceWithPicker,
    removeEmptyWorkspace,
    createWorkspaceThread,
    renameWorkspaceThread,
    toggleThreadPinned,
    archiveWorkspaceThread,
    restoreWorkspaceThread,
    inspectThreadDeleteImpact,
    inspectBatchThreadDeleteImpact,
    deleteWorkspaceThread,
    deleteArchivedWorkspaceThreads,
    refreshWorkspaces,
  };
}
