/**
 * Partitioned conversation timeline: frozen historical turns run inside @tanstack/react-virtual
 * with shared row-height caching, while the active streaming tail turn mounts in normal flow outside
 * virtualization to eliminate per-frame offset jitter. Disables native overflow-anchor, enforces upward
 * user scroll precedence, and restores per-thread scroll + disclosure states without overwriting clamped restores.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { threadViewMemory } from "../threadViewMemory";
import { AssistantMessageRow, UserMessageRow } from "../turn/TurnMessageRows";
import {
  computeNextAnchorOnScroll,
  computePrependedRowCount,
  computePrependedScrollTop,
  type ScrollAnchorState,
  shouldAutoloadOlderHistory,
} from "./scrollAnchor";
import {
  ThreadHistoryBottomBar,
  ThreadHistoryTopBar,
} from "./ThreadHistoryControls";
import {
  partitionTimelineRows,
  resolveAnchoredTimelineRowIndex,
  type TimelineRow,
  type TimelineSearchMatch,
} from "./timelineModel";
import {
  DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
  timelineRowHeightCache,
} from "./timelineRowHeightCache";
import { useTimelineSearchSync } from "./useTimelineSearchSync";

interface ConversationTimelineProps {
  threadId: string;
  rows: readonly TimelineRow[];
  isStreaming: boolean;
  pendingInteractionTurnId: string | null;
  retryDisabled: boolean;
  onRetryTurn: (turnId: string, prompt: string) => void;
  searchQuery: string;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
  jumpNonce: number;
  loadedTurnCount?: number;
  totalTurnCount?: number;
  hasMoreHistory?: boolean;
  hasNewerHistory?: boolean;
  loadingOlder?: boolean;
  loadingNewer?: boolean;
  historyError?: string | null;
  anchoredTurnId?: string | null;
  anchorNonce?: number;
  anchoredRowKind?: "user" | "assistant";
  onClearAnchoredTurn?: () => void;
  onLoadOlderHistory?: () => void;
  onLoadNewerHistory?: () => void;
  onJumpToLatestHistory?: () => void;
}

const UPWARD_SCROLL_KEYS = new Set(["PageUp", "ArrowUp", "Home"]);
const ANCHOR_HIGHLIGHT_CLEAR_MS = 2_400;

// Summarizes an assistant row's streaming content footprint so pinned timelines follow tool/reasoning updates.
function computeRowContentLength(row: TimelineRow | undefined): number {
  if (!row) return 0;
  if (row.kind === "user") return row.text.length;
  let total = row.text.length + row.turn.items.length * 16;
  for (const item of row.turn.items) {
    if (item.kind === "assistant_text" || item.kind === "reasoning") {
      total += item.text.length;
    } else if (item.kind === "tool_call") {
      total +=
        item.title.length +
        (item.output?.length ?? 0) +
        (item.result?.length ?? 0) +
        (item.error?.length ?? 0);
    } else if (item.kind === "plan_update") {
      total += item.steps.length * 8;
    }
  }
  return total;
}

// Partitioned conversation message stage supporting frozen virtualization, normal-flow live tail, and Mod+F search jumps.
export function ConversationTimeline({
  threadId,
  rows,
  isStreaming,
  pendingInteractionTurnId,
  retryDisabled,
  onRetryTurn,
  searchQuery,
  matches,
  activeMatchIndex,
  jumpNonce,
  loadedTurnCount = 0,
  totalTurnCount = 0,
  hasMoreHistory = false,
  hasNewerHistory = false,
  loadingOlder = false,
  loadingNewer = false,
  historyError = null,
  anchoredTurnId = null,
  anchorNonce = 0,
  anchoredRowKind,
  onClearAnchoredTurn,
  onLoadOlderHistory,
  onLoadNewerHistory,
  onJumpToLatestHistory,
}: ConversationTimelineProps) {
  const { t } = useTranslation();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const liveTailRef = useRef<HTMLDivElement | null>(null);
  const lastWidthRef = useRef<number>(0);
  const expectedProgrammaticTopRef = useRef<number | null>(null);
  const programmaticFrameRef = useRef<number | null>(null);
  const pendingRestoreTopRef = useRef<number | null>(null);
  const prevFrozenKeysRef = useRef<readonly string[]>([]);
  const prevTotalSizeRef = useRef<number>(0);
  const prevThreadIdRef = useRef<string>(threadId);
  const suppressAutoloadRef = useRef<boolean>(false);
  const lastScrolledAnchorKeyRef = useRef<string | null>(null);
  const anchorClearTimerRef = useRef<number | null>(null);

  const anchorRef = useRef<ScrollAnchorState>({
    pinnedToBottom: true,
    scrollTop: 0,
  });
  const [pinnedToBottom, setPinnedToBottom] = useState(true);

  const { frozenRows, liveTailRows } = useMemo(
    () => partitionTimelineRows(rows),
    [rows],
  );

  // Index search matches by global rowIndex so both frozen and live-tail rows render highlights in O(matches-in-row).
  const matchesByRow = useMemo(() => {
    const map = new Map<number, TimelineSearchMatch[]>();
    for (const match of matches) {
      const bucket = map.get(match.rowIndex);
      if (bucket) {
        bucket.push(match);
      } else {
        map.set(match.rowIndex, [match]);
      }
    }
    return map;
  }, [matches]);

  const virtualizer = useVirtualizer({
    count: frozenRows.length,
    getScrollElement: () => scrollContainerRef.current,
    getItemKey: (index) => frozenRows[index]?.key ?? index,
    estimateSize: (index) =>
      timelineRowHeightCache.estimate(
        frozenRows[index]?.key,
        DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
      ),
    overscan: 6,
    measureElement: (element) => {
      const measured = element.getBoundingClientRect().height;
      const rowKey = element.getAttribute("data-row-key");
      if (rowKey && measured > 0) {
        timelineRowHeightCache.set(rowKey, measured);
      }
      return measured;
    },
  });

  // Cancels any pending programmatic scroll frame or anchor clear timer when unmounting.
  useEffect(() => {
    return () => {
      if (programmaticFrameRef.current !== null) {
        cancelAnimationFrame(programmaticFrameRef.current);
      }
      if (anchorClearTimerRef.current !== null) {
        window.clearTimeout(anchorClearTimerRef.current);
      }
    };
  }, []);

  // Runs a programmatic scroll adjustment while recording expected scrollTop and optionally preserving saved restore offsets.
  const runProgrammaticScroll = useCallback(
    (
      action: (node: HTMLDivElement) => void,
      nextPinned: boolean,
      options?: { persist?: boolean },
    ) => {
      const node = scrollContainerRef.current;
      if (!node) return;
      if (programmaticFrameRef.current !== null) {
        cancelAnimationFrame(programmaticFrameRef.current);
      }
      action(node);
      const targetTop = node.scrollTop;
      expectedProgrammaticTopRef.current = targetTop;
      anchorRef.current = {
        pinnedToBottom: nextPinned,
        scrollTop: targetTop,
      };
      setPinnedToBottom(nextPinned);
      if (options?.persist !== false) {
        threadViewMemory.saveScroll(threadId, anchorRef.current);
      }
      // Clear expectedProgrammaticTop on the next frame without touching anchorRef so user scrolls are never overwritten.
      programmaticFrameRef.current = requestAnimationFrame(() => {
        expectedProgrammaticTopRef.current = null;
        programmaticFrameRef.current = null;
      });
    },
    [threadId],
  );

  // Immediately unpins automatic bottom-following when the user initiates upward movement.
  const unpinImmediately = useCallback(() => {
    const node = scrollContainerRef.current;
    pendingRestoreTopRef.current = null;
    if (!node || !anchorRef.current.pinnedToBottom) return;
    if (node.scrollHeight <= node.clientHeight) return;
    expectedProgrammaticTopRef.current = null;
    anchorRef.current = { pinnedToBottom: false, scrollTop: node.scrollTop };
    setPinnedToBottom(false);
    threadViewMemory.saveScroll(threadId, anchorRef.current);
  }, [threadId]);

  // Scrolls immediately to the bottom edge and re-pins automatic following.
  const scrollToBottom = useCallback(() => {
    pendingRestoreTopRef.current = null;
    runProgrammaticScroll((node) => {
      node.scrollTop = node.scrollHeight;
    }, true);
  }, [runProgrammaticScroll]);

  // Restores saved scroll anchor on thread switch without overwriting saved offset if layout is still measuring.
  useLayoutEffect(() => {
    const saved = threadViewMemory.getScroll(threadId) ?? {
      pinnedToBottom: true,
      scrollTop: 0,
    };
    pendingRestoreTopRef.current = saved.pinnedToBottom
      ? null
      : saved.scrollTop;
    runProgrammaticScroll(
      (node) => {
        node.scrollTop = saved.pinnedToBottom
          ? node.scrollHeight
          : saved.scrollTop;
        if (!saved.pinnedToBottom && node.scrollTop >= saved.scrollTop - 2) {
          pendingRestoreTopRef.current = null;
        }
      },
      saved.pinnedToBottom,
      { persist: saved.pinnedToBottom },
    );
  }, [runProgrammaticScroll, threadId]);

  // Re-applies a deferred thread-switch scroll restore once measured virtualizer height catches up.
  const totalSize = virtualizer.getTotalSize();
  const frozenRowKeys = useMemo(
    () => frozenRows.map((row) => row.key),
    [frozenRows],
  );

  // Compensates scrollTop by the exact height delta when older history pages prepend ahead of visible rows.
  useLayoutEffect(() => {
    if (prevThreadIdRef.current !== threadId) {
      prevThreadIdRef.current = threadId;
      prevFrozenKeysRef.current = frozenRowKeys;
      prevTotalSizeRef.current = totalSize;
      lastScrolledAnchorKeyRef.current = null;
      return;
    }

    const prependedCount = computePrependedRowCount(
      prevFrozenKeysRef.current,
      frozenRowKeys,
    );
    const deltaHeight = Math.max(0, totalSize - prevTotalSizeRef.current);
    prevFrozenKeysRef.current = frozenRowKeys;
    prevTotalSizeRef.current = totalSize;

    if (
      prependedCount > 0 &&
      deltaHeight > 0 &&
      !anchorRef.current.pinnedToBottom
    ) {
      const node = scrollContainerRef.current;
      if (node) {
        const compensatedTop = computePrependedScrollTop(
          node.scrollTop,
          deltaHeight,
        );
        suppressAutoloadRef.current = true;
        runProgrammaticScroll((el) => {
          el.scrollTop = compensatedTop;
        }, false);
        requestAnimationFrame(() => {
          suppressAutoloadRef.current = false;
        });
      }
    }
  }, [frozenRowKeys, runProgrammaticScroll, threadId, totalSize]);

  // Centers the viewport on an anchor-loaded turn/row (including repeat jumps) and clears stale highlight cleanly.
  useEffect(() => {
    if (!anchoredTurnId) {
      if (anchorClearTimerRef.current !== null) {
        window.clearTimeout(anchorClearTimerRef.current);
        anchorClearTimerRef.current = null;
      }
      return;
    }
    const anchorKey = `${anchoredTurnId}:${anchorNonce}`;
    if (lastScrolledAnchorKeyRef.current === anchorKey) {
      return;
    }
    const targetRowIndex = resolveAnchoredTimelineRowIndex(
      rows,
      anchoredTurnId,
      anchoredRowKind,
      matches,
      activeMatchIndex,
    );
    if (targetRowIndex === -1) return;
    lastScrolledAnchorKeyRef.current = anchorKey;
    pendingRestoreTopRef.current = null;
    runProgrammaticScroll((node) => {
      if (targetRowIndex < frozenRows.length) {
        virtualizer.scrollToIndex(targetRowIndex, { align: "center" });
      } else {
        const rowKey = rows[targetRowIndex]?.key;
        const rowEl = rowKey
          ? node.querySelector<HTMLElement>(`[data-row-key="${rowKey}"]`)
          : null;
        rowEl?.scrollIntoView({ block: "center", behavior: "instant" });
      }
    }, false);

    if (anchorClearTimerRef.current !== null) {
      window.clearTimeout(anchorClearTimerRef.current);
    }
    if (onClearAnchoredTurn) {
      anchorClearTimerRef.current = window.setTimeout(() => {
        anchorClearTimerRef.current = null;
        onClearAnchoredTurn();
      }, ANCHOR_HIGHLIGHT_CLEAR_MS);
    }
  }, [
    activeMatchIndex,
    anchorNonce,
    anchoredRowKind,
    anchoredTurnId,
    frozenRows.length,
    matches,
    onClearAnchoredTurn,
    rows,
    runProgrammaticScroll,
    virtualizer,
  ]);

  useLayoutEffect(() => {
    const targetTop = pendingRestoreTopRef.current;
    if (targetTop === null || anchorRef.current.pinnedToBottom) return;
    void totalSize;
    runProgrammaticScroll(
      (node) => {
        node.scrollTop = targetTop;
        if (node.scrollTop >= targetTop - 2) {
          pendingRestoreTopRef.current = null;
        }
      },
      false,
      { persist: false },
    );
  }, [runProgrammaticScroll, totalSize]);

  // Invalidates measured heights when the scroll viewport width changes materially.
  useEffect(() => {
    const node = scrollContainerRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = Math.round(entries[0]?.contentRect.width ?? 0);
      if (
        width > 0 &&
        lastWidthRef.current > 0 &&
        width !== lastWidthRef.current
      ) {
        timelineRowHeightCache.clear();
        virtualizer.measure();
      }
      if (width > 0) {
        lastWidthRef.current = width;
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [virtualizer]);

  // Tracks live-tail heights into timelineRowHeightCache (for smooth freeze transitions) and follows bottom while pinned.
  const liveTailCount = liveTailRows.length;
  useEffect(() => {
    const tailNode = liveTailRef.current;
    if (
      !tailNode ||
      liveTailCount === 0 ||
      typeof ResizeObserver === "undefined"
    ) {
      return;
    }
    const syncTailHeights = () => {
      const rowElements = tailNode.querySelectorAll<HTMLElement>(
        "[data-live-tail='true'][data-row-key]",
      );
      for (const element of rowElements) {
        const key = element.getAttribute("data-row-key");
        const height = element.getBoundingClientRect().height;
        if (key && height > 0) {
          timelineRowHeightCache.set(key, height);
        }
      }
      if (anchorRef.current.pinnedToBottom) {
        runProgrammaticScroll((node) => {
          node.scrollTop = node.scrollHeight;
        }, true);
      }
    };
    syncTailHeights();
    const observer = new ResizeObserver(syncTailHeights);
    observer.observe(tailNode);
    return () => observer.disconnect();
  }, [liveTailCount, runProgrammaticScroll]);

  // Keeps pinned timelines glued to the bottom edge as rows stream in or grow after DOM height measurement.
  const lastRow = rows[rows.length - 1];
  const lastRowKey = lastRow?.key ?? "";
  const lastRowTextLength = computeRowContentLength(lastRow);
  const lastRowStatus = lastRow?.kind === "assistant" ? lastRow.status : "";

  useLayoutEffect(() => {
    if (!anchorRef.current.pinnedToBottom || rows.length === 0) return;
    void lastRowKey;
    void lastRowTextLength;
    void lastRowStatus;
    void totalSize;
    runProgrammaticScroll((node) => {
      node.scrollTop = node.scrollHeight;
    }, true);
  }, [
    lastRowKey,
    lastRowStatus,
    lastRowTextLength,
    rows.length,
    runProgrammaticScroll,
    totalSize,
  ]);

  // Unpins immediately on upward keyboard navigation inside the timeline viewport while yielding to CJK IME.
  useEffect(() => {
    const node = scrollContainerRef.current;
    if (!node) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (UPWARD_SCROLL_KEYS.has(event.key)) {
        unpinImmediately();
      }
    };
    node.addEventListener("keydown", onKeyDown);
    return () => node.removeEventListener("keydown", onKeyDown);
  }, [unpinImmediately]);

  const virtualItems = virtualizer.getVirtualItems();
  const virtualWindowKey = virtualItems.map((item) => item.index).join(",");

  const showMarkdownFallbackRing = useTimelineSearchSync({
    threadId,
    scrollContainerRef,
    virtualizer,
    frozenCount: frozenRows.length,
    rows,
    liveTailCount,
    virtualWindowKey,
    searchQuery,
    matches,
    activeMatchIndex,
    jumpNonce,
    runProgrammaticScroll,
  });

  // Unpins immediately on upward wheel gestures so streaming deltas never pull the user back down.
  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (event.deltaY < 0) {
      unpinImmediately();
    }
  };

  // Updates scroll anchoring state and persists per-thread reading position on user scrolls.
  const handleScroll = () => {
    const node = scrollContainerRef.current;
    if (!node) return;
    const expectedTop = expectedProgrammaticTopRef.current;
    const isProgrammatic =
      expectedTop !== null && Math.abs(node.scrollTop - expectedTop) <= 2;
    if (!isProgrammatic) {
      pendingRestoreTopRef.current = null;
      if (anchoredTurnId && onClearAnchoredTurn) {
        if (anchorClearTimerRef.current !== null) {
          window.clearTimeout(anchorClearTimerRef.current);
          anchorClearTimerRef.current = null;
        }
        onClearAnchoredTurn();
      }
    }
    const next = computeNextAnchorOnScroll(
      anchorRef.current,
      {
        scrollTop: node.scrollTop,
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight,
      },
      expectedTop,
    );
    if (!next.pinnedToBottom) {
      expectedProgrammaticTopRef.current = null;
    }
    anchorRef.current = next;
    setPinnedToBottom(next.pinnedToBottom);
    if (pendingRestoreTopRef.current === null) {
      threadViewMemory.saveScroll(threadId, next);
    }
    if (
      !isProgrammatic &&
      !suppressAutoloadRef.current &&
      onLoadOlderHistory &&
      shouldAutoloadOlderHistory(
        {
          scrollTop: node.scrollTop,
          clientHeight: node.clientHeight,
          scrollHeight: node.scrollHeight,
        },
        hasMoreHistory,
        loadingOlder,
      )
    ) {
      onLoadOlderHistory();
    }
  };

  // Renders either a user bubble or an assistant turn row with matched search highlights.
  const renderTimelineRow = (row: TimelineRow, rowIndex: number) => {
    const rowMatches = matchesByRow.get(rowIndex) ?? [];
    if (row.kind === "user") {
      return (
        <UserMessageRow
          threadId={threadId}
          text={row.text}
          attachments={row.attachments}
          references={row.references}
          searchQuery={searchQuery}
          matches={rowMatches}
          activeMatchIndex={activeMatchIndex}
        />
      );
    }
    return (
      <AssistantMessageRow
        threadId={threadId}
        turn={row.turn}
        hasPendingInteraction={pendingInteractionTurnId === row.turnId}
        canRetry={row.canRetry}
        retryDisabled={retryDisabled}
        onRetryTurn={onRetryTurn}
        matches={rowMatches}
        activeMatchIndex={activeMatchIndex}
        showRowHighlightRing={showMarkdownFallbackRing}
      />
    );
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        data-testid="conversation-timeline"
        className="doot-timeline-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5"
      >
        {onLoadOlderHistory && (
          <ThreadHistoryTopBar
            loadedTurnCount={loadedTurnCount}
            totalTurnCount={totalTurnCount}
            hasMoreHistory={hasMoreHistory}
            loadingOlder={loadingOlder}
            historyError={historyError}
            onLoadOlder={onLoadOlderHistory}
          />
        )}

        {frozenRows.length > 0 && (
          <div
            data-testid="timeline-frozen-history"
            className="relative mx-auto w-full max-w-3xl"
            style={{ height: `${totalSize}px` }}
          >
            {virtualItems.map((virtualRow) => {
              const row = frozenRows[virtualRow.index];
              if (!row) return null;
              const isAnchored =
                anchoredTurnId !== null && row.turnId === anchoredTurnId;
              return (
                <div
                  key={row.key}
                  ref={virtualizer.measureElement}
                  data-index={virtualRow.index}
                  data-row-key={row.key}
                  data-anchored-turn={isAnchored ? "true" : undefined}
                  className={cn(
                    "absolute top-0 left-0 w-full pb-4",
                    isAnchored && "rounded-xl ring-2 ring-ring",
                  )}
                  style={{
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  {renderTimelineRow(row, virtualRow.index)}
                </div>
              );
            })}
          </div>
        )}

        {liveTailRows.length > 0 && (
          <div
            ref={liveTailRef}
            data-testid="timeline-live-tail"
            className="mx-auto flex w-full max-w-3xl flex-col"
          >
            {liveTailRows.map(({ row, rowIndex }) => {
              const isAnchored =
                anchoredTurnId !== null && row.turnId === anchoredTurnId;
              return (
                <div
                  key={row.key}
                  data-index={rowIndex}
                  data-row-key={row.key}
                  data-live-tail="true"
                  data-anchored-turn={isAnchored ? "true" : undefined}
                  className={cn(
                    "w-full pb-4",
                    isAnchored && "rounded-xl ring-2 ring-ring",
                  )}
                >
                  {renderTimelineRow(row, rowIndex)}
                </div>
              );
            })}
          </div>
        )}

        {onLoadNewerHistory && onJumpToLatestHistory && (
          <ThreadHistoryBottomBar
            hasNewerHistory={hasNewerHistory}
            loadingNewer={loadingNewer}
            onLoadNewer={onLoadNewerHistory}
            onJumpToLatest={onJumpToLatestHistory}
          />
        )}
      </div>

      {!pinnedToBottom && rows.length > 0 && (
        <div className="pointer-events-none absolute right-0 bottom-3 left-0 flex justify-center">
          <button
            type="button"
            data-testid="scroll-to-bottom-button"
            onClick={scrollToBottom}
            className="pointer-events-auto inline-flex h-8 items-center gap-1.5 rounded-full border border-border bg-popover px-3 text-ui-control text-popover-foreground shadow-composer-soft transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {isStreaming && <span className="size-1.5 rounded-full bg-info" />}
            <ArrowDown className="size-3.5 text-muted-foreground" />
            <span>
              {isStreaming
                ? t("thread.scrollToBottomStreaming")
                : t("thread.scrollToBottom")}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
