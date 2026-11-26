/**
 * Lexical plugin implementing ZCode-style `/` slash command completion reusing `ComposerTokenPopover`.
 * Triggers strictly at prompt start (auto-normalizing leading Chinese `、` -> `/`), freezes during
 * CJK IME composition, suppresses during history/programmatic updates, executes local UI commands
 * (`/model`, `/mode`) immediately without submitting, and inserts atomic `SlashCommandNode` + space
 * for provider-native commands without ever shadowing native command names.
 */
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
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
import { SlidersHorizontal, Terminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ProviderSettings } from "@/agent/types";
import { useProviderCatalog } from "@/features/composer/catalog/useProviderCatalog";
import { isImeComposing } from "@/lib/shortcuts";
import {
  ComposerTokenPopover,
  type ComposerTokenPopoverItem,
} from "./ComposerTokenPopover";
import { $createSlashCommandNode } from "./SlashCommandNode";
import {
  createPromptStartSlashSnapshot,
  isSlashPopupSuppressedByUpdateTags,
  type LocalSlashCommandAction,
  mergeSlashCommandCandidates,
  normalizeLeadingChineseSlash,
  rankSlashCommandCandidates,
  slashCommandBadgeKey,
} from "./slashCommandHelpers";
import {
  type ActiveComposerTokenSnapshot,
  type ComposerTextSelectionSnapshot,
  getComposerTriggerSignature,
  getTokenReplacementRange,
  getWrappedPopoverIndex,
  shouldFreezeTriggerWhileComposing,
} from "./tokenTriggers";

export interface SlashCommandPluginProps {
  providerSettings: ProviderSettings;
  workspacePath: string | null;
  disabled?: boolean;
  suppressPopup?: boolean;
  onOpenChange?: (open: boolean) => void;
  onExecuteLocalCommand: (action: LocalSlashCommandAction) => void;
}

// Reads the current collapsed TextNode selection and reports whether that node sits at document prompt start.
function readPromptStartTextSelection(): {
  node: ReturnType<typeof $createTextNode>;
  snapshot: ComposerTextSelectionSnapshot;
  isAtPromptStart: boolean;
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

  const root = $getRoot();
  const firstBlock = root.getFirstChild();
  const isAtPromptStart =
    firstBlock !== null &&
    $isElementNode(firstBlock) &&
    firstBlock.getFirstChild() === node;

  const text = node.getTextContent();
  return {
    node,
    isAtPromptStart,
    snapshot: {
      cursorOffset: anchor.offset,
      nodeKey: node.getKey(),
      text,
      textBeforeCursor: text.slice(0, anchor.offset),
    },
  };
}

// Lexical plugin managing `/` prompt-start slash command discovery, fuzzy ranking, and execution/insertion.
export function SlashCommandPlugin({
  providerSettings,
  workspacePath,
  disabled = false,
  suppressPopup = false,
  onOpenChange,
  onExecuteLocalCommand,
}: SlashCommandPluginProps) {
  const [editor] = useLexicalComposerContext();
  const { t } = useTranslation();
  const [activeToken, setActiveToken] =
    useState<ActiveComposerTokenSnapshot | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const activeTokenRef = useRef<ActiveComposerTokenSnapshot | null>(null);
  const dismissedSignatureRef = useRef<string | null>(null);
  const composingRef = useRef(false);
  const normalizingChineseRef = useRef(false);

  const isOpen =
    !disabled &&
    !suppressPopup &&
    activeToken !== null &&
    activeToken.trigger === "/";

  // Notifies parent editor whenever the slash popover visibility changes so Enter submit stays coordinated.
  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  // Fetches provider catalog strictly on demand when the `/` popover opens (reusing shared cache).
  const { snapshot, isLoading } = useProviderCatalog({
    settings: providerSettings,
    workspacePath,
    enabled: isOpen,
  });

  // Tracks IME composition state and closes the slash popover when editor loses focus.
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

  // Detects leading `/` (and normalizes leading Chinese `、` -> `/`) while honoring IME freeze and history suppression.
  useEffect(() => {
    return editor.registerUpdateListener(({ editorState, tags }) => {
      if (disabled || suppressPopup) {
        if (activeTokenRef.current !== null) {
          activeTokenRef.current = null;
          setActiveToken(null);
        }
        return;
      }
      if (isSlashPopupSuppressedByUpdateTags(tags)) {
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

      let needsChineseSlashNormalization = false;
      let nextToken: ActiveComposerTokenSnapshot | null = null;
      editorState.read(() => {
        const current = readPromptStartTextSelection();
        if (!current?.isAtPromptStart) {
          nextToken = null;
          return;
        }
        if (
          current.snapshot.text.startsWith("、") &&
          !normalizingChineseRef.current
        ) {
          needsChineseSlashNormalization = true;
        }
        nextToken = createPromptStartSlashSnapshot(current.snapshot, true);
      });

      if (needsChineseSlashNormalization) {
        normalizingChineseRef.current = true;
        editor.update(() => {
          const current = readPromptStartTextSelection();
          if (
            !current?.isAtPromptStart ||
            !current.snapshot.text.startsWith("、")
          ) {
            return;
          }
          const offset = current.snapshot.cursorOffset;
          current.node.setTextContent(
            normalizeLeadingChineseSlash(current.snapshot.text),
          );
          current.node.select(offset, offset);
        });
        normalizingChineseRef.current = false;
        return;
      }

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
      const prevSignature = getComposerTriggerSignature(activeTokenRef.current);
      activeTokenRef.current = nextToken;
      if (prevSignature !== nextSignature) {
        setActiveToken(nextToken);
        setSelectedIndex(0);
      }
    });
  }, [disabled, editor, suppressPopup]);

  const activeQuery = activeToken?.query ?? "";

  const allCandidates = useMemo(
    () =>
      mergeSlashCommandCandidates(snapshot.slashCommands, {
        model: t("composer.slashLocalModelDescription"),
        mode: t("composer.slashLocalModeDescription"),
      }),
    [snapshot.slashCommands, t],
  );

  const rankedCandidates = useMemo(
    () => rankSlashCommandCandidates(allCandidates, activeQuery),
    [activeQuery, allCandidates],
  );

  // Keeps selectedIndex clamped within the ranked list and pre-highlights index 0 on query changes.
  useEffect(() => {
    setSelectedIndex((current) =>
      rankedCandidates.length === 0
        ? 0
        : Math.min(current, rankedCandidates.length - 1),
    );
  }, [rankedCandidates.length]);

  // Executes a local UI command immediately without submitting, or inserts an atomic native SlashCommandNode + space.
  const commitCandidate = useCallback(
    (index: number) => {
      const candidate = rankedCandidates[index];
      const tokenSnapshot = activeTokenRef.current;
      if (!candidate || !tokenSnapshot) return;

      editor.update(() => {
        const current = readPromptStartTextSelection();
        if (!current) return;
        const range = getTokenReplacementRange(tokenSnapshot, current.snapshot);
        if (!range) return;

        const { node, snapshot: sel } = current;
        const after = sel.text.slice(range.end);

        if (candidate.localAction) {
          const remaining = after.replace(/^\s+/, "");
          if (remaining.length > 0) {
            node.setTextContent(remaining);
            node.select(0, 0);
          } else {
            node.setTextContent("");
            node.select(0, 0);
          }
          return;
        }

        const commandNode = $createSlashCommandNode({
          name: candidate.name,
          source: candidate.source === "local" ? "native" : candidate.source,
          argumentHint: candidate.argumentHint,
        });
        const trailingText = after.startsWith(" ") ? after : ` ${after}`;
        const trailingNode = $createTextNode(trailingText);
        node.replace(commandNode);
        commandNode.insertAfter(trailingNode);
        trailingNode.select(1, 1);
      });

      activeTokenRef.current = null;
      dismissedSignatureRef.current = null;
      setActiveToken(null);
      setSelectedIndex(0);

      if (candidate.localAction) {
        onExecuteLocalCommand(candidate.localAction);
      }
    },
    [editor, onExecuteLocalCommand, rankedCandidates],
  );

  // Handles ArrowUp/Down wrap navigation, Enter/Tab apply, and Escape dismissal while popover is open.
  useEffect(() => {
    if (!isOpen) return;

    const unregisterDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (rankedCandidates.length === 0) return false;
        event?.preventDefault();
        setSelectedIndex((current) =>
          getWrappedPopoverIndex(current, 1, rankedCandidates.length),
        );
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (rankedCandidates.length === 0) return false;
        event?.preventDefault();
        setSelectedIndex((current) =>
          getWrappedPopoverIndex(current, -1, rankedCandidates.length),
        );
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (rankedCandidates.length === 0) return false;
        event?.preventDefault();
        commitCandidate(selectedIndex);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );

    const unregisterTab = editor.registerCommand(
      KEY_TAB_COMMAND,
      (event) => {
        if (event && isImeComposing(event)) return false;
        if (rankedCandidates.length === 0) return false;
        event?.preventDefault();
        commitCandidate(selectedIndex);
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
  }, [commitCandidate, editor, isOpen, rankedCandidates.length, selectedIndex]);

  const popoverItems = useMemo<ComposerTokenPopoverItem[]>(
    () =>
      rankedCandidates.map((candidate) => {
        const secondaryParts = [
          candidate.argumentHint,
          candidate.description,
        ].filter((part): part is string => Boolean(part && part.length > 0));
        return {
          id: candidate.id,
          label: `/${candidate.name}`,
          secondary:
            secondaryParts.length > 0 ? secondaryParts.join(" · ") : undefined,
          kind: "command",
          badge: t(slashCommandBadgeKey(candidate.source)),
          icon:
            candidate.source === "local" ? (
              <SlidersHorizontal className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
            ),
        };
      }),
    [rankedCandidates, t],
  );

  return (
    <ComposerTokenPopover
      open={isOpen}
      trigger="/"
      title={t("composer.slashPopoverTitle")}
      items={popoverItems}
      selectedIndex={selectedIndex}
      loading={isLoading}
      errorText={null}
      emptyText={
        activeQuery
          ? t("composer.slashNoMatches", { query: activeQuery })
          : t("composer.slashEmpty")
      }
      footerHint={t("composer.slashKeyboardHint")}
      onSelect={commitCandidate}
      onHover={setSelectedIndex}
    />
  );
}
