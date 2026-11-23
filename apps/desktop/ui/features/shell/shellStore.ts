/**
 * Holds top-level desktop shell state: view mode, settings section, sidebar state, settings mirror, and errors.
 * All persistence and host calls delegate exclusively through apps/desktop/ui/agent/shell.ts.
 */
import { create } from "zustand";
import {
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
import { applyLanguagePreference } from "@/lib/i18n";
import { applyThemePreference } from "@/lib/theme";

export type ShellView = "home" | "settings";
export type SettingsSection = "general" | "appearance" | "shortcuts" | "about";

interface ShellState {
  hydrated: boolean;
  activeView: ShellView;
  settingsSection: SettingsSection;
  settingsSearch: string;
  sidebarOpen: boolean;
  sidebarSearchOpen: boolean;
  sidebarFilter: string;
  aboutOpen: boolean;
  settings: DesktopSettings;
  hostInfo: HostInfo;
  errorKey: string | null;
  bootstrap: () => Promise<void>;
  setActiveView: (view: ShellView) => void;
  setSettingsSection: (section: SettingsSection) => void;
  setSettingsSearch: (query: string) => void;
  toggleSidebar: () => void;
  setSidebarSearchOpen: (open: boolean) => void;
  setSidebarFilter: (value: string) => void;
  setAboutOpen: (open: boolean) => void;
  setTheme: (theme: ThemePreference) => Promise<void>;
  cycleTheme: () => Promise<void>;
  setLanguage: (language: LanguagePreference) => Promise<void>;
  openLogDir: () => Promise<void>;
  dismissError: () => void;
}

const INITIAL_SETTINGS: DesktopSettings = {
  version: 1,
  theme: "system",
  language: "system",
  window: null,
};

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
  settingsSection: "appearance",
  settingsSearch: "",
  sidebarOpen: true,
  sidebarSearchOpen: false,
  sidebarFilter: "",
  aboutOpen: false,
  settings: INITIAL_SETTINGS,
  hostInfo: INITIAL_HOST_INFO,
  errorKey: null,

  // Loads persisted settings and host metadata once on startup.
  bootstrap: async () => {
    try {
      const [settings, hostInfo] = await Promise.all([
        getDesktopSettings(),
        getHostInfo(),
      ]);
      applyThemePreference(settings.theme);
      applyLanguagePreference(settings.language);
      set({ hydrated: true, settings, hostInfo, errorKey: null });
    } catch {
      applyThemePreference(INITIAL_SETTINGS.theme);
      applyLanguagePreference(INITIAL_SETTINGS.language);
      set({ hydrated: true, errorKey: "errors.loadSettingsFailed" });
    }
  },

  // Switches the shell between workspace mode and settings mode.
  setActiveView: (activeView) => set({ activeView }),

  // Selects the active category inside the ZCode-style settings view.
  setSettingsSection: (settingsSection) =>
    set({ activeView: "settings", settingsSection }),

  // Updates the live search filter inside the settings navigation sidebar.
  setSettingsSearch: (settingsSearch) => set({ settingsSearch }),

  // Toggles left sidebar visibility while preserving current search state.
  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),

  // Opens or closes the inline workspace search input inside the sidebar.
  setSidebarSearchOpen: (sidebarSearchOpen) =>
    set((state) => ({
      sidebarSearchOpen,
      sidebarFilter: sidebarSearchOpen ? state.sidebarFilter : "",
    })),

  // Updates the live workspace/thread search query.
  setSidebarFilter: (sidebarFilter) => set({ sidebarFilter }),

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

  // Requests the desktop host to open the writable local log directory.
  openLogDir: async () => {
    try {
      await openLocalLogDir();
    } catch {
      set({ errorKey: "errors.openLogDirFailed" });
    }
  },

  // Clears the controlled inline error banner.
  dismissError: () => set({ errorKey: null }),
}));

// Applies a settings patch optimistically, persists via IPC, and restores prior state on error.
async function commitSettingsPatch(
  get: () => ShellState,
  set: (partial: Partial<ShellState>) => void,
  patch: DesktopSettingsPatch,
): Promise<void> {
  const previous = get().settings;
  const optimistic: DesktopSettings = { ...previous, ...patch };
  applyThemePreference(optimistic.theme);
  applyLanguagePreference(optimistic.language);
  set({ settings: optimistic, errorKey: null });
  try {
    const saved = await updateDesktopSettings(patch);
    applyThemePreference(saved.theme);
    applyLanguagePreference(saved.language);
    set({ settings: saved });
  } catch {
    applyThemePreference(previous.theme);
    applyLanguagePreference(previous.language);
    set({ settings: previous, errorKey: "errors.saveSettingsFailed" });
  }
}
