/**
 * Unmounting virtualized conversation timeline powered by @tanstack/react-virtual with shared row-height caching and scroll anchoring.
 * Preserves upward reading positions during streaming, restores per-thread scroll offsets without clamping, and jumps to off-screen Mod+F matches.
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
import {
  computeNextAnchorOnScroll,
  type ScrollAnchorState,
  threadScrollMemory,
} from "./scrollAnchor";
import { AssistantMessageRow, UserMessageRow } from "./TurnMessageRows";
import type { TimelineRow, TimelineSearchMatch } from "./timelineModel";
import {
  DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
  timelineRowHeightCache,
} from "./timelineRowHeightCache";

interface ConversationTimelineProps {
  threadId: string;
  rows: readonly TimelineRow[];
  isStreaming: boolean;
  pendingInteractionTurnId: string | null;
  retryDisabled: boolean;
  onRetryTurn: (turnId: string, prompt: string) => void;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
  jumpNonce: number;
}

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

// Virtualized conversation message stage supporting scroll anchoring, shared row-height caching, and explicit search jumps.
export function ConversationTimeline({
  threadId,
  rows,
  isStreaming,
  pendingInteractionTurnId,
  retryDisabled,
  onRetryTurn,
  matches,
  activeMatchIndex,
  jumpNonce,
}: ConversationTimelineProps) {
  const { t } = useTranslation();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const lastWidthRef = useRef<number>(0);
  const expectedProgrammaticTopRef = useRef<number | null>(null);
  const programmaticFrameRef = useRef<number | null>(null);
  const matchesRef = useRef(matches);
  const activeMatchIndexRef = useRef(activeMatchIndex);
  matchesRef.current = matches;
  activeMatchIndexRef.current = activeMatchIndex;

  const anchorRef = useRef<ScrollAnchorState>({
    pinnedToBottom: true,
    scrollTop: 0,
  });
  const [pinnedToBottom, setPinnedToBottom] = useState(true);

  // Index search matches by rowIndex so each mounted virtual row renders highlights in O(matches-in-row).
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
    count: rows.length,
    getScrollElement: () => scrollContainerRef.current,
    getItemKey: (index) => rows[index]?.key ?? index,
    estimateSize: (index) =>
      timelineRowHeightCache.estimate(
        rows[index]?.key,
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

  // Cancels any pending programmatic scroll frame when unmounting.
  useEffect(() => {
    return () => {
      if (programmaticFrameRef.current !== null) {
        cancelAnimationFrame(programmaticFrameRef.current);
      }
    };
  }, []);

  // Runs a programmatic scroll adjustment while recording the exact expected scrollTop without overwriting later user unpins.
  const runProgrammaticScroll = useCallback(
    (action: (node: HTMLDivElement) => void, nextPinned: boolean) => {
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
      threadScrollMemory.save(threadId, anchorRef.current);
      // Clear expectedProgrammaticTop on the next frame without touching anchorRef so user scrolls are never overwritten.
      programmaticFrameRef.current = requestAnimationFrame(() => {
        expectedProgrammaticTopRef.current = null;
        programmaticFrameRef.current = null;
      });
    },
    [threadId],
  );

  // Scrolls immediately to the bottom edge and re-pins automatic following.
  const scrollToBottom = useCallback(() => {
    runProgrammaticScroll((node) => {
      node.scrollTop = node.scrollHeight;
    }, true);
  }, [runProgrammaticScroll]);

  // Restores saved scroll anchor whenever switching active threads (retaining shared measured heights).
  useLayoutEffect(() => {
    const saved = threadScrollMemory.get(threadId) ?? {
      pinnedToBottom: true,
      scrollTop: 0,
    };
    runProgrammaticScroll((node) => {
      node.scrollTop = saved.pinnedToBottom
        ? node.scrollHeight
        : saved.scrollTop;
    }, saved.pinnedToBottom);
  }, [runProgrammaticScroll, threadId]);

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

  // Keep pinned timelines glued to the bottom edge as rows stream in or grow after DOM height measurement.
  const totalSize = virtualizer.getTotalSize();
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

  // Scrolls the virtualizer to the active Mod+F match only on explicit user search actions (jumpNonce).
  useEffect(() => {
    if (jumpNonce === 0) return;
    const activeIndex = activeMatchIndexRef.current;
    const activeMatch =
      activeIndex >= 0 ? matchesRef.current[activeIndex] : undefined;
    if (!activeMatch) return;

    runProgrammaticScroll(() => {
      virtualizer.scrollToIndex(activeMatch.rowIndex, { align: "center" });
    }, false);
  }, [jumpNonce, runProgrammaticScroll, virtualizer]);

  // Unpins immediately on upward wheel gestures so streaming deltas never pull the user back down.
  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (event.deltaY < 0 && anchorRef.current.pinnedToBottom) {
      expectedProgrammaticTopRef.current = null;
      const scrollTop = scrollContainerRef.current?.scrollTop ?? 0;
      anchorRef.current = { pinnedToBottom: false, scrollTop };
      setPinnedToBottom(false);
      threadScrollMemory.save(threadId, anchorRef.current);
    }
  };

  // Updates scroll anchoring state and persists per-thread reading position on scroll.
  const handleScroll = () => {
    const node = scrollContainerRef.current;
    if (!node) return;
    const next = computeNextAnchorOnScroll(
      anchorRef.current,
      {
        scrollTop: node.scrollTop,
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight,
      },
      expectedProgrammaticTopRef.current,
    );
    if (!next.pinnedToBottom) {
      expectedProgrammaticTopRef.current = null;
    }
    anchorRef.current = next;
    setPinnedToBottom(next.pinnedToBottom);
    threadScrollMemory.save(threadId, next);
  };

  const virtualItems = virtualizer.getVirtualItems();

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        data-testid="conversation-timeline"
        className="min-h-0 flex-1 overflow-y-auto px-6 py-5"
      >
        <div
          className="relative mx-auto w-full max-w-3xl"
          style={{ height: `${totalSize}px` }}
        >
          {virtualItems.map((virtualRow) => {
            const row = rows[virtualRow.index];
            if (!row) return null;
            const rowMatches = matchesByRow.get(virtualRow.index) ?? [];
            return (
              <div
                key={row.key}
                ref={virtualizer.measureElement}
                data-index={virtualRow.index}
                data-row-key={row.key}
                className="absolute top-0 left-0 w-full pb-4"
                style={{
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                {row.kind === "user" ? (
                  <UserMessageRow
                    text={row.text}
                    matches={rowMatches}
                    activeMatchIndex={activeMatchIndex}
                  />
                ) : (
                  <AssistantMessageRow
                    threadId={threadId}
                    turn={row.turn}
                    hasPendingInteraction={
                      pendingInteractionTurnId === row.turnId
                    }
                    canRetry={row.canRetry}
                    retryDisabled={retryDisabled}
                    onRetryTurn={onRetryTurn}
                    matches={rowMatches}
                    activeMatchIndex={activeMatchIndex}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {!pinnedToBottom && rows.length > 0 && (
        <div className="pointer-events-none absolute right-0 bottom-3 left-0 flex justify-center">
          <button
            type="button"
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
