/**
 * Per-workspace integrated terminal drawer and multi-tab lifecycle store.
 * Persists only drawer height preference in WebView localStorage; never auto-opens or auto-spawns
 * PTYs on cold launch or blank workspace switches. All PTY mutations delegate via `agent/client.ts`.
 */
import { create, type StoreApi, type UseBoundStore } from "zustand";
import {
  clearTerminal,
  closeTerminal,
  createTerminal,
  listTerminals,
  restartTerminal,
  stopTerminal,
  TERMINAL_GLOBAL_LIMIT_ERROR_CODE,
  TERMINAL_WORKSPACE_LIMIT_ERROR_CODE,
} from "@/agent/client";
import type {
  CreateTerminalInput,
  TerminalSessionInfo,
  Workspace,
} from "@/agent/types";
import { extractErrorMessage } from "@/lib/utils";

export const DEFAULT_TERMINAL_DRAWER_SIZE = 32;
export const MIN_TERMINAL_DRAWER_SIZE = 18;
export const MAX_TERMINAL_DRAWER_SIZE = 70;

const TERMINAL_DRAWER_STORAGE_KEY = "doot.terminalDrawerState.v1";

export type TerminalWorkspaceRef = Pick<Workspace, "id" | "name">;

export type TerminalNoticeKind = "workspaceLimit" | "globalLimit" | "error";

export interface TerminalInlineNotice {
  kind: TerminalNoticeKind;
  message: string;
}

export interface WorkspaceTerminalState {
  tabs: TerminalSessionInfo[];
  activeTerminalId: string | null;
  creating: boolean;
  notice: TerminalInlineNotice | null;
  creationError: string | null;
}

export interface TerminalStoreTransport {
  createTerminal(input: CreateTerminalInput): Promise<TerminalSessionInfo>;
  listTerminals(workspaceId?: string | null): Promise<TerminalSessionInfo[]>;
  stopTerminal(terminalId: string): Promise<TerminalSessionInfo>;
  restartTerminal(terminalId: string): Promise<TerminalSessionInfo>;
  clearTerminal(terminalId: string): Promise<void>;
  closeTerminal(terminalId: string): Promise<void>;
}

export interface TerminalStoreState {
  drawerOpen: boolean;
  drawerSize: number;
  byWorkspace: Record<string, WorkspaceTerminalState>;
  setDrawerOpen: (open: boolean) => void;
  setDrawerSize: (size: number) => void;
  openDrawerForWorkspace: (
    workspace: TerminalWorkspaceRef | null,
  ) => Promise<void>;
  toggleDrawerForWorkspace: (
    workspace: TerminalWorkspaceRef | null,
  ) => Promise<void>;
  syncWorkspaceTerminals: (
    workspaceId: string,
  ) => Promise<TerminalSessionInfo[]>;
  createTab: (
    workspace: TerminalWorkspaceRef,
  ) => Promise<TerminalSessionInfo | null>;
  selectTab: (workspaceId: string, terminalId: string) => void;
  closeTab: (workspaceId: string, terminalId: string) => Promise<void>;
  stopSession: (
    workspaceId: string,
    terminalId: string,
  ) => Promise<TerminalSessionInfo | null>;
  restartSession: (
    workspaceId: string,
    terminalId: string,
  ) => Promise<TerminalSessionInfo | null>;
  clearSession: (workspaceId: string, terminalId: string) => Promise<void>;
  applySessionUpdate: (session: TerminalSessionInfo) => void;
  handleSessionClosed: (workspaceId: string, terminalId: string) => void;
  dismissNotice: (workspaceId: string) => void;
  clearCreationError: (workspaceId: string) => void;
  resetForTests: () => void;
}

const EMPTY_WORKSPACE_STATE: WorkspaceTerminalState = {
  tabs: [],
  activeTerminalId: null,
  creating: false,
  notice: null,
  creationError: null,
};

const defaultTerminalTransport: TerminalStoreTransport = {
  createTerminal,
  listTerminals,
  stopTerminal,
  restartTerminal,
  clearTerminal,
  closeTerminal,
};

// Clamps a persisted or dragged bottom drawer percentage height within safe bounds.
export function clampTerminalDrawerSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_TERMINAL_DRAWER_SIZE;
  return Math.min(
    MAX_TERMINAL_DRAWER_SIZE,
    Math.max(MIN_TERMINAL_DRAWER_SIZE, size),
  );
}

// Reads only the persisted drawer height percentage from localStorage; drawer open state is never persisted.
export function loadPersistedTerminalDrawerSize(): number {
  if (
    typeof window === "undefined" ||
    typeof window.localStorage === "undefined"
  ) {
    return DEFAULT_TERMINAL_DRAWER_SIZE;
  }
  try {
    const raw = window.localStorage.getItem(TERMINAL_DRAWER_STORAGE_KEY);
    if (!raw) return DEFAULT_TERMINAL_DRAWER_SIZE;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return DEFAULT_TERMINAL_DRAWER_SIZE;
    }
    const record = parsed as Record<string, unknown>;
    return typeof record.size === "number"
      ? clampTerminalDrawerSize(record.size)
      : DEFAULT_TERMINAL_DRAWER_SIZE;
  } catch {
    return DEFAULT_TERMINAL_DRAWER_SIZE;
  }
}

// Persists only the bottom terminal drawer height preference to WebView localStorage.
function savePersistedTerminalDrawerSize(size: number): void {
  if (
    typeof window === "undefined" ||
    typeof window.localStorage === "undefined"
  ) {
    return;
  }
  try {
    window.localStorage.setItem(
      TERMINAL_DRAWER_STORAGE_KEY,
      JSON.stringify({ size }),
    );
  } catch {
    // Ignore sandbox or storage quota failures cleanly.
  }
}

// Allocates the smallest free stable tab label (`<workspace>`, `<workspace> 2`, ...) without renaming existing tabs.
export function allocateNextTabLabel(
  workspaceName: string,
  existingLabels: readonly string[],
): string {
  const baseName = workspaceName.trim() || "terminal";
  const used = new Set(existingLabels);
  if (!used.has(baseName)) {
    return baseName;
  }
  let index = 2;
  while (used.has(`${baseName} ${index}`)) {
    index += 1;
  }
  return `${baseName} ${index}`;
}

// Extracts a compact shell executable basename for the terminal header strip while preserving full path in tooltips.
export function formatShellDisplayName(shellPath: string): string {
  const trimmed = shellPath.trim();
  if (!trimmed) return "shell";
  const segments = trimmed.split(/[\\/]/).filter((part) => part.length > 0);
  const last = segments[segments.length - 1] ?? trimmed;
  return last.replace(/\.exe$/i, "");
}

// Reads the unstripped raw message from an unknown rejection so machine-readable error codes remain inspectable.
function readRawErrorMessage(error: unknown): string {
  if (typeof error === "string") return error.trim();
  if (error instanceof Error) return error.message.trim();
  return "";
}

// Classifies a backend terminal mutation error into workspace-cap, global-cap, or generic inline notice.
export function classifyTerminalError(error: unknown): TerminalInlineNotice {
  const raw = readRawErrorMessage(error);
  const message = extractErrorMessage(error) ?? "Terminal operation failed";
  if (raw.includes(TERMINAL_WORKSPACE_LIMIT_ERROR_CODE)) {
    return {
      kind: "workspaceLimit",
      message,
    };
  }
  if (raw.includes(TERMINAL_GLOBAL_LIMIT_ERROR_CODE)) {
    return {
      kind: "globalLimit",
      message,
    };
  }
  return {
    kind: "error",
    message,
  };
}

// Returns the workspace terminal slice or an immutable empty default.
export function getWorkspaceTerminalState(
  byWorkspace: Record<string, WorkspaceTerminalState>,
  workspaceId: string | null,
): WorkspaceTerminalState {
  if (!workspaceId) return EMPTY_WORKSPACE_STATE;
  return byWorkspace[workspaceId] ?? EMPTY_WORKSPACE_STATE;
}

// Builds a testable Zustand store bound to an injectable `TerminalStoreTransport`.
export function createTerminalStore(
  transport: TerminalStoreTransport = defaultTerminalTransport,
  initialState?: Partial<
    Pick<TerminalStoreState, "drawerOpen" | "drawerSize" | "byWorkspace">
  >,
): UseBoundStore<StoreApi<TerminalStoreState>> {
  return create<TerminalStoreState>((set, get) => {
    // Updates one workspace slice immutably without disturbing other workspaces.
    const updateWorkspace = (
      workspaceId: string,
      updater: (current: WorkspaceTerminalState) => WorkspaceTerminalState,
    ) => {
      set((state) => {
        const current = state.byWorkspace[workspaceId] ?? EMPTY_WORKSPACE_STATE;
        return {
          byWorkspace: {
            ...state.byWorkspace,
            [workspaceId]: updater(current),
          },
        };
      });
    };

    return {
      drawerOpen: initialState?.drawerOpen ?? false,
      drawerSize:
        initialState?.drawerSize !== undefined
          ? clampTerminalDrawerSize(initialState.drawerSize)
          : loadPersistedTerminalDrawerSize(),
      byWorkspace: initialState?.byWorkspace ?? {},

      setDrawerOpen: (drawerOpen) => set({ drawerOpen }),

      setDrawerSize: (size) => {
        const clamped = clampTerminalDrawerSize(size);
        savePersistedTerminalDrawerSize(clamped);
        set({ drawerSize: clamped });
      },

      openDrawerForWorkspace: async (workspace) => {
        set({ drawerOpen: true });
        if (!workspace) {
          return;
        }
        const synced = await get().syncWorkspaceTerminals(workspace.id);
        const latest = getWorkspaceTerminalState(
          get().byWorkspace,
          workspace.id,
        );
        if (synced.length === 0 && latest.tabs.length === 0) {
          await get().createTab(workspace);
        }
      },

      toggleDrawerForWorkspace: async (workspace) => {
        if (get().drawerOpen) {
          set({ drawerOpen: false });
          return;
        }
        await get().openDrawerForWorkspace(workspace);
      },

      syncWorkspaceTerminals: async (workspaceId) => {
        try {
          const sessions = await transport.listTerminals(workspaceId);
          updateWorkspace(workspaceId, (current) => {
            const activeStillExists =
              current.activeTerminalId !== null &&
              sessions.some((s) => s.terminalId === current.activeTerminalId);
            return {
              ...current,
              tabs: sessions,
              activeTerminalId: activeStillExists
                ? current.activeTerminalId
                : (sessions[0]?.terminalId ?? null),
              creationError: sessions.length > 0 ? null : current.creationError,
            };
          });
          return sessions;
        } catch {
          return getWorkspaceTerminalState(get().byWorkspace, workspaceId).tabs;
        }
      },

      createTab: async (workspace) => {
        const current = getWorkspaceTerminalState(
          get().byWorkspace,
          workspace.id,
        );
        if (current.creating) {
          return null;
        }
        updateWorkspace(workspace.id, (slice) => ({
          ...slice,
          creating: true,
          notice: null,
          creationError: null,
        }));
        try {
          const latestTabs = getWorkspaceTerminalState(
            get().byWorkspace,
            workspace.id,
          ).tabs;
          const label = allocateNextTabLabel(
            workspace.name,
            latestTabs.map((tab) => tab.label),
          );
          const created = await transport.createTerminal({
            workspaceId: workspace.id,
            cwd: null,
            shell: null,
            label,
            cols: null,
            rows: null,
          });
          updateWorkspace(workspace.id, (slice) => {
            const exists = slice.tabs.some(
              (tab) => tab.terminalId === created.terminalId,
            );
            return {
              ...slice,
              creating: false,
              tabs: exists
                ? slice.tabs.map((tab) =>
                    tab.terminalId === created.terminalId ? created : tab,
                  )
                : [...slice.tabs, created],
              activeTerminalId: created.terminalId,
              notice: null,
              creationError: null,
            };
          });
          return created;
        } catch (error) {
          const classified = classifyTerminalError(error);
          updateWorkspace(workspace.id, (slice) => {
            if (slice.tabs.length === 0 && classified.kind === "error") {
              return {
                ...slice,
                creating: false,
                creationError: classified.message,
                notice: null,
              };
            }
            return {
              ...slice,
              creating: false,
              notice: classified,
            };
          });
          return null;
        }
      },

      selectTab: (workspaceId, terminalId) => {
        updateWorkspace(workspaceId, (slice) => {
          if (!slice.tabs.some((tab) => tab.terminalId === terminalId)) {
            return slice;
          }
          return {
            ...slice,
            activeTerminalId: terminalId,
            notice: null,
          };
        });
      },

      closeTab: async (workspaceId, terminalId) => {
        try {
          await transport.closeTerminal(terminalId);
        } catch (error) {
          // Remove locally if backend already closed the session; otherwise surface notice and keep tab.
          const msg = extractErrorMessage(error) ?? "";
          if (
            !msg.includes("不存在") &&
            !msg.toLowerCase().includes("not found")
          ) {
            updateWorkspace(workspaceId, (slice) => ({
              ...slice,
              notice: classifyTerminalError(error),
            }));
            return;
          }
        }
        get().handleSessionClosed(workspaceId, terminalId);
      },

      stopSession: async (workspaceId, terminalId) => {
        try {
          const updated = await transport.stopTerminal(terminalId);
          get().applySessionUpdate(updated);
          return updated;
        } catch (error) {
          updateWorkspace(workspaceId, (slice) => ({
            ...slice,
            notice: classifyTerminalError(error),
          }));
          return null;
        }
      },

      restartSession: async (workspaceId, terminalId) => {
        try {
          const updated = await transport.restartTerminal(terminalId);
          updateWorkspace(workspaceId, (slice) => ({
            ...slice,
            tabs: slice.tabs.map((tab) =>
              tab.terminalId === updated.terminalId ? updated : tab,
            ),
            notice: null,
          }));
          return updated;
        } catch (error) {
          updateWorkspace(workspaceId, (slice) => ({
            ...slice,
            notice: classifyTerminalError(error),
          }));
          return null;
        }
      },

      clearSession: async (workspaceId, terminalId) => {
        try {
          await transport.clearTerminal(terminalId);
        } catch (error) {
          updateWorkspace(workspaceId, (slice) => ({
            ...slice,
            notice: classifyTerminalError(error),
          }));
        }
      },

      applySessionUpdate: (session) => {
        updateWorkspace(session.workspaceId, (slice) => {
          const found = slice.tabs.some(
            (tab) => tab.terminalId === session.terminalId,
          );
          if (!found) {
            return slice;
          }
          return {
            ...slice,
            tabs: slice.tabs.map((tab) =>
              tab.terminalId === session.terminalId ? session : tab,
            ),
          };
        });
      },

      handleSessionClosed: (workspaceId, terminalId) => {
        let shouldCollapseDrawer = false;
        set((state) => {
          const current = state.byWorkspace[workspaceId];
          if (!current) return state;
          const closedIndex = current.tabs.findIndex(
            (tab) => tab.terminalId === terminalId,
          );
          if (closedIndex === -1) return state;
          const remaining = current.tabs.filter(
            (tab) => tab.terminalId !== terminalId,
          );
          let nextActive = current.activeTerminalId;
          if (current.activeTerminalId === terminalId) {
            const fallbackIndex = Math.max(0, closedIndex - 1);
            nextActive = remaining[fallbackIndex]?.terminalId ?? null;
          }
          shouldCollapseDrawer = remaining.length === 0;
          return {
            drawerOpen: shouldCollapseDrawer ? false : state.drawerOpen,
            byWorkspace: {
              ...state.byWorkspace,
              [workspaceId]: {
                ...current,
                tabs: remaining,
                activeTerminalId: nextActive,
                notice: null,
              },
            },
          };
        });
      },

      dismissNotice: (workspaceId) => {
        updateWorkspace(workspaceId, (slice) => ({ ...slice, notice: null }));
      },

      clearCreationError: (workspaceId) => {
        updateWorkspace(workspaceId, (slice) => ({
          ...slice,
          creationError: null,
        }));
      },

      resetForTests: () => {
        set({
          drawerOpen: false,
          drawerSize: DEFAULT_TERMINAL_DRAWER_SIZE,
          byWorkspace: {},
        });
      },
    };
  });
}

export const useTerminalStore = createTerminalStore();
