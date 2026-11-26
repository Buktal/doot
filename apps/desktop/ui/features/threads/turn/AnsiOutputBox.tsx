/**
 * Bounded ANSI terminal output box powered by ansi-to-react with bottom-following while streaming.
 * Freezes immediately when the user scrolls upward and automatically resumes following once scrolled back to bottom.
 */
import Ansi from "ansi-to-react";
import { AlertTriangle } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

export interface AnsiScrollFollowState {
  following: boolean;
  lastScrollTop: number;
}

export interface AnsiScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/** Bottom tolerance in CSS pixels for treating an ANSI output container as scrolled to bottom. */
export const ANSI_BOTTOM_THRESHOLD_PX = 16;

// Computes the next bottom-following state for an ANSI output box: freeze immediately on upward scroll and resume at bottom.
export function computeAnsiScrollFollow(
  previous: AnsiScrollFollowState,
  metrics: AnsiScrollMetrics,
): AnsiScrollFollowState {
  const distanceFromBottom = Math.max(
    0,
    metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight,
  );
  const atBottom = distanceFromBottom <= ANSI_BOTTOM_THRESHOLD_PX;

  // Any upward scroll immediately freezes auto-follow so streaming deltas never snap the user back down.
  if (metrics.scrollTop < previous.lastScrollTop - 1) {
    return {
      following: false,
      lastScrollTop: metrics.scrollTop,
    };
  }

  if (previous.following) {
    return {
      following: true,
      lastScrollTop: metrics.scrollTop,
    };
  }

  return {
    following: atBottom,
    lastScrollTop: metrics.scrollTop,
  };
}

// Unwrap CJS default export across both Bun test runtime and Vite 8 browser builds.
const AnsiRenderer: typeof Ansi =
  typeof Ansi === "function"
    ? Ansi
    : ((Ansi as unknown as { default?: typeof Ansi }).default ?? Ansi);

interface AnsiOutputBoxProps {
  text: string;
  streaming: boolean;
  truncated: boolean;
  className?: string;
}

// Renders Rust-normalized SGR terminal output inside a bounded 5lh scroll viewport with upward-scroll freeze.
export function AnsiOutputBox({
  text,
  streaming,
  truncated,
  className,
}: AnsiOutputBoxProps) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLPreElement | null>(null);
  const followRef = useRef<AnsiScrollFollowState>({
    following: true,
    lastScrollTop: 0,
  });

  // Auto-scrolls to the live tail on incoming output chunks only while bottom-following is active.
  useLayoutEffect(() => {
    void text;
    const node = scrollRef.current;
    if (!node || !followRef.current.following) return;
    if (!streaming && followRef.current.lastScrollTop > 0) return;
    node.scrollTop = node.scrollHeight;
    followRef.current = {
      following: true,
      lastScrollTop: node.scrollTop,
    };
  }, [streaming, text]);

  // Immediately freezes bottom-following on upward wheel gestures so streaming deltas never snap back.
  const handleWheel = (event: React.WheelEvent<HTMLPreElement>) => {
    if (event.deltaY < 0 && followRef.current.following) {
      const node = scrollRef.current;
      followRef.current = {
        following: false,
        lastScrollTop: node?.scrollTop ?? followRef.current.lastScrollTop,
      };
    }
  };

  // Updates follow state on manual scroll, freezing on upward scroll and resuming when returning to bottom.
  const handleScroll = () => {
    const node = scrollRef.current;
    if (!node) return;
    followRef.current = computeAnsiScrollFollow(followRef.current, {
      scrollTop: node.scrollTop,
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight,
    });
  };

  return (
    <div
      data-testid="ansi-output-box"
      className={cn(
        "overflow-hidden rounded-lg border border-border-subtle bg-terminal-background",
        className,
      )}
    >
      {truncated && (
        <div
          data-testid="ansi-output-truncated"
          className="flex items-center gap-1.5 border-b border-border-subtle bg-warning-surface px-2.5 py-1 text-ui-xs text-warning-surface-foreground"
        >
          <AlertTriangle className="size-3 shrink-0 text-warning" />
          <span>{t("thread.toolOutputTruncatedNotice")}</span>
        </div>
      )}
      <pre
        ref={scrollRef}
        onWheel={handleWheel}
        onScroll={handleScroll}
        data-testid="ansi-output-viewport"
        className="doot-terminal-body m-0 max-h-[5lh] overflow-y-auto px-3 py-2 font-mono whitespace-pre-wrap break-words text-terminal-foreground"
      >
        <AnsiRenderer linkify={false}>{text}</AnsiRenderer>
      </pre>
    </div>
  );
}
