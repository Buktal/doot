/**
 * Vanilla Zustand store encapsulating read-only workspace file preview loading with
 * monotonic generation-token cancellation so rapid file switches, workspace switches,
 * and refresh-nonce bumps strictly discard stale in-flight responses and errors.
 */

import type { WorkspaceFilePreview } from "@pamu/contracts";
import { createStore } from "zustand/vanilla";
import { readWorkspaceFilePreview } from "@/agent/client";
import {
  classifyWorkspaceFilePreview,
  type PreviewViewMode,
  sanitizePreviewErrorMessage,
} from "./filePreviewModel";

export interface WorkspaceFilePreviewTransport {
  readWorkspaceFilePreview: (params: {
    workspaceId: string;
    relativePath: string;
  }) => Promise<WorkspaceFilePreview>;
}

export interface LoadFilePreviewParams {
  workspaceId: string;
  workspacePath?: string | null;
  relativePath: string | null;
  refreshNonce?: number;
}

export interface WorkspaceFilePreviewStoreState {
  workspaceId: string | null;
  relativePath: string | null;
  refreshNonce: number;
  preview: WorkspaceFilePreview | null;
  loading: boolean;
  error: string | null;
  viewMode: PreviewViewMode;
  loadPreview: (
    params: LoadFilePreviewParams,
  ) => Promise<WorkspaceFilePreview | null>;
  setViewMode: (mode: PreviewViewMode) => void;
  cancelInFlight: () => void;
  reset: () => void;
}

const defaultTransport: WorkspaceFilePreviewTransport = {
  readWorkspaceFilePreview,
};

// Creates an isolated file-preview loader store with monotonic generation cancellation.
export function createWorkspaceFilePreviewStore(
  transport: WorkspaceFilePreviewTransport = defaultTransport,
) {
  let requestGen = 0;

  return createStore<WorkspaceFilePreviewStoreState>((set) => ({
    workspaceId: null,
    relativePath: null,
    refreshNonce: 0,
    preview: null,
    loading: false,
    error: null,
    viewMode: "rendered",

    // Loads one bounded read-only file preview while discarding any superseded in-flight response.
    loadPreview: async ({
      workspaceId,
      workspacePath,
      relativePath,
      refreshNonce = 0,
    }) => {
      requestGen += 1;
      const expectedGen = requestGen;

      if (!relativePath) {
        set({
          workspaceId,
          relativePath: null,
          refreshNonce,
          preview: null,
          loading: false,
          error: null,
        });
        return null;
      }

      set({
        workspaceId,
        relativePath,
        refreshNonce,
        loading: true,
        error: null,
      });

      try {
        const result = await transport.readWorkspaceFilePreview({
          workspaceId,
          relativePath,
        });
        if (requestGen !== expectedGen) {
          return null;
        }
        const classified = classifyWorkspaceFilePreview(result);
        set((state) => ({
          preview: result,
          loading: false,
          error: null,
          viewMode:
            classified.kind === "markdown" || classified.kind === "svg"
              ? classified.defaultMode
              : state.viewMode,
        }));
        return result;
      } catch (error) {
        if (requestGen !== expectedGen) {
          return null;
        }
        set({
          preview: null,
          loading: false,
          error: sanitizePreviewErrorMessage(error, workspacePath),
        });
        return null;
      }
    },

    // Updates the rendered/source toggle for Markdown and safe SVG previews.
    setViewMode: (viewMode) => set({ viewMode }),

    // Invalidates any in-flight preview request (e.g. on component unmount or effect cleanup).
    cancelInFlight: () => {
      requestGen += 1;
    },

    // Cancels in-flight requests and resets all preview state cleanly.
    reset: () => {
      requestGen += 1;
      set({
        workspaceId: null,
        relativePath: null,
        refreshNonce: 0,
        preview: null,
        loading: false,
        error: null,
        viewMode: "rendered",
      });
    },
  }));
}
