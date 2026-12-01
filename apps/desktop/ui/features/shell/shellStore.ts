/**
 * Holds top-level desktop shell state: view mode, active workspace/thread selection, ephemeral in-memory drafts, settings mirror, and errors.
 * All persistence and host calls delegate exclusively through apps/desktop/ui/agent/shell.ts.
 */

import type {
  CreateProviderInstanceInput,
  DesktopSettings,
  DesktopSettingsPatch,
  HostInfo,
  LanguagePreference,
  PermissionMode,
  ProviderInstanceConfig,
  ThemePreference,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { create } from "zustand";
import {
  applySettingsPatch,
  createProviderInstance as createHostProviderInstance,
  DEFAULT_DESKTOP_SETTINGS,
  deleteProviderInstance as deleteHostProviderInstance,
  getDesktopSettings,
  getHostInfo,
  openLocalLogDir,
  setDefaultProviderInstance as setHostDefaultProviderInstance,
  updateDesktopSettings,
  updateProviderInstance as updateHostProviderInstance,
} from "@/agent/shell";
import { useComposerAttachmentStore } from "@/features/composer";
import { applyLanguagePreference, type TranslationKey } from "@/lib/i18n";
import { applyThemePreference } from "@/lib/theme";
import {
  extractErrorMessage,
  MAX_CACHED_THREADS,
  upsertLruRecord,
} from "@/lib/utils";
import {
  type ComposerRichDraft,
  clearDraftTruncatedNotice,
  MAX_THREAD_DRAFT_BYTES,
  MAX_THREAD_DRAFTS,
  removeBoundedDraft,
  upsertBoundedDraft,
} from "./draftMemory";

export type ShellView = "home" | "settings";
export type SidePaneTab = "files" | "changes";
export type SettingsSection =
  | "general"
  | "appearance"
  | "providers"
  | "shortcuts"
  | "archive"
  | "about";

export const DEFAULT_SIDE_PANE_SIZE = 38;
export const MIN_SIDE_PANE_SIZE = 22;
export const MAX_SIDE_PANE_SIZE = 65;

const SIDE_PANE_STORAGE_KEY = "pamu.sidePaneState.v1";

interface PersistedSidePaneState {
  open: boolean;
  tab: SidePaneTab;
  size: number;
}

// Clamps a persisted or dragged side-pane width percentage within safe desktop layout bounds.
export function clampSidePaneSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_SIDE_PANE_SIZE;
  return Math.min(MAX_SIDE_PANE_SIZE, Math.max(MIN_SIDE_PANE_SIZE, size));
}

// Safely hydrates side-pane open, tab, and width state from WebView localStorage when available.
function loadPersistedSidePaneState(): PersistedSidePaneState {
  const fallback: PersistedSidePaneState = {
    open: false,
    tab: "files",
    size: DEFAULT_SIDE_PANE_SIZE,
  };
  if (
    typeof window === "undefined" ||
    typeof window.localStorage === "undefined"
  ) {
    return fallback;
  }
  try {
    const raw = window.localStorage.getItem(SIDE_PANE_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return fallback;
    const record = parsed as Record<string, unknown>;
    return {
      open: typeof record.open === "boolean" ? record.open : fallback.open,
      tab:
        record.tab === "files" || record.tab === "changes"
          ? record.tab
          : fallback.tab,
      size:
        typeof record.size === "number"
          ? clampSidePaneSize(record.size)
          : fallback.size,
    };
  } catch {
    return fallback;
  }
}

// Safely writes side-pane layout preferences to WebView localStorage without throwing in private/test environments.
function savePersistedSidePaneState(state: PersistedSidePaneState): void {
  if (
    typeof window === "undefined" ||
    typeof window.localStorage === "undefined"
  ) {
    return;
  }
  try {
    window.localStorage.setItem(SIDE_PANE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or sandbox errors cleanly.
  }
}

export interface PendingSearchJump {
  threadId: string;
  turnId: string;
  query: string;
  matchKind?: "user" | "assistant";
  nonce: number;
}

interface ShellState {
  hydrated: boolean;
  activeView: ShellView;
  activeWorkspaceId: string | null;
  activeThreadId: string | null;
  threadDrafts: Record<string, string>;
  threadRichDrafts: Record<string, ComposerRichDraft>;
  threadDraftOrder: string[];
  threadDraftTruncated: Record<string, true>;
  threadSendErrors: Record<string, string>;
  threadSendErrorOrder: string[];
  settingsSection: SettingsSection;
  selectedSettingsInstanceId: string;
  settingsSearch: string;
  sidebarOpen: boolean;
  sidePaneOpen: boolean;
  sidePaneTab: SidePaneTab;
  sidePaneSize: number;
  searchDialogOpen: boolean;
  pendingSearchJump: PendingSearchJump | null;
  aboutOpen: boolean;
  diagnosticBundleOpen: boolean;
  settings: DesktopSettings;
  hostInfo: HostInfo;
  errorKey: TranslationKey | null;
  errorMessage: string | null;
  noticeMessage: string | null;
  bootstrap: () => Promise<void>;
  setActiveView: (view: ShellView) => void;
  selectWorkspace: (workspaceId: string | null) => void;
  selectThread: (threadId: string | null, workspaceId?: string | null) => void;
  startNewTask: (workspaceId?: string | null) => void;
  setThreadDraft: (
    threadId: string,
    draft: string,
    richDraft?: ComposerRichDraft | null,
  ) => void;
  dismissThreadDraftTruncated: (threadId: string) => void;
  setThreadSendError: (threadId: string, error: string | null) => void;
  clearThreadEphemeralState: (threadId: string) => void;
  setSettingsSection: (section: SettingsSection) => void;
  openProviderSettings: (instanceId?: string) => void;
  openArchiveSettings: () => void;
  setSelectedSettingsInstanceId: (instanceId: string) => void;
  setSettingsSearch: (query: string) => void;
  toggleSidebar: () => void;
  toggleSidePane: () => void;
  setSidePaneOpen: (open: boolean) => void;
  setSidePaneTab: (tab: SidePaneTab) => void;
  openSidePaneTab: (tab: SidePaneTab) => void;
  setSidePaneSize: (size: number) => void;
  setSearchDialogOpen: (open: boolean) => void;
  openSearchHit: (params: {
    threadId: string;
    workspaceId: string | null;
    turnId: string | null;
    query: string;
    matchKind?: "user" | "assistant";
  }) => void;
  clearPendingSearchJump: (nonce?: number) => void;
  setAboutOpen: (open: boolean) => void;
  setDiagnosticBundleOpen: (open: boolean) => void;
  setTheme: (theme: ThemePreference) => Promise<void>;
  cycleTheme: () => Promise<void>;
  setLanguage: (language: LanguagePreference) => Promise<void>;
  setTerminalShell: (terminalShell: string | null) => Promise<boolean>;
  setAutoCheckUpdates: (autoCheckUpdates: boolean) => Promise<boolean>;
  setProviderExecutablePath: (
    provider: string,
    executablePath: string | null,
  ) => Promise<boolean>;
  setProviderDefaultPermissionMode: (
    provider: string,
    permissionMode: PermissionMode,
  ) => Promise<boolean>;
  setProviderExecutionDefaults: (
    provider: string,
    defaults: {
      lastPermissionMode?: PermissionMode | null;
      lastModelId?: string | null;
      lastReasoningEffort?: string | null;
    },
  ) => Promise<boolean>;
  setDefaultProviderInstance: (instanceId: string | null) => Promise<boolean>;
  createProviderInstance: (
    input: CreateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  updateProviderInstance: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  deleteProviderInstance: (instanceId: string) => Promise<boolean>;
  completeOnboarding: (defaultInstanceId?: string) => Promise<boolean>;
  openLogDir: () => Promise<void>;
  setErrorKey: (key: TranslationKey | null) => void;
  setErrorMessage: (message: string | null) => void;
  dismissError: () => void;
  setNoticeMessage: (message: string | null) => void;
  dismissNotice: () => void;
}

const INITIAL_HOST_INFO: HostInfo = {
  version: "0.1.0",
  platform: "windows",
  logDir: null,
};

const THEME_CYCLE: readonly ThemePreference[] = ["system", "light", "dark"];

const INITIAL_SIDE_PANE_STATE = loadPersistedSidePaneState();

// Zustand store managing the desktop shell UI and synchronized host preferences.
export const useShellStore = create<ShellState>((set, get) => ({
  hydrated: false,
  activeView: "home",
  activeWorkspaceId: null,
  activeThreadId: null,
  threadDrafts: {},
  threadRichDrafts: {},
  threadDraftOrder: [],
  threadDraftTruncated: {},
  threadSendErrors: {},
  threadSendErrorOrder: [],
  settingsSection: "appearance",
  selectedSettingsInstanceId: "claude",
  settingsSearch: "",
  sidebarOpen: true,
  sidePaneOpen: INITIAL_SIDE_PANE_STATE.open,
  sidePaneTab: INITIAL_SIDE_PANE_STATE.tab,
  sidePaneSize: INITIAL_SIDE_PANE_STATE.size,
  searchDialogOpen: false,
  pendingSearchJump: null,
  aboutOpen: false,
  diagnosticBundleOpen: false,
  settings: DEFAULT_DESKTOP_SETTINGS,
  hostInfo: INITIAL_HOST_INFO,
  errorKey: null,
  errorMessage: null,
  noticeMessage: null,

  // Loads persisted settings and host metadata once on startup.
  bootstrap: async () => {
    try {
      const [settings, hostInfo] = await Promise.all([
        getDesktopSettings(),
        getHostInfo(),
      ]);
      applyThemePreference(settings.theme);
      applyLanguagePreference(settings.language);
      set({
        hydrated: true,
        settings,
        hostInfo,
        errorKey: null,
        errorMessage: null,
      });
    } catch {
      applyThemePreference(DEFAULT_DESKTOP_SETTINGS.theme);
      applyLanguagePreference(DEFAULT_DESKTOP_SETTINGS.language);
      set({
        hydrated: true,
        errorKey: "errors.loadSettingsFailed",
        errorMessage: null,
      });
    }
  },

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

  // Keeps per-thread composer drafts purely in WebView memory (ADR 0003) with 64-thread LRU and 256 KiB cap.
  setThreadDraft: (threadId, draft, richDraft) =>
    set((state) => {
      const next = upsertBoundedDraft(
        {
          drafts: state.threadDrafts,
          richDrafts: state.threadRichDrafts,
          order: state.threadDraftOrder,
          truncated: state.threadDraftTruncated,
        },
        threadId,
        draft,
        MAX_THREAD_DRAFTS,
        MAX_THREAD_DRAFT_BYTES,
        richDraft,
      );
      return {
        threadDrafts: next.drafts,
        threadRichDrafts: next.richDrafts ?? {},
        threadDraftOrder: next.order,
        threadDraftTruncated: next.truncated,
      };
    }),

  // Dismisses the 256 KiB truncation banner for one thread without modifying its draft text.
  dismissThreadDraftTruncated: (threadId) =>
    set((state) => {
      const next = clearDraftTruncatedNotice(
        {
          drafts: state.threadDrafts,
          richDrafts: state.threadRichDrafts,
          order: state.threadDraftOrder,
          truncated: state.threadDraftTruncated,
        },
        threadId,
      );
      return { threadDraftTruncated: next.truncated };
    }),

  // Stores or clears an ephemeral per-thread send error, bounded by MAX_CACHED_THREADS LRU eviction.
  setThreadSendError: (threadId, error) =>
    set((state) => {
      if (!error) {
        if (!(threadId in state.threadSendErrors)) return state;
        const next = { ...state.threadSendErrors };
        delete next[threadId];
        return {
          threadSendErrors: next,
          threadSendErrorOrder: state.threadSendErrorOrder.filter(
            (id) => id !== threadId,
          ),
        };
      }
      const { record, order } = upsertLruRecord(
        state.threadSendErrors,
        state.threadSendErrorOrder,
        threadId,
        error,
        state.activeThreadId,
        MAX_CACHED_THREADS,
      );
      return { threadSendErrors: record, threadSendErrorOrder: order };
    }),

  // Purges all ephemeral composer drafts, staged attachments, truncation flags, and send errors for one thread.
  clearThreadEphemeralState: (threadId) => {
    useComposerAttachmentStore
      .getState()
      .clearScope(threadId, { cancelRemote: true });
    set((state) => {
      const nextDraftState = removeBoundedDraft(
        {
          drafts: state.threadDrafts,
          richDrafts: state.threadRichDrafts,
          order: state.threadDraftOrder,
          truncated: state.threadDraftTruncated,
        },
        threadId,
      );
      const hasError = threadId in state.threadSendErrors;
      const draftChanged =
        nextDraftState.drafts !== state.threadDrafts ||
        nextDraftState.richDrafts !== state.threadRichDrafts ||
        nextDraftState.truncated !== state.threadDraftTruncated;
      if (!draftChanged && !hasError) return state;
      const nextErrors = hasError
        ? { ...state.threadSendErrors }
        : state.threadSendErrors;
      if (hasError) delete nextErrors[threadId];
      return {
        threadDrafts: nextDraftState.drafts,
        threadRichDrafts: nextDraftState.richDrafts ?? {},
        threadDraftOrder: nextDraftState.order,
        threadDraftTruncated: nextDraftState.truncated,
        threadSendErrors: nextErrors,
        threadSendErrorOrder: hasError
          ? state.threadSendErrorOrder.filter((id) => id !== threadId)
          : state.threadSendErrorOrder,
      };
    });
  },

  // Selects the active category inside the ZCode-style settings view.
  setSettingsSection: (settingsSection) =>
    set({ activeView: "settings", settingsSection }),

  // Jumps directly to the Providers settings section, optionally focusing a specific instance.
  openProviderSettings: (instanceId) =>
    set((state) => ({
      activeView: "settings",
      settingsSection: "providers",
      selectedSettingsInstanceId:
        instanceId && instanceId in state.settings.providerInstances
          ? instanceId
          : state.selectedSettingsInstanceId,
    })),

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

  // Toggles left sidebar visibility while preserving current search state.
  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),

  // Toggles right sibling workspace side-pane visibility and persists the preference.
  toggleSidePane: () =>
    set((state) => {
      const nextOpen = !state.sidePaneOpen;
      savePersistedSidePaneState({
        open: nextOpen,
        tab: state.sidePaneTab,
        size: state.sidePaneSize,
      });
      return { sidePaneOpen: nextOpen };
    }),

  // Sets right sibling workspace side-pane visibility explicitly and persists the preference.
  setSidePaneOpen: (sidePaneOpen) =>
    set((state) => {
      savePersistedSidePaneState({
        open: sidePaneOpen,
        tab: state.sidePaneTab,
        size: state.sidePaneSize,
      });
      return { sidePaneOpen };
    }),

  // Switches the active right side-pane tab (`files` or `changes`) and persists the selection.
  setSidePaneTab: (sidePaneTab) =>
    set((state) => {
      savePersistedSidePaneState({
        open: state.sidePaneOpen,
        tab: sidePaneTab,
        size: state.sidePaneSize,
      });
      return { sidePaneTab };
    }),

  // Opens the right sibling side pane directly on a target tab and persists both flags.
  openSidePaneTab: (sidePaneTab) =>
    set((state) => {
      savePersistedSidePaneState({
        open: true,
        tab: sidePaneTab,
        size: state.sidePaneSize,
      });
      return { sidePaneOpen: true, sidePaneTab };
    }),

  // Persists a clamped right sibling side-pane percentage width after user drag resizing.
  setSidePaneSize: (size) =>
    set((state) => {
      const clamped = clampSidePaneSize(size);
      savePersistedSidePaneState({
        open: state.sidePaneOpen,
        tab: state.sidePaneTab,
        size: clamped,
      });
      return { sidePaneSize: clamped };
    }),

  // Opens or closes the global workspace/thread full-text search dialog.
  setSearchDialogOpen: (searchDialogOpen) => set({ searchDialogOpen }),

  // Opens a clicked search hit, exiting Settings if open and staging a cross-page turn jump when turnId is present.
  openSearchHit: ({ threadId, workspaceId, turnId, query, matchKind }) =>
    set((state) => ({
      activeView: "home",
      activeThreadId: threadId,
      activeWorkspaceId:
        workspaceId !== null ? workspaceId : state.activeWorkspaceId,
      searchDialogOpen: false,
      pendingSearchJump: turnId
        ? {
            threadId,
            turnId,
            query: query.trim(),
            matchKind,
            nonce: (state.pendingSearchJump?.nonce ?? 0) + 1,
          }
        : null,
    })),

  // Clears a staged search jump once App/ThreadView has handed it to the projection store.
  clearPendingSearchJump: (nonce) =>
    set((state) => {
      if (!state.pendingSearchJump) return state;
      if (nonce !== undefined && state.pendingSearchJump.nonce !== nonce) {
        return state;
      }
      return { pendingSearchJump: null };
    }),

  // Opens or closes the About & Diagnostics modal dialog.
  setAboutOpen: (aboutOpen) => set({ aboutOpen }),

  // Opens or closes the pre-export Diagnostic Bundle preview modal dialog.
  setDiagnosticBundleOpen: (diagnosticBundleOpen) =>
    set({ diagnosticBundleOpen }),

  // Applies and persists a theme preference update with rollback on host failure.
  setTheme: async (theme) => {
    await commitSettingsPatch(get, set, { theme });
  },

  // Cycles through system -> light -> dark from the sidebar footer shortcut.
  cycleTheme: async () => {
    const current = get().settings.theme;
    const next =
      THEME_CYCLE[(THEME_CYCLE.indexOf(current) + 1) % THEME_CYCLE.length];
    await commitSettingsPatch(get, set, { theme: next });
  },

  // Applies and persists a language preference update with rollback on host failure.
  setLanguage: async (language) => {
    await commitSettingsPatch(get, set, { language });
  },

  // Persists or clears the optional default terminal shell override with rollback on host failure.
  setTerminalShell: async (terminalShell) =>
    commitSettingsPatch(get, set, { terminalShell }),

  // Persists the startup auto-check updates preference with rollback on host failure.
  setAutoCheckUpdates: async (autoCheckUpdates) =>
    commitSettingsPatch(get, set, { autoCheckUpdates }),

  // Persists or resets a custom CLI executable path override for a single provider.
  setProviderExecutablePath: async (provider, executablePath) =>
    commitSettingsPatch(get, set, {
      providerPath: { provider, executablePath },
    }),

  // Persists the last successfully submitted permission mode seed for one provider.
  setProviderDefaultPermissionMode: async (provider, permissionMode) =>
    commitSettingsPatch(get, set, {
      providerDefaults: { provider, lastPermissionMode: permissionMode },
    }),

  // Persists the last successfully submitted permission mode, model, and reasoning effort seeds for one provider.
  setProviderExecutionDefaults: async (provider, defaults) =>
    commitSettingsPatch(get, set, {
      providerDefaults: {
        provider,
        ...(defaults.lastPermissionMode !== undefined
          ? { lastPermissionMode: defaults.lastPermissionMode }
          : {}),
        ...(defaults.lastModelId !== undefined
          ? {
              lastModelId: defaults.lastModelId,
              clearModelId: defaults.lastModelId === null,
            }
          : {}),
        ...(defaults.lastReasoningEffort !== undefined
          ? {
              lastReasoningEffort: defaults.lastReasoningEffort,
              clearReasoningEffort: defaults.lastReasoningEffort === null,
            }
          : {}),
      },
    }),

  // Persists the user's preferred active provider instance for the workbench composer.
  setDefaultProviderInstance: async (instanceId) => {
    const previous = get().settings;
    const normalized = instanceId?.trim() || null;
    set({
      settings: {
        ...previous,
        defaultProviderInstanceId: normalized,
      },
      errorKey: null,
      errorMessage: null,
    });
    try {
      const saved = await setHostDefaultProviderInstance(normalized);
      set({ settings: saved });
      return true;
    } catch (error) {
      set({
        settings: previous,
        errorKey: null,
        errorMessage: extractErrorMessage(error) || null,
      });
      if (!extractErrorMessage(error)) {
        set({ errorKey: "errors.saveSettingsFailed" });
      }
      return false;
    }
  },

  // Creates a new named provider instance via host IPC and selects it in Settings.
  createProviderInstance: async (input) => {
    try {
      const created = await createHostProviderInstance(input);
      set((state) => ({
        settings: {
          ...state.settings,
          providerInstances: {
            ...state.settings.providerInstances,
            [created.id]: created,
          },
        },
        selectedSettingsInstanceId: created.id,
        errorKey: null,
        errorMessage: null,
      }));
      return created;
    } catch (error) {
      const msg = extractErrorMessage(error);
      set({
        errorKey: msg ? null : "errors.saveSettingsFailed",
        errorMessage: msg || null,
      });
      return null;
    }
  },

  // Updates an existing provider instance with 3-state secret patch handling via host IPC.
  updateProviderInstance: async (input) => {
    try {
      const updated = await updateHostProviderInstance(input);
      set((state) => ({
        settings: {
          ...state.settings,
          providerInstances: {
            ...state.settings.providerInstances,
            [updated.id]: updated,
          },
        },
        errorKey: null,
        errorMessage: null,
      }));
      return updated;
    } catch (error) {
      const msg = extractErrorMessage(error);
      set({
        errorKey: msg ? null : "errors.saveSettingsFailed",
        errorMessage: msg || null,
      });
      return null;
    }
  },

  // Deletes a custom provider instance, clears its secret files on the host, and adjusts active selection.
  deleteProviderInstance: async (instanceId) => {
    try {
      await deleteHostProviderInstance(instanceId);
      set((state) => {
        const nextInstances = { ...state.settings.providerInstances };
        delete nextInstances[instanceId];
        const remainingIds = Object.keys(nextInstances);
        const nextSelected =
          state.selectedSettingsInstanceId === instanceId
            ? (remainingIds[0] ?? "claude")
            : state.selectedSettingsInstanceId;
        const nextDefault =
          state.settings.defaultProviderInstanceId === instanceId
            ? null
            : state.settings.defaultProviderInstanceId;
        return {
          settings: {
            ...state.settings,
            providerInstances: nextInstances,
            defaultProviderInstanceId: nextDefault,
          },
          selectedSettingsInstanceId: nextSelected,
          errorKey: null,
          errorMessage: null,
        };
      });
      return true;
    } catch (error) {
      const msg = extractErrorMessage(error);
      set({
        errorKey: msg ? null : "errors.saveSettingsFailed",
        errorMessage: msg || null,
      });
      return false;
    }
  },

  // Atomically marks onboarding finished and optionally records the chosen default provider instance.
  completeOnboarding: async (defaultInstanceId) =>
    commitSettingsPatch(get, set, {
      onboardingDismissed: true,
      ...(defaultInstanceId
        ? { defaultProviderInstanceId: defaultInstanceId }
        : {}),
    }),

  // Requests the desktop host to open the writable local log directory.
  openLogDir: async () => {
    try {
      await openLocalLogDir();
    } catch {
      set({ errorKey: "errors.openLogDirFailed", errorMessage: null });
    }
  },

  // Surfaces a controlled localized error banner for recoverable host IPC failures.
  setErrorKey: (errorKey) => set({ errorKey, errorMessage: null }),

  // Surfaces a numbered runtime error returned directly by the Rust host.
  setErrorMessage: (errorMessage) => set({ errorKey: null, errorMessage }),

  // Clears the controlled inline error banner.
  dismissError: () => set({ errorKey: null, errorMessage: null }),

  // Surfaces a transient confirmation notice (such as a completed thread export).
  setNoticeMessage: (noticeMessage) => set({ noticeMessage }),

  // Clears the inline confirmation notice banner.
  dismissNotice: () => set({ noticeMessage: null }),
}));

// Applies a settings patch optimistically, persists via IPC, and restores prior state on error.
async function commitSettingsPatch(
  get: () => ShellState,
  set: (partial: Partial<ShellState>) => void,
  patch: DesktopSettingsPatch,
): Promise<boolean> {
  const previous = get().settings;
  const optimistic = applySettingsPatch(previous, patch);
  applyThemePreference(optimistic.theme);
  applyLanguagePreference(optimistic.language);
  set({ settings: optimistic, errorKey: null, errorMessage: null });
  try {
    const saved = await updateDesktopSettings(patch);
    applyThemePreference(saved.theme);
    applyLanguagePreference(saved.language);
    set({ settings: saved });
    return true;
  } catch {
    applyThemePreference(previous.theme);
    applyLanguagePreference(previous.language);
    set({
      settings: previous,
      errorKey: "errors.saveSettingsFailed",
      errorMessage: null,
    });
    return false;
  }
}
