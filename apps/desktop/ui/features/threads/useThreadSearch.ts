/**
 * Encapsulates in-thread Mod+F search state, primed cross-page search jump alignment,
 * match stepping, and global Mod+F / Escape-to-close / Escape-to-stop keyboard shortcuts.
 */

import type { HostPlatform } from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLifecycleStore } from "@/features/shell/lifecycleStore";
import { useShellStore } from "@/features/shell/shellStore";
import { isTargetInsideCodeEditor } from "@/features/workspace-pane/files/codeMirrorUtils";
import { isImeComposing, matchAppShortcut } from "@/lib/shortcuts";
import type { PrimedThreadSearch } from "./ThreadView";
import {
  findTimelineMatches,
  stepSearchMatchIndex,
  type TimelineRow,
} from "./timeline/timelineModel";
import { shouldEscapeTriggerStop } from "./useThreadActions";

interface UseThreadSearchParams {
  rows: readonly TimelineRow[];
  searchOpen: boolean;
  primedSearch: PrimedThreadSearch | null;
  anchorNonce: number;
  platform: HostPlatform;
  hasPendingInteraction: boolean;
  activeTurnInterruptible: boolean;
  onSearchOpenChange: (open: boolean) => void;
  onInterrupt: () => Promise<void>;
}

// Manages in-thread Mod+F search query, match navigation, primed workspace-search jump alignment, and keyboard shortcuts.
export function useThreadSearch({
  rows,
  searchOpen,
  primedSearch,
  anchorNonce,
  platform,
  hasPendingInteraction,
  activeTurnInterruptible,
  onSearchOpenChange,
  onInterrupt,
}: UseThreadSearchParams) {
  const [searchQuery, setSearchQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [searchJumpNonce, setSearchJumpNonce] = useState(0);

  const matches = useMemo(
    () => (searchOpen ? findTimelineMatches(rows, searchQuery) : []),
    [rows, searchOpen, searchQuery],
  );
  // Derive an always-valid match index during render so streaming hits never flash "0 / 1".
  const effectiveActiveMatchIndex =
    matches.length === 0
      ? -1
      : activeMatchIndex >= 0 && activeMatchIndex < matches.length
        ? activeMatchIndex
        : 0;

  const openSearch = useCallback(() => {
    onSearchOpenChange(true);
  }, [onSearchOpenChange]);

  const closeSearch = useCallback(() => {
    onSearchOpenChange(false);
  }, [onSearchOpenChange]);

  // Clears query and match selection whenever search closes from any trigger (TitleBar, X, Esc, or thread switch).
  useEffect(() => {
    if (!searchOpen) {
      setSearchQuery("");
      setActiveMatchIndex(0);
    }
  }, [searchOpen]);

  // Primes in-thread search highlighting from a workspace search jump once received.
  const appliedPrimedNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!primedSearch || primedSearch.nonce === appliedPrimedNonceRef.current) {
      return;
    }
    appliedPrimedNonceRef.current = primedSearch.nonce;
    setSearchQuery(primedSearch.query);
  }, [primedSearch]);

  // Aligns active match highlight and drives search scroll to the matched row inside the anchored turn.
  const appliedMatchJumpKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!primedSearch || !searchOpen) return;
    const targetLoaded = rows.some((row) => row.turnId === primedSearch.turnId);
    if (!targetLoaded) return;
    const jumpKey = `${primedSearch.nonce}:${anchorNonce}`;
    if (appliedMatchJumpKeyRef.current === jumpKey) return;

    const preferredIdx = primedSearch.matchKind
      ? matches.findIndex(
          (match) =>
            rows[match.rowIndex]?.turnId === primedSearch.turnId &&
            rows[match.rowIndex]?.kind === primedSearch.matchKind,
        )
      : -1;
    const matchIdx =
      preferredIdx >= 0
        ? preferredIdx
        : matches.findIndex(
            (match) => rows[match.rowIndex]?.turnId === primedSearch.turnId,
          );
    if (matchIdx >= 0) {
      appliedMatchJumpKeyRef.current = jumpKey;
      setActiveMatchIndex(matchIdx);
      setSearchJumpNonce((value) => value + 1);
    }
  }, [anchorNonce, matches, primedSearch, rows, searchOpen]);

  // Steps to the next or previous search hit and drives virtualizer scrolling.
  const stepSearch = useCallback(
    (direction: 1 | -1) => {
      if (matches.length === 0) return;
      setActiveMatchIndex((prev) =>
        stepSearchMatchIndex(prev, matches.length, direction),
      );
      setSearchJumpNonce((value) => value + 1);
    },
    [matches.length],
  );

  // Updates search query and jumps to the first match when non-empty.
  const handleSearchQueryChange = useCallback((nextQuery: string) => {
    setSearchQuery(nextQuery);
    setActiveMatchIndex(0);
    if (nextQuery.trim().length > 0) {
      setSearchJumpNonce((value) => value + 1);
    }
  }, []);

  // Registers centralized Mod+F shortcut, Escape-to-close search, and guarded Escape-to-stop generation.
  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      const matched = matchAppShortcut(event, platform);
      if (matched === "find-in-thread") {
        // Let the mounted CodeMirror 6 editor handle Mod+F find/replace when focus is inside it.
        if (isTargetInsideCodeEditor(event.target)) {
          return;
        }
        event.preventDefault();
        openSearch();
        return;
      }
      if (matched !== "close-view") return;

      const blockingModalOpen =
        useShellStore.getState().aboutOpen ||
        useShellStore.getState().searchDialogOpen ||
        useLifecycleStore.getState().exitPrompt !== null;
      if (searchOpen && !blockingModalOpen) {
        event.preventDefault();
        closeSearch();
        return;
      }

      if (
        shouldEscapeTriggerStop({
          defaultPrevented: event.defaultPrevented,
          isComposing: isImeComposing(event),
          blockingModalOpen,
          searchOpen,
          hasPendingInteraction,
          hasInterruptibleTurn: activeTurnInterruptible,
          composedPath: event.composedPath(),
        })
      ) {
        event.preventDefault();
        void onInterrupt();
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [
    activeTurnInterruptible,
    closeSearch,
    hasPendingInteraction,
    onInterrupt,
    openSearch,
    platform,
    searchOpen,
  ]);

  return {
    searchQuery,
    matches,
    effectiveActiveMatchIndex,
    searchJumpNonce,
    closeSearch,
    stepSearch,
    handleSearchQueryChange,
  };
}
