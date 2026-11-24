/**
 * Scroll anchoring rules and bounded per-thread scroll memory for the virtualized conversation list.
 * Guarantees upward reading (via wheel, scrollbar drag, or keyboard) is never hijacked by streaming deltas.
 */
import { MAX_CACHED_THREADS, setBoundedMapEntry } from "@/lib/utils";

/** Distance in pixels from the bottom edge within which the timeline counts as pinned to bottom. */
export const BOTTOM_PIN_THRESHOLD_PX = 36;

/** Pixel tolerance for recognizing a scroll event that matches our own programmatic scrollTop assignment. */
const PROGRAMMATIC_SCROLL_TOLERANCE_PX = 2;

export interface ScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export interface ScrollAnchorState {
  pinnedToBottom: boolean;
  scrollTop: number;
}

// Determines whether a scroll container is positioned within the bottom pin threshold.
export function isNearBottom(
  metrics: ScrollMetrics,
  thresholdPx: number = BOTTOM_PIN_THRESHOLD_PX,
): boolean {
  const distanceFromBottom =
    metrics.scrollHeight - (metrics.scrollTop + metrics.clientHeight);
  return distanceFromBottom <= thresholdPx;
}

// Computes the next scroll anchor state without letting programmatic auto-scroll mask genuine upward user scrolls.
export function computeNextAnchorOnScroll(
  previous: ScrollAnchorState,
  metrics: ScrollMetrics,
  expectedProgrammaticScrollTop: number | null,
): ScrollAnchorState {
  // Only treat an event as programmatic when scrollTop matches the exact target we just assigned.
  if (
    expectedProgrammaticScrollTop !== null &&
    Math.abs(metrics.scrollTop - expectedProgrammaticScrollTop) <=
      PROGRAMMATIC_SCROLL_TOLERANCE_PX
  ) {
    return {
      pinnedToBottom: previous.pinnedToBottom,
      scrollTop: metrics.scrollTop,
    };
  }

  if (isNearBottom(metrics)) {
    return {
      pinnedToBottom: true,
      scrollTop: metrics.scrollTop,
    };
  }

  // If currently pinned and scrollTop did not move upward, content grew from streaming—stay pinned.
  if (previous.pinnedToBottom && metrics.scrollTop >= previous.scrollTop - 1) {
    return {
      pinnedToBottom: true,
      scrollTop: metrics.scrollTop,
    };
  }

  // User scrolled upward away from bottom (wheel, drag, or keyboard): stay unpinned until returning near bottom.
  return {
    pinnedToBottom: false,
    scrollTop: metrics.scrollTop,
  };
}

/**
 * Bounded LRU memory preserving per-thread scroll anchor and reading offset across thread switches.
 */
export class ThreadScrollMemory {
  private readonly positions = new Map<string, ScrollAnchorState>();

  constructor(private readonly maxEntries: number = MAX_CACHED_THREADS) {}

  // Persists a thread's scroll anchor state and evicts the least recently visited thread beyond the cap.
  save(threadId: string, state: ScrollAnchorState): void {
    setBoundedMapEntry(this.positions, threadId, state, this.maxEntries);
  }

  // Retrieves the last saved scroll anchor state for a thread if still cached.
  get(threadId: string): ScrollAnchorState | undefined {
    return this.positions.get(threadId);
  }
}

/** Shared bounded scroll memory across thread switches within the desktop renderer session. */
export const threadScrollMemory = new ThreadScrollMemory(MAX_CACHED_THREADS);
