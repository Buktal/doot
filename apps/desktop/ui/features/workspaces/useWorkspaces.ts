/**
 * Coordinates workspace registration, missing-directory relocation, and thread creation via React Query.
 * All host IPC flows exclusively through `apps/desktop/ui/agent/{client,shell}.ts`.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import {
  createThread,
  deleteThread,
  listThreads,
  listWorkspaces,
  previewThreadDelete,
  registerWorkspace,
  relocateWorkspace,
  removeWorkspace,
  renameThread,
  setThreadPinned,
} from "@/agent/client";
import { threadProjectionStore } from "@/agent/projectionStore";
import { isDesktopHost, pickWorkspaceDirectory } from "@/agent/shell";
import type {
  DeleteThreadResult,
  ProviderSettings,
  Thread,
  ThreadDeletePreview,
  Workspace,
} from "@/agent/types";
import type { CoreProviderId } from "@/features/providers/providerCatalog";
import { useShellStore } from "@/features/shell/shellStore";
import { useQuestionDraftStore } from "@/features/threads/questionDraftStore";
import { threadViewMemory } from "@/features/threads/threadViewMemory";
import { threadSubmitRegistry } from "@/features/threads/turnSubmitGuard";
import { extractErrorMessage } from "@/lib/utils";
import { selectNextActiveThreadAfterRemoval } from "./workspaceUtils";

const WORKSPACES_QUERY_KEY = ["workspaces"] as const;
export const THREADS_QUERY_KEY = ["threads"] as const;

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

  const workspaces = workspacesQuery.data ?? [];
  const threads = threadsQuery.data ?? [];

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

  const activeThread = useMemo(
    () => threads.find((thread) => thread.id === activeThreadId) ?? null,
    [activeThreadId, threads],
  );

  // Surfaces numbered Rust errors directly or falls back to a localized generic error key.
  const reportError = useCallback(
    (error: unknown, fallbackKey: string) => {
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
    onSuccess: async (workspace) => {
      await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      selectWorkspace(workspace.id);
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
      ]);
      selectWorkspace(workspace.id);
    },
    onError: (error) => reportError(error, "errors.relocateWorkspaceFailed"),
  });

  const removeMutation = useMutation({
    mutationFn: removeWorkspace,
    onSuccess: async (_result, workspaceId) => {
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
      providerId,
      initialDraft,
    }: {
      workspace: Workspace;
      providerId: CoreProviderId;
      initialDraft?: string;
    }) => {
      const customPath = settings.providers[providerId]?.executablePath ?? null;
      const provider: ProviderSettings = {
        provider: providerId,
        executablePath: customPath,
        serverUrl: null,
      };
      const thread = await createThread({
        workspace: workspace.path,
        provider,
      });
      return { thread, initialDraft };
    },
    onSuccess: async ({ thread, initialDraft }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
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

  const deleteThreadMutation = useMutation({
    mutationFn: async (thread: Thread) => {
      const result = await deleteThread(thread.id);
      return { thread, result };
    },
    onSuccess: async ({ thread }) => {
      // Purge all renderer-side caches and ephemeral drafts for the deleted thread before switching focus.
      await threadProjectionStore.getState().evictThread(thread.id);
      useShellStore.getState().clearThreadEphemeralState(thread.id);
      threadViewMemory.clearThread(thread.id);
      useQuestionDraftStore.getState().clearThreadDrafts(thread.id);
      threadSubmitRegistry.clear(thread.id);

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
        queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
      ]);
    },
    onError: (error) => reportError(error, "errors.deleteThreadFailed"),
  });

  // Opens the native OS folder dialog and registers the selected local directory.
  const openWorkspaceWithPicker = useCallback(async () => {
    try {
      const picked = await pickWorkspaceDirectory();
      if (!picked) return null;
      const registered = await registerMutation.mutateAsync(picked);
      startNewTask(registered.id);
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

  // Creates a new thread bound to the specified workspace and provider configuration.
  const createWorkspaceThread = useCallback(
    async (params: {
      workspace: Workspace;
      providerId: CoreProviderId;
      initialDraft?: string;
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

  // Queries local turn count, live execution state, and native session binding before thread deletion.
  const inspectThreadDeleteImpact = useCallback(
    async (threadId: string): Promise<ThreadDeletePreview> =>
      previewThreadDelete(threadId),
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

  // Re-checks workspace availability, Git branch state, and thread list from the host.
  const refreshWorkspaces = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
    ]);
  }, [queryClient]);

  return {
    workspaces,
    threads,
    activeWorkspace,
    activeThread,
    isLoading: workspacesQuery.isLoading || threadsQuery.isLoading,
    isBusy:
      registerMutation.isPending ||
      relocateMutation.isPending ||
      createThreadMutation.isPending ||
      renameThreadMutation.isPending ||
      pinThreadMutation.isPending ||
      deleteThreadMutation.isPending,
    hostActionsAvailable: isDesktopHost(),
    openWorkspaceWithPicker,
    relocateWorkspaceWithPicker,
    removeEmptyWorkspace,
    createWorkspaceThread,
    renameWorkspaceThread,
    toggleThreadPinned,
    inspectThreadDeleteImpact,
    deleteWorkspaceThread,
    refreshWorkspaces,
  };
}
