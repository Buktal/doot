/**
 * Dedicated Zustand store owning top-level workspace/settings view navigation,
 * active workspace & thread selection, and settings category navigation.
 */

import { create } from "zustand";

export type ShellView = "home" | "settings";
export type SettingsSection =
  | "general"
  | "appearance"
  | "providers"
  | "shortcuts"
  | "archive"
  | "about";

export interface NavigationStoreState {
  activeView: ShellView;
  activeWorkspaceId: string | null;
  activeThreadId: string | null;
  settingsSection: SettingsSection;
  selectedSettingsInstanceId: string;
  settingsSearch: string;
  setActiveView: (view: ShellView) => void;
  selectWorkspace: (workspaceId: string | null) => void;
  selectThread: (threadId: string | null, workspaceId?: string | null) => void;
  startNewTask: (workspaceId?: string | null) => void;
  setSettingsSection: (section: SettingsSection) => void;
  openProviderSettings: (
    instanceId?: string,
    availableInstanceIds?: readonly string[],
  ) => void;
  openArchiveSettings: () => void;
  setSelectedSettingsInstanceId: (instanceId: string) => void;
  setSettingsSearch: (query: string) => void;
  reconcileDeletedInstance: (
    deletedInstanceId: string,
    remainingInstanceIds: readonly string[],
  ) => void;
  reset: () => void;
}

const INITIAL_NAVIGATION_STATE = {
  activeView: "home" as ShellView,
  activeWorkspaceId: null as string | null,
  activeThreadId: null as string | null,
  settingsSection: "appearance" as SettingsSection,
  selectedSettingsInstanceId: "claude",
  settingsSearch: "",
};

// Zustand store managing primary view mode, workspace/thread selection, and settings section navigation.
export const useNavigationStore = create<NavigationStoreState>((set) => ({
  ...INITIAL_NAVIGATION_STATE,

  // Switches the shell between workspace mode and settings mode.
  setActiveView: (activeView) => set({ activeView }),

  // Selects the active workspace for new tasks without forcing a view jump from settings.
  selectWorkspace: (activeWorkspaceId) => set({ activeWorkspaceId }),

  // Opens a persisted thread in the main workspace canvas and aligns the active workspace.
  selectThread: (activeThreadId, workspaceId) =>
    set((state) => ({
      activeView: "home",
      activeThreadId,
      activeWorkspaceId:
        workspaceId !== undefined ? workspaceId : state.activeWorkspaceId,
    })),

  // Returns to the home composer to start a new thread, optionally targeting a specific workspace.
  startNewTask: (workspaceId) =>
    set((state) => ({
      activeView: "home",
      activeThreadId: null,
      activeWorkspaceId:
        workspaceId !== undefined ? workspaceId : state.activeWorkspaceId,
    })),

  // Selects the active category inside the ZCode-style settings view.
  setSettingsSection: (settingsSection) =>
    set({ activeView: "settings", settingsSection }),

  // Jumps directly to Settings -> Providers, optionally focusing a valid instance identifier.
  openProviderSettings: (instanceId, availableInstanceIds) =>
    set((state) => {
      const canSelect =
        Boolean(instanceId) &&
        (!availableInstanceIds ||
          availableInstanceIds.includes(instanceId as string));
      return {
        activeView: "settings",
        settingsSection: "providers",
        selectedSettingsInstanceId: canSelect
          ? (instanceId as string)
          : state.selectedSettingsInstanceId,
      };
    }),

  // Jumps directly to Settings -> Archive Management for storage inspection and cleanup.
  openArchiveSettings: () =>
    set({
      activeView: "settings",
      settingsSection: "archive",
    }),

  // Selects which provider instance is currently expanded inside Settings -> Providers.
  setSelectedSettingsInstanceId: (selectedSettingsInstanceId) =>
    set({ selectedSettingsInstanceId }),

  // Updates the live search filter inside the settings navigation sidebar.
  setSettingsSearch: (settingsSearch) => set({ settingsSearch }),

  // Adjusts selected settings instance cleanly if the currently viewed provider instance was deleted.
  reconcileDeletedInstance: (deletedInstanceId, remainingInstanceIds) =>
    set((state) =>
      state.selectedSettingsInstanceId === deletedInstanceId
        ? { selectedSettingsInstanceId: remainingInstanceIds[0] ?? "claude" }
        : state,
    ),

  // Resets all navigation state cleanly (primarily for test isolation).
  reset: () => set({ ...INITIAL_NAVIGATION_STATE }),
}));
