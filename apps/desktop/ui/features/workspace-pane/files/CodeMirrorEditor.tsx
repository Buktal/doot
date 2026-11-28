/**
 * Lazily loaded CodeMirror 6 editor chunk for the workspace Files pane.
 * Preserves per-file EditorState (undo/redo history, cursor selection, scroll snapshot) across tab switches
 * and side-pane collapses via `codeMirrorBufferRegistry`, loads syntax grammars asynchronously via
 * `@codemirror/language-data`, syncs Light/Dark semantic themes and line-wrap via Compartments, and
 * enforces CJK IME composition yield on Mod+S and Mod+F.
 */
import { indentWithTab } from "@codemirror/commands";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { openSearchPanel, search } from "@codemirror/search";
import {
  Annotation,
  Compartment,
  EditorState,
  type Extension,
} from "@codemirror/state";
import { keymap, ViewPlugin } from "@codemirror/view";
import { basicSetup, EditorView } from "codemirror";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { HostPlatform } from "@/agent/shell";
import type { WorkspaceLineEnding } from "@/agent/types";
import { useResolvedThemeMode } from "@/lib/theme";
import {
  getCodeMirrorBuffer,
  setCodeMirrorBuffer,
} from "./codeMirrorBufferRegistry";
import { createDootCodeMirrorTheme } from "./codeMirrorTheme";
import { handleCodeEditorKeydown } from "./codeMirrorUtils";

export interface CodeMirrorEditorProps {
  workspaceId: string;
  relativePath: string;
  fileName: string;
  value: string;
  lineEnding: WorkspaceLineEnding;
  wrapLines: boolean;
  resetNonce: number;
  platform: HostPlatform;
  onDraftChange: (nextValue: string) => boolean;
  onSave: () => void;
}

/** Annotation marking programmatic document sync/revert transactions so they never re-trigger draft callbacks. */
const fromExternalSync = Annotation.define<boolean>();

const themeCompartment = new Compartment();
const wrapCompartment = new Compartment();
const languageCompartment = new Compartment();
const phrasesCompartment = new Compartment();

// Builds localized CodeMirror search/fold UI labels from the active i18next translator.
function buildCodeMirrorPhrases(
  t: (key: string) => string,
): Record<string, string> {
  return {
    Find: t("files.cmFind"),
    Replace: t("files.cmReplace"),
    next: t("files.cmNext"),
    previous: t("files.cmPrevious"),
    all: t("files.cmAll"),
    "match case": t("files.cmMatchCase"),
    regexp: t("files.cmRegexp"),
    "by word": t("files.cmByWord"),
    replace: t("files.cmReplaceOne"),
    "replace all": t("files.cmReplaceAll"),
    close: t("files.cmClose"),
    "current match": t("files.cmCurrentMatch"),
    "on line": t("files.cmOnLine"),
    "replaced $ matches": t("files.cmReplacedMatches"),
    "replaced match on line $": t("files.cmReplacedMatchOnLine"),
    "Go to line": t("files.cmGoToLine"),
    go: t("files.cmGo"),
    "Fold line": t("files.cmFoldLine"),
    "Unfold line": t("files.cmUnfoldLine"),
    "Folded lines": t("files.cmFoldedLines"),
    "Unfolded lines": t("files.cmUnfoldedLines"),
    to: t("files.cmTo"),
    "folded code": t("files.cmFoldedCode"),
    unfold: t("files.cmUnfold"),
  };
}

// Loads the matching `@codemirror/language-data` grammar asynchronously once a view mounts.
function createAsyncLanguageLoader(
  description: LanguageDescription | null,
): Extension {
  if (!description) return [];
  return ViewPlugin.define((view) => {
    let disposed = false;
    void description.load().then((support) => {
      if (disposed || languageCompartment.get(view.state) === support) return;
      view.dispatch({ effects: languageCompartment.reconfigure(support) });
    });
    return {
      destroy: () => {
        disposed = true;
      },
    };
  });
}

// Lazily loaded CodeMirror 6 editor component mounted only when a file enters explicit edit mode.
export default function CodeMirrorEditor({
  workspaceId,
  relativePath,
  fileName,
  value,
  lineEnding,
  wrapLines,
  resetNonce,
  platform,
  onDraftChange,
  onSave,
}: CodeMirrorEditorProps) {
  const { t, i18n } = useTranslation();
  const themeMode = useResolvedThemeMode();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);

  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const platformRef = useRef(platform);
  platformRef.current = platform;
  const initialValueRef = useRef(value);
  initialValueRef.current = value;
  const themeModeRef = useRef(themeMode);
  themeModeRef.current = themeMode;
  const wrapLinesRef = useRef(wrapLines);
  wrapLinesRef.current = wrapLines;
  const tRef = useRef(t);
  tRef.current = t;

  // Mounts one EditorView per open file identity, reusing cached EditorState + scroll when intact.
  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;

    const existing = getCodeMirrorBuffer(workspaceId, relativePath);
    const cachedState =
      existing &&
      existing.resetNonce === resetNonce &&
      existing.state instanceof EditorState
        ? existing.state
        : null;

    let state: EditorState;
    if (cachedState && cachedState.doc.toString() === initialValueRef.current) {
      state = cachedState;
    } else {
      const description = LanguageDescription.matchFilename(
        languages,
        fileName,
      );
      const extensions: Extension[] = [
        basicSetup,
        search({ top: true }),
        keymap.of([indentWithTab]),
        // Preserve the file's detected line separator so doc.toString() round-trips cleanly.
        EditorState.lineSeparator.of(lineEnding === "crlf" ? "\r\n" : "\n"),
        themeCompartment.of(createDootCodeMirrorTheme(themeModeRef.current)),
        wrapCompartment.of(wrapLinesRef.current ? EditorView.lineWrapping : []),
        languageCompartment.of([]),
        phrasesCompartment.of(
          EditorState.phrases.of(buildCodeMirrorPhrases(tRef.current)),
        ),
        createAsyncLanguageLoader(description),
        EditorView.domEventHandlers({
          keydown: (event, editorView) =>
            handleCodeEditorKeydown({
              event,
              platform: platformRef.current,
              onSave: () => onSaveRef.current(),
              onOpenFind: () => {
                openSearchPanel(editorView);
              },
            }),
        }),
        EditorView.updateListener.of((update) => {
          const currentCached = getCodeMirrorBuffer(workspaceId, relativePath);
          setCodeMirrorBuffer(workspaceId, relativePath, {
            state: update.state,
            scroll: currentCached?.scroll ?? null,
            resetNonce,
          });
          if (
            !update.docChanged ||
            update.transactions.some((tr) => tr.annotation(fromExternalSync))
          ) {
            return;
          }
          const accepted = onDraftChangeRef.current(
            update.state.doc.toString(),
          );
          if (!accepted) {
            // Strictly enforce the 16 MiB workspace dirty budget by reverting the rejected transaction.
            update.view.dispatch({
              changes: {
                from: 0,
                to: update.state.doc.length,
                insert: update.startState.doc.toString(),
              },
              selection: update.startState.selection,
              annotations: [fromExternalSync.of(true)],
            });
          }
        }),
      ];
      state = EditorState.create({
        doc: initialValueRef.current,
        extensions,
      });
      setCodeMirrorBuffer(workspaceId, relativePath, {
        state,
        scroll: null,
        resetNonce,
      });
    }

    const view = new EditorView({ state, parent });
    viewRef.current = view;

    const scrollSnapshot =
      cachedState && existing?.scroll ? existing.scroll : null;
    view.dispatch({
      effects: [
        themeCompartment.reconfigure(
          createDootCodeMirrorTheme(themeModeRef.current),
        ),
        wrapCompartment.reconfigure(
          wrapLinesRef.current ? EditorView.lineWrapping : [],
        ),
        phrasesCompartment.reconfigure(
          EditorState.phrases.of(buildCodeMirrorPhrases(tRef.current)),
        ),
        ...(scrollSnapshot ? [scrollSnapshot as never] : []),
      ],
    });

    // Record scroll snapshots continuously while scrolling so cleanup after hidden DOM never reads 0.
    const handleScroll = () => {
      setCodeMirrorBuffer(workspaceId, relativePath, {
        state: view.state,
        scroll: view.scrollSnapshot(),
        resetNonce,
      });
    };
    view.scrollDOM.addEventListener("scroll", handleScroll, { passive: true });

    return () => {
      view.scrollDOM.removeEventListener("scroll", handleScroll);
      setCodeMirrorBuffer(workspaceId, relativePath, {
        state: view.state,
        scroll:
          getCodeMirrorBuffer(workspaceId, relativePath)?.scroll ??
          view.scrollSnapshot(),
        resetNonce,
      });
      view.destroy();
      viewRef.current = null;
    };
  }, [fileName, lineEnding, relativePath, resetNonce, workspaceId]);

  // Synchronizes Light/Dark semantic theme changes live without recreating the EditorView.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.reconfigure(
        createDootCodeMirrorTheme(themeMode),
      ),
    });
  }, [themeMode]);

  // Synchronizes soft line-wrap toggle changes live via Compartment reconfiguration.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompartment.reconfigure(
        wrapLines ? EditorView.lineWrapping : [],
      ),
    });
  }, [wrapLines]);

  // Synchronizes localized CodeMirror search/fold phrases whenever interface language changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: i18n.language triggers phrase refresh cleanly.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: phrasesCompartment.reconfigure(
        EditorState.phrases.of(buildCodeMirrorPhrases(t)),
      ),
    });
  }, [i18n.language, t]);

  return (
    <div
      ref={hostRef}
      data-testid="workspace-file-codemirror"
      data-code-editor="true"
      className="min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
    />
  );
}
