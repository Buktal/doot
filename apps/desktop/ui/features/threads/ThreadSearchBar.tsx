/**
 * Compact floating in-thread search bar triggered via Mod+F.
 * Supports CJK IME composition, match counting across virtualized rows, and wrap-around Enter/Shift+Enter navigation.
 */
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

interface ThreadSearchBarProps {
  query: string;
  matchCount: number;
  activeMatchIndex: number;
  focusNonce: number;
  onQueryChange: (nextQuery: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}

// Floating top-right search bar driving virtualized in-thread match highlighting and navigation.
export function ThreadSearchBar({
  query,
  matchCount,
  activeMatchIndex,
  focusNonce,
  onQueryChange,
  onNext,
  onPrev,
  onClose,
}: ThreadSearchBarProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const hasQuery = query.trim().length > 0;
  const hasMatches = matchCount > 0;

  // Focuses and selects the input whenever the search bar opens or Mod+F is pressed again.
  useEffect(() => {
    if (focusNonce <= 0) return;
    const node = inputRef.current;
    if (!node) return;
    node.focus();
    node.select();
  }, [focusNonce]);

  // Handles Enter/Shift+Enter match stepping and Escape dismissal while yielding to IME composition.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (!hasMatches) return;
      if (event.shiftKey) {
        onPrev();
      } else {
        onNext();
      }
    }
  };

  return (
    <search
      aria-label={t("thread.searchLabel")}
      className="flex items-center gap-1.5 rounded-xl border border-border bg-popover px-2.5 py-1.5 text-popover-foreground shadow-composer-soft"
    >
      <Search className="size-3.5 shrink-0 text-subtle-foreground" />
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t("thread.searchPlaceholder")}
        aria-label={t("thread.searchLabel")}
        className="w-48 min-w-0 bg-transparent text-ui-control text-foreground placeholder:text-subtle-foreground focus:outline-none sm:w-56"
      />

      <span
        aria-live="polite"
        className={cn(
          "min-w-14 shrink-0 text-right font-mono text-ui-xs tabular-nums",
          hasQuery && !hasMatches ? "text-warning" : "text-muted-foreground",
        )}
      >
        {hasQuery
          ? hasMatches
            ? `${activeMatchIndex + 1} / ${matchCount}`
            : t("thread.searchNoMatches")
          : ""}
      </span>

      <div className="h-4 w-px bg-border-subtle" />

      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled={!hasMatches}
        aria-label={t("thread.searchPrev")}
        onClick={onPrev}
        className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
      >
        <ChevronUp />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled={!hasMatches}
        aria-label={t("thread.searchNext")}
        onClick={onNext}
        className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
      >
        <ChevronDown />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={t("thread.searchClose")}
        onClick={onClose}
        className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
      >
        <X />
      </Button>
    </search>
  );
}
