/**
 * Lexical plugin implementing ZCode-style `@` workspace file/directory mention completion.
 * Supports start-of-line, post-whitespace, and post-CJK `@` triggers (exempting email addresses),
 * CJK IME composition freezing, Escape dismissal memory, wrap-around keyboard navigation, and
 * atomic `WorkspaceReferenceNode` insertion + trailing space.
 */
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $createTextNode,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  BLUR_COMMAND,
  COMMAND_PRIORITY_CRITICAL,
  COMMAND_PRIORITY_LOW,
  COMPOSITION_END_COMMAND,
  COMPOSITION_START_COMMAND,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
  KEY_TAB_COMMAND,
} from "lexical";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { searchWorkspaceFiles } from "@/agent/client";
import type { WorkspaceFileEntry } from "@/agent/types";
import { isImeComposing } from "@/lib/shortcuts";
import { extractErrorMessage } from "@/lib/utils";
import {
  ComposerTokenPopover,
  type ComposerTokenPopoverItem,
} from "./ComposerTokenPopover";
import {
  type ActiveComposerTokenSnapshot,
  type ComposerTextSelectionSnapshot,
  getComposerTriggerSignature,
  getTokenReplacementRange,
  getWrappedPopoverIndex,
  reconcileActiveTokenSnapshot,
  shouldFreezeTriggerWhileComposing,
} from "./tokenTriggers";
import { $createWorkspaceReferenceNode } from "./WorkspaceReferenceNode";

export interface WorkspaceMentionPluginProps {
  workspacePath: string | null;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
}

const SEARCH_DEBOUNCE_MS = 60;

// Reads the current collapsed TextNode selection from Lexical, or null when selection is non-text or expanded.
function readCurrentTextSelection(): {
  node: ReturnType<typeof $createTextNode>;
  snapshot: ComposerTextSelectionSnapshot;
} | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return null;
  }
  const { anchor } = selection;
  if (anchor.type !== "text") {
    return null;
  }
  const node = anchor.getNode();
  if (!$isTextNode(node)) {
    return null;
  }
  const text = node.getTextContent();
  return {
    node,
    snapshot: {
      cursorOffset: anchor.offset,
      nodeKey: node.getKey(),
      text,
      textBeforeCursor: text.slice(0, anchor.offset),
    },
  };
}

// Lexical plugin managing `@` workspace file search, virtualized popover rendering, and atomic chip insertion.
export function WorkspaceMentionPlugin({
  workspacePath,
  disabled = false,
  onOpenChange,
}: WorkspaceMentionPluginProps) {
  const [editor] = useLexicalComposerContext();
  const { t } = useTranslation();
  const [activeToken, setActiveToken] =
    useState<ActiveComposerTokenSnapshot | null>(null);
  const [entries, setEntries] = useState<WorkspaceFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const activeTokenRef = useRef<ActiveComposerTokenSnapshot | null>(null);
  const dismissedSignatureRef = useRef<string | null>(null);
  const composingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);

  const isOpen =
    !disabled &&
    Boolean(workspacePath?.trim()) &&
    activeToken !== null &&
    activeToken.trigger === "@";

  // Notifies parent editor whenever the mention popover visibility changes so Enter handling stays coordinated.
  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  // Tracks IME composition start/end on the Lexical instance so intermediate pinyin never retriggers search.
  useEffect(() => {
    const unregisterStart = editor.registerCommand(
      COMPOSITION_START_COMMAND,
      () => {
        composingRef.current = true;
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    const unregisterEnd = editor.registerCommand(
      COMPOSITION_END_COMMAND,
      () => {
        composingRef.current = false;
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    const unregisterBlur = editor.registerCommand(
      BLUR_COMMAND,
      () => {
        activeTokenRef.current = null;
        setActiveToken(null);
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    return () => {
      unregisterStart();
      unregisterEnd();
      unregisterBlur();
    };
  }, [editor]);

  // Recomputes active `@` token state on Lexical updates while honoring IME freeze and Escape dismissal memory.
  useEffect(() => {
    return editor.registerUpdateListener(
      ({ editorState, dirtyElements, dirtyLeaves }) => {
        if (disabled || !workspacePath?.trim()) {
          if (activeTokenRef.current !== null) {
            activeTokenRef.current = null;
            setActiveToken(null);
          }
          return;
        }
        if (
          shouldFreezeTriggerWhileComposing(
            composingRef.current || editor.isComposing(),
          )
        ) {
          return;
        }

        const selectionOnly =
          dirtyElements.size === 0 && dirtyLeaves.size === 0;
        let nextToken: ActiveComposerTokenSnapshot | null = null;
        editorState.read(() => {
          const current = readCurrentTextSelection();
          if (!current) {
            nextToken = null;
            return;
          }
          nextToken = reconcileActiveTokenSnapshot(
            activeTokenRef.current,
            current.snapshot,
            selectionOnly,
            ["@"],
          );
        });

        const nextSignature = getComposerTriggerSignature(nextToken);
        if (nextSignature === null) {
          dismissedSignatureRef.current = null;
          if (activeTokenRef.current !== null) {
            activeTokenRef.current = null;
            setActiveToken(null);
          }
          return;
        }

        if (dismissedSignatureRef.current === nextSignature) {
          if (activeTokenRef.current !== null) {
            activeTokenRef.current = null;
            setActiveToken(null);
          }
          return;
        }

        dismissedSignatureRef.current = null;
        const prevSignature = getComposerTriggerSignature(
          activeTokenRef.current,
        );
        activeTokenRef.current = nextToken;
        if (prevSignature !== nextSignature) {
          setActiveToken(nextToken);
          setSelectedIndex(0);
        }
      },
    );
  }, [disabled, editor, workspacePath]);

  // Queries Rust workspace file index whenever the active `@` query or workspacePath changes.
  const activeQuery = activeToken?.query ?? "";
  useEffect(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (!isOpen || !workspacePath?.trim()) {
      setEntries([]);
      setLoading(false);
      setErrorText(null);
      return;
    }

    const requestSeq = ++requestSeqRef.current;
    setLoading(true);
    setErrorText(null);

    const runQuery = () => {
      void searchWorkspaceFiles({
        workspacePath,
        query: activeQuery,
      })
        .then((response) => {
          if (requestSeqRef.current !== requestSeq) return;
          setEntries(response.entries);
          setSelectedIndex(0);
          setLoading(false);
        })
        .catch((error) => {
          if (requestSeqRef.current !== requestSeq) return;
          setEntries([]);
          setErrorText(
            extractErrorMessage(error) || t("composer.mentionSearchFailed"),
          );
          setLoading(false);
        });
    };

    if (activeQuery.length === 0) {
      runQuery();
    } else {
      debounceTimerRef.current = window.setTimeout(
        runQuery,
        SEARCH_DEBOUNCE_MS,
      );
    }

    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [activeQuery, isOpen, t, workspacePath]);

  // Replaces the active `@query` span with an atomic WorkspaceReferenceNode followed by a trailing space.
  const commitEntry = useCallback(
    (index: number) => {
      const entry = entries[index];
      const snapshot = activeTokenRef.current;
      if (!entry || !snapshot) return;

      editor.update(() => {
        const current = readCurrentTextSelection();
        if (!current) return;
        const range = getTokenReplacementRange(snapshot, current.snapshot);
        if (!range) return;

        const { node, snapshot: sel } = current;
        const before = sel.text.slice(0, range.start);
        const after = sel.text.slice(range.end);
        const refNode = $createWorkspaceReferenceNode({
          relativePath: entry.relativePath,
          label: entry.label,
          kind: entry.kind,
        });
        const trailingText = after.startsWith(" ") ? after : ` ${after}`;
        const trailingNode = $createTextNode(trailingText);

        if (before.length > 0) {
          node.setTextContent(before);
          node.insertAfter(refNode);
          refNode.insertAfter(trailingNode);
        } else {
          node.replace(refNode);
          refNode.insertAfter(trailingNode);
        }
        trailingNode.select(1, 1);
      });

      activeTokenRef.current = null;
      dismissedSignatureRef.current = null;
      setActiveToken(null);
      setSelectedIndex(0);
    },
    [editor, entries],
  );

  // Handles ArrowUp/Down wrap navigation, Enter/Tab insertion, and Escape dismissal while popover is open.
  useEffect(() => {
    if (!isOpen) return;

    const unregisterDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (entries.length === 0) return false;
        event?.preventDefault();
        setSelectedIndex((current) =>
          getWrappedPopoverIndex(current, 1, entries.length),
        );
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (entries.length === 0) return false;
        event?.preventDefault();
        setSelectedIndex((current) =>
          getWrappedPopoverIndex(current, -1, entries.length),
        );
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (entries.length === 0) return false;
        event?.preventDefault();
        commitEntry(selectedIndex);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterTab = editor.registerCommand(
      KEY_TAB_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (entries.length === 0) return false;
        event?.preventDefault();
        commitEntry(selectedIndex);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterEscape = editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        event?.preventDefault();
        dismissedSignatureRef.current = getComposerTriggerSignature(
          activeTokenRef.current,
        );
        activeTokenRef.current = null;
        setActiveToken(null);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    return () => {
      unregisterDown();
      unregisterUp();
      unregisterEnter();
      unregisterTab();
      unregisterEscape();
    };
  }, [commitEntry, editor, entries.length, isOpen, selectedIndex]);

  const popoverItems = useMemo<ComposerTokenPopoverItem[]>(
    () =>
      entries.map((entry) => ({
        id: `${entry.kind}:${entry.relativePath}`,
        label: entry.label,
        secondary:
          entry.relativePath !== entry.label ? entry.relativePath : undefined,
        kind: entry.kind,
      })),
    [entries],
  );

  return (
    <ComposerTokenPopover
      open={isOpen}
      trigger="@"
      title={t("composer.mentionPopoverTitle")}
      items={popoverItems}
      selectedIndex={selectedIndex}
      loading={loading}
      errorText={errorText}
      emptyText={
        activeQuery
          ? t("composer.mentionNoMatches", { query: activeQuery })
          : t("composer.mentionEmptyWorkspace")
      }
      footerHint={t("composer.mentionKeyboardHint")}
      onSelect={commitEntry}
      onHover={setSelectedIndex}
    />
  );
}
