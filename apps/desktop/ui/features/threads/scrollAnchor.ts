/**
 * Pure scroll anchoring rules for the partitioned conversation timeline.
 * Gives upward user movement strict precedence over bottom pinning while tolerating
 * content shrinkage that clamps scrollTop at the exact bottom edge.
 */

/** Distance in pixels from the bottom edge within which the timeline counts as pinned to bottom. */
export const BOTTOM_PIN_THRESHOLD_PX = 36;

/** Pixel tolerance for recognizing a scroll event that matches our own programmatic scrollTop assignment. */
const PROGRAMMATIC_SCROLL_TOLERANCE_PX = 2;

/** Maximum distance from bottom that still counts as a browser clamp when pinned content shrinks. */
const SHRINK_CLAMP_BOTTOM_TOLERANCE_PX = 2;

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

// Computes the next scroll anchor state while giving upward user movement strict precedence over bottom pinning.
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

  // Upward movement immediately unpins, unless content shrank while pinned and the browser clamped to the exact bottom edge.
  if (metrics.scrollTop < previous.scrollTop - 1) {
    if (
      previous.pinnedToBottom &&
      isNearBottom(metrics, SHRINK_CLAMP_BOTTOM_TOLERANCE_PX)
    ) {
      return {
        pinnedToBottom: true,
        scrollTop: metrics.scrollTop,
      };
    }
    return {
      pinnedToBottom: false,
      scrollTop: metrics.scrollTop,
    };
  }

  // If currently pinned and scrollTop did not move upward, content grew from streaming—stay pinned.
  if (previous.pinnedToBottom) {
    return {
      pinnedToBottom: true,
      scrollTop: metrics.scrollTop,
    };
  }

  // When already unpinned, only re-pin on deliberate downward scrolling that reaches the bottom zone.
  if (metrics.scrollTop > previous.scrollTop && isNearBottom(metrics)) {
    return {
      pinnedToBottom: true,
      scrollTop: metrics.scrollTop,
    };
  }

  return {
    pinnedToBottom: false,
    scrollTop: metrics.scrollTop,
  };
}
