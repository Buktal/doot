/**
 * Active thread workbench stage backed by the read-only thread projection store.
 * Hosts live streaming turns, virtualized scrolling with anchoring, Mod+F in-thread search,
 * docked approval/question interactions, turn interruption, idempotent turn sending, and per-thread drafts.
 */
import {
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  Folder,
  FolderOpen,
  GitBranch,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { interruptTurn, sendTurn } from "@/agent/client";
import { getActiveTurn } from "@/agent/projection";
import {
  threadProjectionStore,
  useThreadProjection,
} from "@/agent/projectionStore";
import type { Thread, Workspace } from "@/agent/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useShellStore } from "@/features/shell/shellStore";
import {
  providerDisplayLabel,
  truncatePathMiddle,
} from "@/features/workspaces/workspaceUtils";
import { isImeComposing, matchAppShortcut } from "@/lib/shortcuts";
import { extractErrorMessage } from "@/lib/utils";
import { ConversationTimeline } from "./ConversationTimeline";
import { EmptyThreadOverview } from "./EmptyThreadOverview";
import { InteractionDock } from "./InteractionDock";
import {
  isTurnNotActiveError,
  shouldEscapeTriggerStop,
} from "./interactionModel";
import { ThreadSearchBar } from "./ThreadSearchBar";
import {
  buildTimelineRows,
  findTimelineMatches,
  stepSearchMatchIndex,
} from "./timelineModel";
import {
  dispatchIdempotentTurn,
  threadSubmitRegistry,
} from "./turnSubmitGuard";

interface ThreadViewProps {
  thread: Thread;
  workspace: Workspace | null;
  onRelocateWorkspace: (workspaceId: string) => Promise<Workspace | null>;
}

// Renders one active conversation thread with streaming projection, virtualized timeline, Mod+F search, and idempotent composer.
export function ThreadView({
  thread,
  workspace,
  onRelocateWorkspace,
}: ThreadViewProps) {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const startNewTask = useShellStore((state) => state.startNewTask);
  const draft = useShellStore((state) => state.threadDrafts[thread.id] ?? "");
  const setThreadDraft = useShellStore((state) => state.setThreadDraft);
  const sendError = useShellStore(
    (state) => state.threadSendErrors[thread.id] ?? null,
  );
  const setThreadSendError = useShellStore((state) => state.setThreadSendError);

  const projection = useThreadProjection(thread.id);
  const snapshot = projection?.snapshot ?? null;
  const projectedThread = snapshot?.thread ?? thread;
  const turns = snapshot?.turns ?? [];
  const pendingRequests = snapshot?.requests ?? [];
  const activeTurn = getActiveTurn(snapshot);
  const activeTurnRunning = activeTurn !== null;
  const activeTurnStopping = activeTurn?.status === "stopping";
  const activeTurnInterruptible = activeTurn !== null && !activeTurnStopping;

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isInterrupting, setIsInterrupting] = useState(false);
  const interruptInFlightRef = useRef<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [searchFocusNonce, setSearchFocusNonce] = useState(0);
  const [searchJumpNonce, setSearchJumpNonce] = useState(0);
  const submitGuard = threadSubmitRegistry.get(thread.id);

  const rows = useMemo(() => buildTimelineRows(turns), [turns]);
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

  // Opens and focuses the Mod+F search overlay bar.
  const openSearch = useCallback(() => {
    setSearchOpen(true);
    setSearchFocusNonce((value) => value + 1);
  }, []);

  // Closes the in-thread search bar and clears highlights.
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setActiveMatchIndex(0);
  }, []);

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

  // Interrupts the active turn once per turnId, settling cleanly if the turn already finished.
  const handleInterrupt = useCallback(async () => {
    if (!activeTurn || activeTurn.status === "stopping") return;
    if (interruptInFlightRef.current === activeTurn.id) return;

    interruptInFlightRef.current = activeTurn.id;
    setIsInterrupting(true);
    setThreadSendError(thread.id, null);
    try {
      await interruptTurn({ threadId: thread.id, turnId: activeTurn.id });
    } catch (error) {
      const message = extractErrorMessage(error);
      if (isTurnNotActiveError(message)) {
        void threadProjectionStore.getState().syncActiveThreadSnapshot();
      } else {
        setThreadSendError(
          thread.id,
          message || t("errors.interruptTurnFailed"),
        );
      }
    } finally {
      if (interruptInFlightRef.current === activeTurn.id) {
        interruptInFlightRef.current = null;
      }
      setIsInterrupting(false);
    }
  }, [activeTurn, setThreadSendError, t, thread.id]);

  // Registers the centralized Mod+F shortcut, Escape-to-close search, and guarded Escape-to-stop generation.
  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      const matched = matchAppShortcut(event, platform);
      if (matched === "find-in-thread") {
        event.preventDefault();
        openSearch();
        return;
      }
      if (matched !== "close-view") return;

      const aboutOpen = useShellStore.getState().aboutOpen;
      if (searchOpen && !aboutOpen) {
        event.preventDefault();
        closeSearch();
        return;
      }

      if (
        shouldEscapeTriggerStop({
          defaultPrevented: event.defaultPrevented,
          isComposing: isImeComposing(event),
          aboutOpen,
          searchOpen,
          hasPendingInteraction: pendingRequests.length > 0,
          hasInterruptibleTurn: activeTurnInterruptible,
          composedPath: event.composedPath(),
        })
      ) {
        event.preventDefault();
        void handleInterrupt();
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [
    activeTurnInterruptible,
    closeSearch,
    handleInterrupt,
    openSearch,
    pendingRequests.length,
    platform,
    searchOpen,
  ]);

  const providerLabel = providerDisplayLabel(projectedThread.provider.provider);
  const workspaceName =
    workspace?.name ?? truncatePathMiddle(projectedThread.workspace, 24);
  const workspaceMissing = workspace !== null && !workspace.available;
  const hasDraft = draft.trim().length > 0;
  const sendDisabled =
    !hasDraft || workspaceMissing || isSubmitting || activeTurnRunning;

  // Dispatches one idempotent turn reading live draft state and clearing it before releasing the guard lock.
  const handleSend = async () => {
    if (workspaceMissing || activeTurnRunning) return;
    await dispatchIdempotentTurn({
      guard: submitGuard,
      threadId: thread.id,
      readDraft: () => useShellStore.getState().threadDrafts[thread.id] ?? "",
      send: sendTurn,
      onSubmittingChange: setIsSubmitting,
      onBeforeSend: () => setThreadSendError(thread.id, null),
      onSuccess: () => setThreadDraft(thread.id, ""),
      onFailure: (message) => setThreadSendError(thread.id, message),
      fallbackError: t("errors.sendTurnFailed"),
    });
  };

  // Submits on Enter while yielding cleanly to Shift+Enter newlines and CJK IME composition.
  const handleComposerKeyDown = (
    event: React.KeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };

  const streamConnecting =
    projection === null ||
    (projection.status === "connecting" && snapshot === null);
  const streamRecovering = projection?.status === "recovering";
  const streamError =
    projection?.status === "error"
      ? (projection.error ?? t("thread.streamErrorFallback"))
      : null;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-6 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <h1 className="truncate text-ui-base font-semibold text-foreground">
            {projectedThread.title ?? t("thread.untitled")}
          </h1>

          <Badge
            variant="secondary"
            className="h-5 gap-1 rounded-md border border-border-subtle bg-surface px-2 text-ui-xs font-normal text-muted-foreground"
          >
            <FolderOpen className="size-3 shrink-0" />
            <span className="max-w-44 truncate">{workspaceName}</span>
          </Badge>

          {workspace?.available &&
            workspace.isGitRepo &&
            workspace.gitBranch && (
              <Badge
                variant="secondary"
                className="h-5 gap-1 rounded-md border border-border-subtle bg-surface px-2 font-mono text-ui-xs font-normal text-muted-foreground"
              >
                <GitBranch className="size-3 shrink-0" />
                <span className="max-w-36 truncate">{workspace.gitBranch}</span>
              </Badge>
            )}

          {workspace?.available && !workspace.isGitRepo && (
            <Badge
              variant="secondary"
              className="h-5 gap-1 rounded-md border border-border-subtle bg-surface px-2 text-ui-xs font-normal text-muted-foreground"
            >
              <Folder className="size-3 shrink-0" />
              <span>{t("thread.repoTypePlain")}</span>
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-2">
          {streamRecovering && (
            <span className="inline-flex items-center gap-1.5 text-ui-xs text-info-surface-foreground">
              <Spinner className="size-3" />
              <span>{t("thread.recoveringStream")}</span>
            </span>
          )}

          <Badge
            variant="secondary"
            className="h-5 rounded-md border border-border-subtle bg-surface px-2 text-ui-xs font-medium text-foreground"
          >
            {providerLabel}
          </Badge>

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("thread.searchToggle")}
            aria-expanded={searchOpen}
            onClick={searchOpen ? closeSearch : openSearch}
            className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          >
            <Search />
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => startNewTask(workspace?.id ?? thread.workspaceId)}
            className="gap-1 text-ui-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          >
            <Plus className="size-3" />
            <span>{t("thread.backToHome")}</span>
          </Button>
        </div>
      </header>

      {searchOpen && (
        <div className="pointer-events-none absolute top-14 right-6 z-20 flex justify-end">
          <div className="pointer-events-auto">
            <ThreadSearchBar
              query={searchQuery}
              matchCount={matches.length}
              activeMatchIndex={effectiveActiveMatchIndex}
              focusNonce={searchFocusNonce}
              onQueryChange={handleSearchQueryChange}
              onNext={() => stepSearch(1)}
              onPrev={() => stepSearch(-1)}
              onClose={closeSearch}
            />
          </div>
        </div>
      )}

      {workspaceMissing && workspace && (
        <div className="shrink-0 px-6 pt-4">
          <Alert className="flex items-start justify-between gap-3 rounded-xl border border-warning bg-warning-surface text-warning-surface-foreground">
            <div className="flex min-w-0 items-start gap-2.5">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
              <div className="flex min-w-0 flex-col gap-0.5">
                <AlertTitle className="text-ui-control font-semibold text-warning-surface-foreground">
                  {t("thread.workspaceMissingTitle")}
                </AlertTitle>
                <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                  {t("thread.workspaceMissingDescription", {
                    path: workspace.path,
                  })}
                </AlertDescription>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void onRelocateWorkspace(workspace.id)}
              className="shrink-0 gap-1.5 border-warning bg-card text-ui-sm text-foreground hover:bg-surface-hover"
            >
              <RefreshCw className="size-3.5" />
              <span>{t("thread.relocateAction")}</span>
            </Button>
          </Alert>
        </div>
      )}

      {streamError !== null && (
        <div className="shrink-0 px-6 pt-3">
          <Alert
            variant="destructive"
            className="flex items-start justify-between gap-3 rounded-xl border-destructive bg-destructive-surface text-destructive-surface-foreground"
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <div className="flex min-w-0 flex-col gap-0.5">
                <AlertTitle className="text-ui-control font-semibold text-destructive-surface-foreground">
                  {t("thread.streamErrorTitle")}
                </AlertTitle>
                {streamError.length > 0 && (
                  <AlertDescription className="text-ui-sm text-destructive-surface-foreground">
                    {streamError}
                  </AlertDescription>
                )}
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                void threadProjectionStore.getState().retryActiveSubscription()
              }
              className="shrink-0 gap-1.5 border-destructive bg-card text-ui-sm text-foreground hover:bg-surface-hover"
            >
              <RefreshCw className="size-3.5" />
              <span>{t("thread.streamRetryAction")}</span>
            </Button>
          </Alert>
        </div>
      )}

      {streamConnecting ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 py-8 text-muted-foreground">
          <Spinner className="size-4" />
          <span className="text-ui-control">
            {t("thread.connectingStream")}
          </span>
        </div>
      ) : rows.length > 0 ? (
        <ConversationTimeline
          threadId={thread.id}
          rows={rows}
          providerLabel={providerLabel}
          isStreaming={activeTurnRunning}
          matches={matches}
          activeMatchIndex={effectiveActiveMatchIndex}
          jumpNonce={searchJumpNonce}
        />
      ) : (
        <EmptyThreadOverview
          thread={projectedThread}
          providerLabel={providerLabel}
        />
      )}

      <InteractionDock
        threadId={thread.id}
        requests={pendingRequests}
        snapshotHydrated={snapshot !== null}
      />

      <div className="shrink-0 px-6 pb-5">
        <div className="mx-auto flex w-full max-w-3xl flex-col rounded-2xl border border-border bg-composer-tray p-1.5 shadow-composer-soft transition-colors focus-within:border-border-hover">
          {sendError && (
            <div className="flex items-start justify-between gap-2 px-3 pt-1 pb-1.5 text-ui-xs text-destructive">
              <span className="min-w-0 whitespace-pre-wrap break-words">
                {sendError}
              </span>
              <button
                type="button"
                aria-label={t("errors.dismiss")}
                onClick={() => setThreadSendError(thread.id, null)}
                className="shrink-0 rounded-sm p-0.5 text-destructive hover:bg-surface-hover"
              >
                <X className="size-3" />
              </button>
            </div>
          )}

          {activeTurnRunning && !sendError && (
            <div className="flex items-center gap-1.5 px-3 pt-1 pb-1.5 text-ui-xs text-muted-foreground">
              <Spinner className="size-3" />
              <span>
                {activeTurnStopping || isInterrupting
                  ? t("thread.stoppingTurnNotice")
                  : t("thread.sendingTurnNotice")}
              </span>
            </div>
          )}

          <div className="flex flex-col rounded-xl border border-border-subtle bg-card">
            <textarea
              rows={2}
              value={draft}
              onChange={(event) => {
                const next = event.target.value;
                setThreadDraft(thread.id, next);
                submitGuard.onDraftChanged(next);
                if (sendError) setThreadSendError(thread.id, null);
              }}
              onKeyDown={handleComposerKeyDown}
              placeholder={t("thread.composerPlaceholder", {
                provider: providerLabel,
              })}
              aria-label={t("home.composerLabel")}
              className="w-full resize-none bg-transparent px-3.5 pt-3 pb-2 text-ui-reading text-card-foreground placeholder:text-subtle-foreground focus:outline-none"
            />

            <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5">
              <div className="flex items-center gap-1.5 text-ui-sm text-warning">
                <ShieldCheck className="size-3.5" />
                <span>{t("home.permissionReadOnly")}</span>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-ui-xs text-muted-foreground">
                  {providerLabel}
                </span>
                {activeTurnRunning ? (
                  <Button
                    type="button"
                    size="sm"
                    aria-label={
                      activeTurnStopping || isInterrupting
                        ? t("thread.stoppingLabel")
                        : t("thread.stopLabel")
                    }
                    disabled={activeTurnStopping || isInterrupting}
                    onClick={() => void handleInterrupt()}
                    className="h-7 gap-1.5 rounded-full bg-destructive px-3 text-ui-xs font-medium text-destructive-foreground hover:bg-destructive-hover"
                  >
                    {activeTurnStopping || isInterrupting ? (
                      <>
                        <Spinner className="size-3" />
                        <span>{t("thread.stoppingLabel")}</span>
                      </>
                    ) : (
                      <>
                        <Square className="size-3 fill-current" />
                        <span>{t("thread.stopLabel")}</span>
                      </>
                    )}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="icon-sm"
                    aria-label={t("thread.sendLabel")}
                    disabled={sendDisabled}
                    onClick={() => void handleSend()}
                    className="size-7 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                  >
                    {isSubmitting ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <ArrowUp />
                    )}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
