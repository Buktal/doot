/**
 * Lightweight store queuing cross-tab "Reveal in File Tree" requests within `workspace-pane`
 * so the Changes view can jump into `WorkspaceFilesPane` without coupling `workspaceGitStore` to shell tabs.
 */

import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

export interface PendingFileTreeReveal {
  workspaceId: string;
  path: string;
  nonce: number;
}

export interface FileTreeRevealStoreState {
  pendingReveal: PendingFileTreeReveal | null;
  requestReveal: (workspaceId: string, relativePath: string) => void;
  clearPendingReveal: (nonce?: number) => void;
  reset: () => void;
}

// Creates an isolated file-tree reveal queue store with monotonic request nonces.
export function createFileTreeRevealStore() {
  let nextNonce = 0;
  return createStore<FileTreeRevealStoreState>((set) => ({
    pendingReveal: null,

    // Enqueues an ancestor-expanding file-tree reveal for one workspace-relative path.
    requestReveal: (workspaceId, relativePath) => {
      if (!workspaceId || !relativePath) return;
      nextNonce += 1;
      const nonce = nextNonce;
      set({
        pendingReveal: {
          workspaceId,
          path: relativePath,
          nonce,
        },
      });
    },

    // Clears the queued reveal once `WorkspaceFilesPane` has consumed it.
    clearPendingReveal: (nonce) =>
      set((state) => {
        if (!state.pendingReveal) return state;
        if (nonce !== undefined && state.pendingReveal.nonce !== nonce) {
          return state;
        }
        return { pendingReveal: null };
      }),

    // Resets pending reveal state cleanly (used in tests).
    reset: () => set({ pendingReveal: null }),
  }));
}

/** Singleton reveal queue shared between Changes and Files tabs inside `workspace-pane`. */
export const fileTreeRevealStore = createFileTreeRevealStore();

// React selector hook bound to `fileTreeRevealStore`.
export function useFileTreeRevealStore<T>(
  selector: (state: FileTreeRevealStoreState) => T,
): T {
  return useStore(fileTreeRevealStore, selector);
}
