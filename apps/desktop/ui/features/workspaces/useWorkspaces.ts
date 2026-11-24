/**
 * Coordinates workspace registration, missing-directory relocation, and thread creation via React Query.
 * All host IPC flows exclusively through `apps/desktop/ui/agent/{client,shell}.ts`.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import {
  createThread,
  listThreads,
  listWorkspaces,
  registerWorkspace,
  relocateWorkspace,
  removeWorkspace,
} from "@/agent/client";
import { isDesktopHost, pickWorkspaceDirectory } from "@/agent/shell";
import type { ProviderSettings, Thread, Workspace } from "@/agent/types";
import type { CoreProviderId } from "@/features/providers/providerCatalog";
import { useShellStore } from "@/features/shell/shellStore";

const WORKSPACES_QUERY_KEY = ["workspaces"] as const;
const THREADS_QUERY_KEY = ["threads"] as const;

// Extracts a displayable error message from a rejected host IPC invocation.
function extractErrorMessage(error: unknown): string | null {
  if (typeof error === "string" && error.trim().length > 0) {
    return error.trim();
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return null;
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
      createThreadMutation.isPending,
    hostActionsAvailable: isDesktopHost(),
    openWorkspaceWithPicker,
    relocateWorkspaceWithPicker,
    removeEmptyWorkspace,
    createWorkspaceThread,
    refreshWorkspaces,
  };
}
