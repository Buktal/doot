/**
 * Active thread workbench stage backed by the read-only thread projection store.
 * Hosts live streaming turns, virtualized scrolling with anchoring, Mod+F in-thread search,
 * docked approval/question interactions, turn interruption, idempotent turn sending, and per-thread drafts.
 */
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowRight,
  ArrowUp,
  HardDrive,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { interruptTurn, sendTurn } from "@/agent/client";
import { getActiveTurn } from "@/agent/projection";
import {
  threadProjectionStore,
  useThreadProjection,
} from "@/agent/projectionStore";
import type { Thread, Workspace } from "@/agent/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useLifecycleStore } from "@/features/shell/lifecycleStore";
import { useShellStore } from "@/features/shell/shellStore";
import { ThreadExportMenu } from "@/features/storage/ThreadExportMenu";
import { useStorageQuota } from "@/features/storage/useStorageQuota";
import { providerDisplayLabel } from "@/features/workspaces/workspaceUtils";
import { isImeComposing, matchAppShortcut } from "@/lib/shortcuts";
import { extractErrorMessage } from "@/lib/utils";
import { ArchivedThreadBanner } from "./ArchivedThreadBanner";
import { ConversationTimeline } from "./ConversationTimeline";
import { EmptyThreadOverview } from "./EmptyThreadOverview";
import { ExecutionPlanCapsule } from "./ExecutionPlanCapsule";
import { InteractionDock } from "./InteractionDock";
import {
  isTurnNotActiveError,
  shouldEscapeTriggerStop,
} from "./interactionModel";
import { findPendingThreadRecovery } from "./recoveryModel";
import { ThreadRecoveryBanner } from "./ThreadRecoveryBanner";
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

export interface PrimedThreadSearch {
  query: string;
  turnId: string;
  nonce: number;
}

interface ThreadViewProps {
  thread: Thread;
  workspace: Workspace | null;
  searchOpen: boolean;
  searchFocusNonce: number;
  primedSearch?: PrimedThreadSearch | null;
  onSearchOpenChange: (open: boolean) => void;
  onRelocateWorkspace: (workspaceId: string) => Promise<Workspace | null>;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
  onRequestDeleteThread?: (thread: Thread) => void;
  /** Optional extra action slot rendered in the archived read-only banner (reserved for export in #31). */
  archivedBannerExtraActions?: ReactNode;
}

// Renders one active conversation thread with streaming projection, virtualized timeline, Mod+F search, and idempotent composer.
export function ThreadView({
  thread,
  workspace,
  searchOpen,
  searchFocusNonce,
  primedSearch = null,
  onSearchOpenChange,
  onRelocateWorkspace,
  onRestoreThread,
  onRequestDeleteThread,
  archivedBannerExtraActions,
}: ThreadViewProps) {
  const { t, i18n } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const draft = useShellStore((state) => state.threadDrafts[thread.id] ?? "");
  const draftTruncated = useShellStore((state) =>
    Boolean(state.threadDraftTruncated[thread.id]),
  );
  const setThreadDraft = useShellStore((state) => state.setThreadDraft);
  const dismissThreadDraftTruncated = useShellStore(
    (state) => state.dismissThreadDraftTruncated,
  );
  const sendError = useShellStore(
    (state) => state.threadSendErrors[thread.id] ?? null,
  );
  const setThreadSendError = useShellStore((state) => state.setThreadSendError);
  const openArchiveSettings = useShellStore(
    (state) => state.openArchiveSettings,
  );
  const { isReadOnly: quotaReadOnly } = useStorageQuota();
  const exitSettling = useLifecycleStore((state) => state.exitSettling);
  const reconciledTurns = useLifecycleStore((state) => state.reconciledTurns);
  const dismissedRecoveryTurnIds = useLifecycleStore(
    (state) => state.dismissedRecoveryTurnIds,
  );
  const dismissRecoveryTurn = useLifecycleStore(
    (state) => state.dismissRecoveryTurn,
  );

  const projection = useThreadProjection(thread.id);
  const snapshot = projection?.snapshot ?? null;
  const projectedThread = snapshot?.thread ?? thread;
  const isArchived = projectedThread.archivedAt !== null;
  const turns = snapshot?.turns ?? [];
  const totalTurnCount = snapshot?.totalTurnCount ?? turns.length;
  const hasMoreHistory = snapshot?.hasMoreHistory ?? false;
  const hasNewerHistory = projection?.hasNewerHistory ?? false;
  const loadingOlder = projection?.loadingOlder ?? false;
  const loadingNewer = projection?.loadingNewer ?? false;
  const historyError = projection?.historyError ?? null;
  const anchoredTurnId = projection?.anchoredTurnId ?? null;
  const pendingRequests = snapshot?.requests ?? [];
  const executionPlan = snapshot?.plan ?? null;
  const activeTurn = getActiveTurn(snapshot);
  const activeTurnRunning = activeTurn !== null;
  const activeTurnStopping = activeTurn?.status === "stopping";
  const activeTurnInterruptible = activeTurn !== null && !activeTurnStopping;

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isConfirmingRecovery, setIsConfirmingRecovery] = useState(false);
  const [isInterrupting, setIsInterrupting] = useState(false);
  const [isRestoringArchive, setIsRestoringArchive] = useState(false);
  const [retriedFailedTurnId, setRetriedFailedTurnId] = useState<string | null>(
    null,
  );
  const retriedFailedTurnIdRef = useRef<string | null>(null);
  const interruptInFlightRef = useRef<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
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
    onSearchOpenChange(true);
  }, [onSearchOpenChange]);

  // Closes the in-thread search bar; state reset runs in the effect below for both Esc/X and TitleBar toggles.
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

  // Primes in-thread search highlighting from a workspace search jump once the target turn is loaded.
  const appliedPrimedNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!primedSearch || primedSearch.nonce === appliedPrimedNonceRef.current) {
      return;
    }
    appliedPrimedNonceRef.current = primedSearch.nonce;
    setSearchQuery(primedSearch.query);
  }, [primedSearch]);

  // Aligns active match highlight to the first match inside the anchored turn after cross-page jump hydration.
  useEffect(() => {
    if (!primedSearch || !searchOpen || !anchoredTurnId) return;
    if (anchoredTurnId !== primedSearch.turnId) return;
    const matchIdx = matches.findIndex(
      (match) => rows[match.rowIndex]?.turnId === primedSearch.turnId,
    );
    if (matchIdx >= 0) {
      setActiveMatchIndex(matchIdx);
    }
  }, [anchoredTurnId, matches, primedSearch, rows, searchOpen]);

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

  // Requests the next older history page for this thread from the runtime projection store.
  const handleLoadOlderHistory = useCallback(() => {
    void threadProjectionStore.getState().loadOlderHistory(thread.id);
  }, [thread.id]);

  // Requests the next newer history page when viewing an anchored historical window.
  const handleLoadNewerHistory = useCallback(() => {
    void threadProjectionStore.getState().loadNewerHistory(thread.id);
  }, [thread.id]);

  // Returns an anchored historical window back to the latest live snapshot.
  const handleJumpToLatestHistory = useCallback(() => {
    void threadProjectionStore.getState().jumpToLatestHistory(thread.id);
  }, [thread.id]);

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
  const workspaceMissing = workspace !== null && !workspace.available;
  const pendingRecovery = useMemo(
    () =>
      findPendingThreadRecovery({
        snapshot,
        reconciledTurns,
        dismissedTurnIds: dismissedRecoveryTurnIds,
      }),
    [dismissedRecoveryTurnIds, reconciledTurns, snapshot],
  );
  const hasDraft = draft.trim().length > 0;
  const sendDisabled =
    !hasDraft ||
    isArchived ||
    quotaReadOnly ||
    workspaceMissing ||
    isSubmitting ||
    isConfirmingRecovery ||
    activeTurnRunning ||
    exitSettling;

  // Restores an archived thread in place so the user can resume sending turns immediately.
  const handleRestoreArchived = useCallback(async () => {
    if (!onRestoreThread || isRestoringArchive) return;
    setIsRestoringArchive(true);
    try {
      await onRestoreThread(projectedThread.id);
    } finally {
      setIsRestoringArchive(false);
    }
  }, [isRestoringArchive, onRestoreThread, projectedThread.id]);

  // Explicitly resumes an interrupted thread only after the user confirms via the recovery card.
  const handleConfirmRecovery = async () => {
    if (
      !pendingRecovery ||
      isArchived ||
      quotaReadOnly ||
      workspaceMissing ||
      activeTurnRunning ||
      isConfirmingRecovery ||
      exitSettling
    ) {
      return;
    }
    setIsConfirmingRecovery(true);
    setThreadSendError(thread.id, null);
    try {
      await sendTurn({
        threadId: thread.id,
        turnId: crypto.randomUUID(),
        prompt: pendingRecovery.resumePrompt,
      });
      dismissRecoveryTurn(pendingRecovery.turnId);
    } catch (error) {
      setThreadSendError(
        thread.id,
        extractErrorMessage(error) || t("errors.sendTurnFailed"),
      );
    } finally {
      setIsConfirmingRecovery(false);
    }
  };

  // Clears the retry latch once the thread advances past that failed turn or switches threads.
  const latestTurnId = turns[turns.length - 1]?.id ?? null;
  useEffect(() => {
    if (
      retriedFailedTurnIdRef.current !== null &&
      latestTurnId !== retriedFailedTurnIdRef.current
    ) {
      retriedFailedTurnIdRef.current = null;
      setRetriedFailedTurnId(null);
    }
  }, [latestTurnId]);

  // Retries the latest failed turn by submitting its original prompt as a new appended turn under the same idempotent guard.
  const handleRetryTurn = useCallback(
    async (failedTurnId: string, failedPrompt: string) => {
      if (
        isArchived ||
        quotaReadOnly ||
        workspaceMissing ||
        activeTurnRunning ||
        isConfirmingRecovery ||
        exitSettling ||
        retriedFailedTurnIdRef.current === failedTurnId
      ) {
        return;
      }
      await dispatchIdempotentTurn({
        guard: submitGuard,
        threadId: thread.id,
        readDraft: () => failedPrompt,
        send: sendTurn,
        onSubmittingChange: setIsSubmitting,
        onBeforeSend: () => setThreadSendError(thread.id, null),
        onSuccess: () => {
          // Latch the retried turnId BEFORE unlocking submitGuard so rapid clicks before turnAdded cannot fire a duplicate turn.
          retriedFailedTurnIdRef.current = failedTurnId;
          setRetriedFailedTurnId(failedTurnId);
          if (pendingRecovery) dismissRecoveryTurn(pendingRecovery.turnId);
        },
        onFailure: (message) => setThreadSendError(thread.id, message),
        fallbackError: t("errors.sendTurnFailed"),
      });
    },
    [
      activeTurnRunning,
      dismissRecoveryTurn,
      exitSettling,
      isArchived,
      isConfirmingRecovery,
      pendingRecovery,
      quotaReadOnly,
      setThreadSendError,
      submitGuard,
      t,
      thread.id,
      workspaceMissing,
    ],
  );

  // Dispatches one idempotent turn reading live draft state and clearing it before releasing the guard lock.
  const handleSend = async () => {
    if (
      isArchived ||
      quotaReadOnly ||
      workspaceMissing ||
      activeTurnRunning ||
      exitSettling
    ) {
      return;
    }
    await dispatchIdempotentTurn({
      guard: submitGuard,
      threadId: thread.id,
      readDraft: () => useShellStore.getState().threadDrafts[thread.id] ?? "",
      send: sendTurn,
      onSubmittingChange: setIsSubmitting,
      onBeforeSend: () => setThreadSendError(thread.id, null),
      onSuccess: () => {
        setThreadDraft(thread.id, "");
        if (pendingRecovery) dismissRecoveryTurn(pendingRecovery.turnId);
      },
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
  const streamError =
    projection?.status === "error"
      ? (projection.error ?? t("thread.streamErrorFallback"))
      : null;
  const isStopping = activeTurnStopping || isInterrupting;
  const stopActionLabel = isStopping
    ? t("thread.stoppingLabel")
    : t("thread.stopLabel");

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {searchOpen && (
        <div className="pointer-events-none absolute top-2 right-6 z-20 flex justify-end">
          <div className="pointer-events-auto">
            <ThreadSearchBar
              query={searchQuery}
              matchCount={matches.length}
              activeMatchIndex={effectiveActiveMatchIndex}
              focusNonce={searchFocusNonce}
              loadedTurnCount={turns.length}
              totalTurnCount={totalTurnCount}
              hasMoreHistory={hasMoreHistory}
              hasNewerHistory={hasNewerHistory}
              loadingOlder={loadingOlder}
              onLoadOlderHistory={handleLoadOlderHistory}
              onQueryChange={handleSearchQueryChange}
              onNext={() => stepSearch(1)}
              onPrev={() => stepSearch(-1)}
              onClose={closeSearch}
            />
          </div>
        </div>
      )}

      {isArchived && (
        <ArchivedThreadBanner
          thread={projectedThread}
          locale={i18n.language}
          restoring={isRestoringArchive}
          onRestore={() => void handleRestoreArchived()}
          onRequestDelete={() => onRequestDeleteThread?.(projectedThread)}
          extraActions={archivedBannerExtraActions}
        />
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
          isStreaming={activeTurnRunning}
          pendingInteractionTurnId={pendingRequests[0]?.turnId ?? null}
          retryDisabled={
            isArchived ||
            quotaReadOnly ||
            workspaceMissing ||
            isSubmitting ||
            isConfirmingRecovery ||
            activeTurnRunning ||
            exitSettling ||
            (latestTurnId !== null && retriedFailedTurnId === latestTurnId)
          }
          onRetryTurn={(turnId, prompt) => void handleRetryTurn(turnId, prompt)}
          searchQuery={searchOpen ? searchQuery : ""}
          matches={matches}
          activeMatchIndex={effectiveActiveMatchIndex}
          jumpNonce={searchJumpNonce}
          loadedTurnCount={turns.length}
          totalTurnCount={totalTurnCount}
          hasMoreHistory={hasMoreHistory}
          hasNewerHistory={hasNewerHistory}
          loadingOlder={loadingOlder}
          loadingNewer={loadingNewer}
          historyError={historyError}
          anchoredTurnId={anchoredTurnId}
          onLoadOlderHistory={handleLoadOlderHistory}
          onLoadNewerHistory={handleLoadNewerHistory}
          onJumpToLatestHistory={handleJumpToLatestHistory}
        />
      ) : (
        <EmptyThreadOverview
          thread={projectedThread}
          providerLabel={providerLabel}
        />
      )}

      {!isArchived &&
        !quotaReadOnly &&
        pendingRecovery &&
        pendingRequests.length === 0 && (
          <ThreadRecoveryBanner
            recovery={pendingRecovery}
            workspaceMissing={workspaceMissing}
            isConfirming={isConfirmingRecovery}
            onConfirmContinue={() => void handleConfirmRecovery()}
            onDismiss={() => dismissRecoveryTurn(pendingRecovery.turnId)}
          />
        )}

      {!isArchived && (
        <InteractionDock
          threadId={thread.id}
          requests={pendingRequests}
          snapshotHydrated={snapshot !== null}
        />
      )}

      <ExecutionPlanCapsule plan={executionPlan} />

      <div className="shrink-0 px-6 pb-5">
        {isArchived ? (
          <div
            data-testid="archived-composer-readonly"
            className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-border-subtle bg-panel px-4 py-3"
          >
            <div className="flex min-w-0 items-center gap-2 text-ui-control text-muted-foreground">
              <Archive className="size-4 shrink-0 text-subtle-foreground" />
              <span>{t("archive.composerReadOnlyNotice")}</span>
            </div>
            {onRestoreThread && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isRestoringArchive}
                onClick={() => void handleRestoreArchived()}
                className="shrink-0 gap-1.5 text-ui-control"
              >
                {isRestoringArchive ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <RotateCcw className="size-3.5" />
                )}
                <span>{t("archive.restoreToContinue")}</span>
              </Button>
            )}
          </div>
        ) : quotaReadOnly && !activeTurnRunning ? (
          <div
            data-testid="quota-composer-readonly"
            className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-destructive bg-destructive-surface px-4 py-3 text-destructive-surface-foreground"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <HardDrive className="mt-0.5 size-4 shrink-0 text-destructive" />
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-ui-control font-semibold">
                  {t("storage.composerReadOnlyTitle")}
                </span>
                <span className="text-ui-sm">
                  {t("storage.composerReadOnlyDescription")}
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <ThreadExportMenu
                thread={projectedThread}
                label={t("export.exportCurrentSession")}
                buttonVariant="outline"
                testId="quota-composer-export"
              />
              <Button
                type="button"
                data-testid="quota-composer-cleanup"
                size="sm"
                variant="secondary"
                onClick={openArchiveSettings}
                className="shrink-0 gap-1.5 text-ui-control"
              >
                <span>{t("storage.goToCleanupAction")}</span>
                <ArrowRight className="size-3.5" />
              </Button>
            </div>
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-3xl flex-col rounded-2xl border border-border bg-panel shadow-composer-soft transition-colors focus-within:border-border-hover">
            {draftTruncated && (
              <div
                data-testid="draft-truncated-notice"
                className="flex items-start justify-between gap-2 border-b border-border-subtle bg-warning-surface px-4 py-2 text-ui-xs text-warning-surface-foreground"
              >
                <span className="min-w-0 whitespace-pre-wrap break-words">
                  {t("thread.draftTruncatedNotice")}
                </span>
                <button
                  type="button"
                  aria-label={t("errors.dismiss")}
                  onClick={() => dismissThreadDraftTruncated(thread.id)}
                  className="shrink-0 rounded-sm p-0.5 text-warning-surface-foreground hover:bg-surface-hover"
                >
                  <X className="size-3" />
                </button>
              </div>
            )}

            {sendError && (
              <div className="flex items-start justify-between gap-2 border-b border-border-subtle px-4 py-2 text-ui-xs text-destructive">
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
              className="w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-ui-reading text-foreground placeholder:text-subtle-foreground focus:outline-none"
            />

            <div className="flex items-center justify-between gap-2 px-3 pb-2.5">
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
                    size="icon-sm"
                    aria-label={stopActionLabel}
                    title={stopActionLabel}
                    disabled={isStopping || exitSettling}
                    onClick={() => void handleInterrupt()}
                    className="size-7 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                  >
                    {isStopping ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <Square className="size-2.5 fill-current" />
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
        )}
      </div>
    </div>
  );
}
