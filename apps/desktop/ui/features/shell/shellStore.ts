/**
 * Holds top-level desktop shell state: view mode, active workspace/thread selection, ephemeral in-memory drafts, settings mirror, and errors.
 * All persistence and host calls delegate exclusively through apps/desktop/ui/agent/shell.ts.
 */
import { create } from "zustand";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
  type DesktopSettings,
  type DesktopSettingsPatch,
  getDesktopSettings,
  getHostInfo,
  type HostInfo,
  type LanguagePreference,
  openLocalLogDir,
  type ThemePreference,
  updateDesktopSettings,
} from "@/agent/shell";
import type { PermissionMode } from "@/agent/types";
import { useComposerAttachmentStore } from "@/features/composer";
import type { CoreProviderId } from "@/features/providers/providerCatalog";
import { applyLanguagePreference } from "@/lib/i18n";
import { applyThemePreference } from "@/lib/theme";
import { MAX_CACHED_THREADS, upsertLruRecord } from "@/lib/utils";
import {
  type ComposerRichDraft,
  clearDraftTruncatedNotice,
  MAX_THREAD_DRAFT_BYTES,
  MAX_THREAD_DRAFTS,
  removeBoundedDraft,
  upsertBoundedDraft,
} from "./draftMemory";

export type ShellView = "home" | "settings";
export type SettingsSection =
  | "general"
  | "appearance"
  | "providers"
  | "shortcuts"
  | "archive"
  | "about";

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
  selectedSettingsProvider: CoreProviderId;
  settingsSearch: string;
  sidebarOpen: boolean;
  searchDialogOpen: boolean;
  pendingSearchJump: PendingSearchJump | null;
  aboutOpen: boolean;
  settings: DesktopSettings;
  hostInfo: HostInfo;
  errorKey: string | null;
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
  openProviderSettings: (provider?: CoreProviderId) => void;
  openArchiveSettings: () => void;
  setSelectedSettingsProvider: (provider: CoreProviderId) => void;
  setSettingsSearch: (query: string) => void;
  toggleSidebar: () => void;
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
  setTheme: (theme: ThemePreference) => Promise<void>;
  cycleTheme: () => Promise<void>;
  setLanguage: (language: LanguagePreference) => Promise<void>;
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
  setDefaultProvider: (provider: CoreProviderId) => Promise<boolean>;
  completeOnboarding: (defaultProvider?: CoreProviderId) => Promise<boolean>;
  openLogDir: () => Promise<void>;
  setErrorKey: (key: string | null) => void;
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
  selectedSettingsProvider: "codex",
  settingsSearch: "",
  sidebarOpen: true,
  searchDialogOpen: false,
  pendingSearchJump: null,
  aboutOpen: false,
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

  // Jumps directly to the Providers settings section, optionally focusing a specific provider.
  openProviderSettings: (provider) =>
    set((state) => ({
      activeView: "settings",
      settingsSection: "providers",
      selectedSettingsProvider: provider ?? state.selectedSettingsProvider,
    })),

  // Jumps directly to Settings -> Archive Management for storage inspection and cleanup.
  openArchiveSettings: () =>
    set({
      activeView: "settings",
      settingsSection: "archive",
    }),

  // Selects which provider card is currently expanded inside Settings -> Providers.
  setSelectedSettingsProvider: (selectedSettingsProvider) =>
    set({ selectedSettingsProvider }),

  // Updates the live search filter inside the settings navigation sidebar.
  setSettingsSearch: (settingsSearch) => set({ settingsSearch }),

  // Toggles left sidebar visibility while preserving current search state.
  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),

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

  // Persists the user's preferred active provider for the workbench composer.
  setDefaultProvider: async (provider) =>
    commitSettingsPatch(get, set, { defaultProvider: provider }),

  // Atomically marks onboarding finished and optionally records the chosen default provider.
  completeOnboarding: async (defaultProvider) =>
    commitSettingsPatch(get, set, {
      onboardingDismissed: true,
      ...(defaultProvider ? { defaultProvider } : {}),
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
