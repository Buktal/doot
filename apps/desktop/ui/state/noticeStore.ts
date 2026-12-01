/**
 * Dedicated Zustand store owning top-level error and confirmation notice banners,
 * including automatic 5-second notice dismissal and centralized unknown-error formatting.
 */

import { create } from "zustand";
import type { TranslationKey } from "@/lib/i18n";
import { extractErrorMessage } from "@/lib/utils";

/** Duration before a transient status notice automatically dismisses. */
export const NOTICE_AUTO_DISMISS_MS = 5_000;

export interface NoticeStoreState {
  errorKey: TranslationKey | null;
  errorMessage: string | null;
  noticeMessage: string | null;
  setErrorKey: (key: TranslationKey | null) => void;
  setErrorMessage: (message: string | null) => void;
  setErrorFromUnknown: (error: unknown, fallbackKey: TranslationKey) => void;
  dismissError: () => void;
  setNoticeMessage: (message: string | null) => void;
  dismissNotice: () => void;
  reset: () => void;
}

let noticeDismissTimer: ReturnType<typeof setTimeout> | null = null;

// Clears any active notice auto-dismiss timeout safely across desktop and headless runtimes.
function clearNoticeDismissTimer(): void {
  if (noticeDismissTimer !== null) {
    clearTimeout(noticeDismissTimer);
    noticeDismissTimer = null;
  }
}

// Schedules automatic dismissal for the current transient notice banner.
function scheduleNoticeDismiss(
  dismiss: () => void,
  delayMs: number = NOTICE_AUTO_DISMISS_MS,
): void {
  clearNoticeDismissTimer();
  noticeDismissTimer = setTimeout(() => {
    noticeDismissTimer = null;
    dismiss();
  }, delayMs);
}

// Zustand store managing top-level error and transient notice banners with self-owned auto-dismissal.
export const useNoticeStore = create<NoticeStoreState>((set, get) => ({
  errorKey: null,
  errorMessage: null,
  noticeMessage: null,

  // Surfaces a controlled localized error banner for recoverable host IPC failures.
  setErrorKey: (errorKey) => set({ errorKey, errorMessage: null }),

  // Surfaces a numbered runtime error returned directly by the Rust host.
  setErrorMessage: (errorMessage) => set({ errorKey: null, errorMessage }),

  // Extracts a host-numbered error message when available, falling back to a localized static key otherwise.
  setErrorFromUnknown: (error, fallbackKey) => {
    const message = extractErrorMessage(error);
    set({
      errorKey: message ? null : fallbackKey,
      errorMessage: message || null,
    });
  },

  // Clears the controlled inline error banner.
  dismissError: () => set({ errorKey: null, errorMessage: null }),

  // Surfaces a transient confirmation notice and arms its 5-second auto-dismiss timer.
  setNoticeMessage: (noticeMessage) => {
    clearNoticeDismissTimer();
    set({ noticeMessage });
    if (noticeMessage) {
      scheduleNoticeDismiss(() => {
        if (get().noticeMessage === noticeMessage) {
          set({ noticeMessage: null });
        }
      });
    }
  },

  // Clears the inline confirmation notice banner and cancels any pending auto-dismiss timer.
  dismissNotice: () => {
    clearNoticeDismissTimer();
    set({ noticeMessage: null });
  },

  // Resets all banner state and cancels timers cleanly (primarily for test isolation).
  reset: () => {
    clearNoticeDismissTimer();
    set({ errorKey: null, errorMessage: null, noticeMessage: null });
  },
}));
