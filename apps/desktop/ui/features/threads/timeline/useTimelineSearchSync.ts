/**
 * Coordinates Mod+F search jumps (expanding collapsed work folds / activity groups and scrolling
 * frozen or live-tail targets into view) and non-destructive CSS Custom Highlight painting across
 * mounted Markdown segments, including async Shiki token updates and newly expanded work folds.
 */
import type { Virtualizer } from "@tanstack/react-virtual";
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { threadViewMemory } from "../threadViewMemory";
import {
  applyMarkdownFindHighlights,
  clearMarkdownFindHighlights,
} from "./markdownFindHighlight";
import type { TimelineRow, TimelineSearchMatch } from "./timelineModel";

interface UseTimelineSearchSyncParams {
  threadId: string;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  frozenCount: number;
  rows: readonly TimelineRow[];
  liveTailCount: number;
  virtualWindowKey: string;
  searchQuery: string;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
  jumpNonce: number;
  runProgrammaticScroll: (
    action: (node: HTMLDivElement) => void,
    nextPinned: boolean,
    options?: { persist?: boolean },
  ) => void;
}

// Escapes an attribute value safely for querySelector across both browser and test environments.
function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

// Counts the ordinal occurrence of activeMatch within its (rowKey, targetId) Markdown segment.
function countOccurrenceInTarget(
  matches: readonly TimelineSearchMatch[],
  activeMatch: TimelineSearchMatch,
): number {
  let ordinal = 0;
  for (const match of matches) {
    if (match.matchIndex === activeMatch.matchIndex) break;
    if (
      match.rowKey === activeMatch.rowKey &&
      match.targetKind === activeMatch.targetKind &&
      match.targetId === activeMatch.targetId
    ) {
      ordinal += 1;
    }
  }
  return ordinal;
}

// Drives Mod+F jump choreography and keeps CSS Custom Highlights live across Shiki and disclosure DOM updates.
export function useTimelineSearchSync({
  threadId,
  scrollContainerRef,
  virtualizer,
  frozenCount,
  rows,
  liveTailCount,
  virtualWindowKey,
  searchQuery,
  matches,
  activeMatchIndex,
  jumpNonce,
  runProgrammaticScroll,
}: UseTimelineSearchSyncParams): boolean {
  const [showMarkdownFallbackRing, setShowMarkdownFallbackRing] =
    useState(false);
  const searchJumpFrameRef = useRef<number | null>(null);
  const mutationFrameRef = useRef<number | null>(null);

  const matchesRef = useRef(matches);
  const activeMatchIndexRef = useRef(activeMatchIndex);
  const frozenCountRef = useRef(frozenCount);
  const searchQueryRef = useRef(searchQuery);
  matchesRef.current = matches;
  activeMatchIndexRef.current = activeMatchIndex;
  frozenCountRef.current = frozenCount;
  searchQueryRef.current = searchQuery;

  // Repaints CSS Custom Highlights from the latest mounted Markdown DOM and updates fallback ring state.
  const syncHighlightsNow = useCallback(() => {
    const trimmed = searchQueryRef.current.trim();
    if (trimmed.length === 0) {
      clearMarkdownFindHighlights();
      setShowMarkdownFallbackRing(false);
      return;
    }

    const currentMatches = matchesRef.current;
    const currentIndex = activeMatchIndexRef.current;
    const activeMatch =
      currentIndex >= 0 ? currentMatches[currentIndex] : undefined;
    const activeTarget =
      activeMatch && activeMatch.targetKind === "assistant_text"
        ? {
            rowKey: activeMatch.rowKey,
            targetId: activeMatch.targetId,
            occurrenceInTarget: countOccurrenceInTarget(
              currentMatches,
              activeMatch,
            ),
          }
        : null;

    const result = applyMarkdownFindHighlights(
      scrollContainerRef.current,
      trimmed,
      activeTarget,
    );
    const needsFallback =
      !result.supported || (activeTarget !== null && !result.activeHighlighted);
    setShowMarkdownFallbackRing(needsFallback);
  }, [scrollContainerRef]);

  // Cancels pending search animation frames and clears CSS highlights on unmount.
  useEffect(() => {
    return () => {
      if (searchJumpFrameRef.current !== null) {
        cancelAnimationFrame(searchJumpFrameRef.current);
      }
      if (mutationFrameRef.current !== null) {
        cancelAnimationFrame(mutationFrameRef.current);
      }
      clearMarkdownFindHighlights();
    };
  }, []);

  // Expands collapsed match ancestors, scrolls to frozen or live-tail target row, and centers the exact matched item.
  useEffect(() => {
    if (jumpNonce === 0) return;
    const activeIndex = activeMatchIndexRef.current;
    const activeMatch =
      activeIndex >= 0 ? matchesRef.current[activeIndex] : undefined;
    if (!activeMatch) return;

    if (searchJumpFrameRef.current !== null) {
      cancelAnimationFrame(searchJumpFrameRef.current);
      searchJumpFrameRef.current = null;
    }

    const didExpand =
      activeMatch.expandKeys.length > 0
        ? threadViewMemory.expandDisclosures(threadId, activeMatch.expandKeys)
        : false;

    runProgrammaticScroll((node) => {
      if (activeMatch.rowIndex < frozenCountRef.current) {
        virtualizer.scrollToIndex(activeMatch.rowIndex, { align: "center" });
      } else {
        const rowEl = node.querySelector<HTMLElement>(
          `[data-row-key="${escapeAttrValue(activeMatch.rowKey)}"]`,
        );
        rowEl?.scrollIntoView({ block: "center", behavior: "instant" });
      }
    }, false);

    // Wait for virtualizer mount and optional disclosure expansion before centering the exact target and syncing highlights.
    const focusTarget = () => {
      const node = scrollContainerRef.current;
      if (!node) return;
      const selector = activeMatch.targetId
        ? `[data-row-key="${escapeAttrValue(activeMatch.rowKey)}"] [data-search-target-id="${escapeAttrValue(activeMatch.targetId)}"]`
        : `[data-row-key="${escapeAttrValue(activeMatch.rowKey)}"]`;
      const targetEl = node.querySelector<HTMLElement>(selector);
      if (targetEl) {
        runProgrammaticScroll(() => {
          targetEl.scrollIntoView({ block: "center", behavior: "instant" });
        }, false);
      }
      syncHighlightsNow();
    };

    searchJumpFrameRef.current = requestAnimationFrame(() => {
      if (didExpand) {
        searchJumpFrameRef.current = requestAnimationFrame(() => {
          searchJumpFrameRef.current = null;
          focusTarget();
        });
      } else {
        searchJumpFrameRef.current = null;
        focusTarget();
      }
    });
  }, [
    jumpNonce,
    runProgrammaticScroll,
    scrollContainerRef,
    syncHighlightsNow,
    threadId,
    virtualizer,
  ]);

  // Synchronously paints highlights whenever query, matches, rows, or virtual window change.
  useLayoutEffect(() => {
    void activeMatchIndex;
    void liveTailCount;
    void matches;
    void rows;
    void searchQuery;
    void virtualWindowKey;
    syncHighlightsNow();
  }, [
    activeMatchIndex,
    liveTailCount,
    matches,
    rows,
    searchQuery,
    syncHighlightsNow,
    virtualWindowKey,
  ]);

  // Re-applies CSS Custom Highlights when async Shiki highlighting or expanded work folds mutate mounted DOM during active search.
  const hasSearchQuery = searchQuery.trim().length > 0;
  useEffect(() => {
    const node = scrollContainerRef.current;
    if (!hasSearchQuery || !node || typeof MutationObserver === "undefined") {
      return;
    }
    const observer = new MutationObserver(() => {
      if (mutationFrameRef.current !== null) return;
      mutationFrameRef.current = requestAnimationFrame(() => {
        mutationFrameRef.current = null;
        syncHighlightsNow();
      });
    });
    observer.observe(node, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      if (mutationFrameRef.current !== null) {
        cancelAnimationFrame(mutationFrameRef.current);
        mutationFrameRef.current = null;
      }
    };
  }, [hasSearchQuery, scrollContainerRef, syncHighlightsNow]);

  return showMarkdownFallbackRing;
}
