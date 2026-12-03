/**
 * Active thread workbench stage backed by the read-only thread projection store.
 * Composes timeline virtualization, Mod+F search, banners, interaction dock, execution plan capsule, and composer.
 */

import type {
  ProviderCapabilities,
  Thread,
  ThreadSnapshot,
  Workspace,
} from "@pamu/contracts";
import { AlertCircle, AlertTriangle, RefreshCw } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  getActiveTurn,
  getInterruptedRestore,
  threadProjectionStore,
  useThreadProjection,
} from "@/agent/projection";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { Spinner } from "@/components/ui/spinner";
import {
  type CheckpointRestoreContext,
  InterruptedRestoreBanner,
} from "@/features/checkpoints";
import {
  type ComposerEditorHandle,
  QueuedTurnBanner,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
  useComposerAttachments,
} from "@/features/composer";
import {
  ComposerGitChangesPill,
  shouldShowComposerGitPill,
  useGitWorkflowStore,
  useWorkspaceGitStore,
  useWriteLeaseBusy,
} from "@/features/git";
import { getDefaultDriverCapabilities } from "@/features/providers";
import { useLifecycleStore } from "@/features/shell/lifecycle";
import { useStorageQuota } from "@/features/storage";
import {
  buildExecutionRootKey,
  normalizeWorktreePath,
  providerDisplayLabel,
  resolveThreadExecutionPath,
} from "@/features/workspaces";
import {
  canRebuildMissingWorktree,
  isThreadWorktreeMissing,
  MissingWorktreeBanner,
  rebuildMissingThreadWorktree,
} from "@/features/worktrees/creation";
import { useDraftStore, useNavigationStore, useSettingsStore } from "@/state";
import { ArchivedThreadBanner } from "./ArchivedThreadBanner";
import { EmptyThreadOverview } from "./EmptyThreadOverview";
import { InteractionDock } from "./interactions/InteractionDock";
import { findPendingThreadRecovery } from "./submission/recoveryModel";
import { isThreadComposerAttachmentsDisabled } from "./submission/threadActivityModel";
import { ThreadComposerArea } from "./ThreadComposerArea";
import { ThreadRecoveryBanner } from "./ThreadRecoveryBanner";
import { ConversationTimeline } from "./timeline/ConversationTimeline";
import { ThreadSearchBar } from "./timeline/ThreadSearchBar";
import { buildTimelineRows } from "./timeline/timelineModel";
import { ExecutionPlanCapsule } from "./turn/ExecutionPlanCapsule";
import { useThreadActions } from "./useThreadActions";
import { useThreadSearch } from "./useThreadSearch";

interface ThreadViewProps {
  thread: Thread;
  workspace: Workspace | null;
  onRelocateWorkspace: (workspaceId: string) => Promise<Workspace | null>;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
  onRequestDeleteThread?: (thread: Thread) => void;
  /** Optional extra action slot rendered in the archived read-only banner (such as thread export controls). */
  archivedBannerExtraActions?: ReactNode;
}

// Resolves the provider instance identifier that should receive persisted execution defaults for a thread.
export function resolveThreadExecutionInstanceId(thread: Thread): string {
  return thread.instanceId ?? thread.provider.provider;
}

// Resolves thread composer capabilities, falling back to driver baselines until live session capabilities arrive.
export function resolveThreadComposerCapabilities(
  thread: Thread,
  snapshot: ThreadSnapshot | null,
): ProviderCapabilities {
  return (
    snapshot?.capabilities ??
    getDefaultDriverCapabilities(thread.provider.provider)
  );
}

// Renders one active conversation thread with streaming projection, virtualized timeline, Mod+F search, and idempotent composer.
export function ThreadView({
  thread,
  workspace,
  onRelocateWorkspace,
  onRestoreThread,
  onRequestDeleteThread,
  archivedBannerExtraActions,
}: ThreadViewProps) {
  const { t, i18n } = useTranslation();
  const draft = useDraftStore((state) => state.threadDrafts[thread.id] ?? "");
  const richDraft = useDraftStore(
    (state) => state.threadRichDrafts[thread.id] ?? null,
  );
  const draftTruncated = useDraftStore((state) =>
    Boolean(state.threadDraftTruncated[thread.id]),
  );
  const composerEditorRef = useRef<ComposerEditorHandle | null>(null);
  const setThreadDraft = useDraftStore((state) => state.setThreadDraft);
  const dismissThreadDraftTruncated = useDraftStore(
    (state) => state.dismissThreadDraftTruncated,
  );
  const sendError = useDraftStore(
    (state) => state.threadSendErrors[thread.id] ?? null,
  );
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);
  const openArchiveSettings = useNavigationStore(
    (state) => state.openArchiveSettings,
  );
  const openProviderSettings = useSettingsStore(
    (state) => state.openProviderSettings,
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
  const isInstanceDeleted = projectedThread.instanceDeleted;
  const turns = snapshot?.turns ?? [];
  const totalTurnCount = snapshot?.totalTurnCount ?? turns.length;
  const hasMoreHistory = snapshot?.hasMoreHistory ?? false;
  const hasNewerHistory = projection?.hasNewerHistory ?? false;
  const loadingOlder = projection?.loadingOlder ?? false;
  const loadingNewer = projection?.loadingNewer ?? false;
  const historyError = projection?.historyError ?? null;
  const anchoredTurnId = projection?.anchoredTurnId ?? null;
  const anchorNonce = projection?.anchorNonce ?? 0;
  const pendingRequests = snapshot?.requests ?? [];
  const executionPlan = snapshot?.plan ?? null;
  const activeTurn = getActiveTurn(snapshot);
  const latestTurnId = turns[turns.length - 1]?.id ?? null;

  const providerLabel =
    projectedThread.instanceDisplayName?.trim() ||
    providerDisplayLabel(projectedThread.provider.provider);
  const workspaceMissing = workspace !== null && !workspace.available;
  const worktreeMissing =
    !workspaceMissing && isThreadWorktreeMissing(projectedThread);
  const canRebuildWorktree =
    worktreeMissing && canRebuildMissingWorktree(projectedThread);
  const [isRebuildingWorktree, setIsRebuildingWorktree] = useState(false);
  const [rebuildWorktreeError, setRebuildWorktreeError] = useState<
    string | null
  >(null);

  useEffect(() => {
    if (!worktreeMissing) {
      setRebuildWorktreeError(null);
    }
  }, [worktreeMissing]);

  // Explicitly rebuilds the thread's missing managed Worktree from its preserved local branch.
  const handleRebuildWorktree = useCallback(async () => {
    if (isRebuildingWorktree || !canRebuildWorktree) return;
    setIsRebuildingWorktree(true);
    setRebuildWorktreeError(null);
    try {
      const outcome = await rebuildMissingThreadWorktree(projectedThread.id);
      if (!outcome.ok) {
        setRebuildWorktreeError(outcome.errorMessage);
      }
    } finally {
      setIsRebuildingWorktree(false);
    }
  }, [canRebuildWorktree, isRebuildingWorktree, projectedThread.id]);
  const pendingInteractionTurnId = pendingRequests[0]?.turnId ?? null;
  const rows = useMemo(
    () => buildTimelineRows(turns, pendingInteractionTurnId),
    [pendingInteractionTurnId, turns],
  );
  const pendingRecovery = useMemo(
    () =>
      findPendingThreadRecovery({
        snapshot,
        reconciledTurns,
        dismissedTurnIds: dismissedRecoveryTurnIds,
      }),
    [dismissedRecoveryTurnIds, reconciledTurns, snapshot],
  );

  const threadWorktreePath = normalizeWorktreePath(
    projectedThread.worktreePath,
  );
  const threadWorkspaceId =
    workspace?.id ?? projectedThread.workspaceId ?? null;
  const threadRootKey = threadWorkspaceId
    ? buildExecutionRootKey(threadWorkspaceId, threadWorktreePath)
    : null;
  const resolvedExecutionPath = resolveThreadExecutionPath(
    projectedThread,
    workspace,
  );
  const effectiveInstanceId = resolveThreadExecutionInstanceId(projectedThread);
  const resolvedCapabilities = useMemo(
    () => resolveThreadComposerCapabilities(projectedThread, snapshot),
    [projectedThread, snapshot],
  );
  const attachments = useComposerAttachments({
    scopeKey: thread.id,
    providerId: projectedThread.provider.provider,
    capabilities: resolvedCapabilities,
    workspacePath: resolvedExecutionPath,
    workspaceId: threadWorkspaceId,
    worktreePath: threadWorktreePath,
    editorRef: composerEditorRef,
    disabled: isThreadComposerAttachmentsDisabled({
      isArchived,
      isInstanceDeleted,
      quotaReadOnly,
      worktreeMissing,
      activeTurnRunning: activeTurn !== null,
      exitSettling,
    }),
    // Keep in-workspace `@` reference drops enabled while streaming (consistent with typing and File Explorer insertion).
    allowWorkspaceDrops:
      !isArchived &&
      !isInstanceDeleted &&
      !quotaReadOnly &&
      !worktreeMissing &&
      !exitSettling &&
      pendingRequests.length === 0,
  });

  const readReadyAttachments = useCallback(() => {
    const items = useComposerAttachmentStore.getState().scopes[thread.id] ?? [];
    return toTurnAttachmentMetas(items);
  }, [thread.id]);

  const hasSubmitContent =
    draft.trim().length > 0 ||
    (richDraft?.references.length ?? 0) > 0 ||
    attachments.readyMetas.length > 0;

  const actions = useThreadActions({
    threadId: thread.id,
    projectedThreadId: projectedThread.id,
    workspacePath: resolvedExecutionPath,
    workspaceId: threadWorkspaceId,
    worktreePath: threadWorktreePath,
    instanceId: effectiveInstanceId,
    permissionMode: projectedThread.permissionMode,
    modelId: projectedThread.modelId,
    reasoningEffort: projectedThread.reasoningEffort,
    activeTurn,
    latestTurnId,
    isArchived,
    isInstanceDeleted,
    hasPendingInteraction: pendingRequests.length > 0,
    quotaReadOnly,
    workspaceMissing,
    worktreeMissing,
    exitSettling,
    hasSubmitContent,
    attachmentsCanSubmit: attachments.guard.canSubmit,
    readReadyAttachments,
    onClearSubmittedAttachments: attachments.clearSubmittedAttachments,
    pendingRecovery,
    composerEditorRef,
    dismissRecoveryTurn,
    onRestoreThread,
  });

  const { activity } = actions;

  const search = useThreadSearch({
    rows,
    anchorNonce,
    hasPendingInteraction: pendingRequests.length > 0,
    activeTurnInterruptible: activity.activeTurnInterruptible,
    onInterrupt: actions.handleInterrupt,
  });

  const handleClearAnchoredTurn = useCallback(() => {
    threadProjectionStore.getState().clearAnchoredTurn(thread.id);
  }, [thread.id]);

  const handleLoadOlderHistory = useCallback(() => {
    void threadProjectionStore.getState().loadOlderHistory(thread.id);
  }, [thread.id]);

  const handleLoadNewerHistory = useCallback(() => {
    void threadProjectionStore.getState().loadNewerHistory(thread.id);
  }, [thread.id]);

  const handleJumpToLatestHistory = useCallback(() => {
    void threadProjectionStore.getState().jumpToLatestHistory(thread.id);
  }, [thread.id]);

  const streamConnecting =
    projection === null ||
    (projection.status === "connecting" && snapshot === null);
  const streamError =
    projection?.status === "error"
      ? (projection.error ?? t("thread.streamErrorFallback"))
      : null;

  const gitStatus = useWorkspaceGitStore((state) => state.status);
  const gitRootKey = useWorkspaceGitStore((state) => state.rootKey);
  const activeBranchPullRequest = useGitWorkflowStore(
    (state) => state.activeBranchPullRequest,
  );
  const writeLeaseBusy = useWriteLeaseBusy();
  const interruptedRestore = getInterruptedRestore(snapshot);
  const checkpointRestoreContext = useMemo<CheckpointRestoreContext>(
    () => ({
      isArchived,
      workspaceMissing,
      worktreeMissing,
      hasInterruptedRestore: interruptedRestore !== null,
      hasPendingInteraction: pendingRequests.length > 0,
      activeTurnStatus: activeTurn?.status ?? null,
      writeLeaseBusy,
    }),
    [
      activeTurn?.status,
      interruptedRestore,
      isArchived,
      pendingRequests.length,
      workspaceMissing,
      worktreeMissing,
      writeLeaseBusy,
    ],
  );
  const showComposerGitPill =
    !isArchived &&
    !workspaceMissing &&
    !worktreeMissing &&
    workspace !== null &&
    threadRootKey !== null &&
    gitRootKey === threadRootKey &&
    shouldShowComposerGitPill(gitStatus, activeBranchPullRequest);
  const showExecutionPlanCapsule =
    executionPlan !== null && executionPlan.steps.length > 0;

  return (
    <div
      data-thread-phase={activity.phase}
      className="relative flex min-h-0 flex-1 flex-col"
    >
      {search.searchOpen && (
        <div className="pointer-events-none absolute top-2 right-6 z-20 flex justify-end">
          <div className="pointer-events-auto">
            <ThreadSearchBar
              query={search.searchQuery}
              matchCount={search.matches.length}
              activeMatchIndex={search.effectiveActiveMatchIndex}
              focusNonce={search.searchFocusNonce}
              loadedTurnCount={turns.length}
              totalTurnCount={totalTurnCount}
              hasMoreHistory={hasMoreHistory}
              hasNewerHistory={hasNewerHistory}
              loadingOlder={loadingOlder}
              onLoadOlderHistory={handleLoadOlderHistory}
              onQueryChange={search.handleSearchQueryChange}
              onNext={() => search.stepSearch(1)}
              onPrev={() => search.stepSearch(-1)}
              onClose={search.closeSearch}
            />
          </div>
        </div>
      )}

      {isArchived && (
        <ArchivedThreadBanner
          thread={projectedThread}
          locale={i18n.language}
          restoring={actions.isRestoringArchive}
          onRestore={() => void actions.handleRestoreArchived()}
          onRequestDelete={() => onRequestDeleteThread?.(projectedThread)}
          extraActions={archivedBannerExtraActions}
        />
      )}

      {isInstanceDeleted && (
        <div className="shrink-0 px-6 pt-4">
          <StatusAlert
            tone="warning"
            icon={<AlertTriangle />}
            title={t("thread.instanceDeletedTitle")}
            description={t("thread.instanceDeletedDescription", {
              instance: providerLabel,
            })}
            className="rounded-xl px-4 py-3"
          />
        </div>
      )}

      {workspaceMissing && workspace && (
        <div className="shrink-0 px-6 pt-4">
          <StatusAlert
            tone="warning"
            icon={<AlertTriangle />}
            title={t("thread.workspaceMissingTitle")}
            description={t("thread.workspaceMissingDescription", {
              path: workspace.path,
            })}
            className="rounded-xl px-4 py-3"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void onRelocateWorkspace(workspace.id)}
                className="gap-1.5 border-warning bg-card text-foreground"
              >
                <RefreshCw />
                <span>{t("thread.relocateAction")}</span>
              </Button>
            }
          />
        </div>
      )}

      {worktreeMissing && (
        <MissingWorktreeBanner
          thread={projectedThread}
          rebuilding={isRebuildingWorktree}
          rebuildError={rebuildWorktreeError}
          onRebuild={() => void handleRebuildWorktree()}
        />
      )}

      <InterruptedRestoreBanner threadId={thread.id} />

      {streamError !== null && (
        <div className="shrink-0 px-6 pt-3">
          <StatusAlert
            tone="destructive"
            icon={<AlertCircle />}
            title={t("thread.streamErrorTitle")}
            description={streamError.length > 0 ? streamError : undefined}
            className="rounded-xl px-4 py-3"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  void threadProjectionStore
                    .getState()
                    .retryActiveSubscription()
                }
                className="gap-1.5 border-destructive bg-card text-foreground"
              >
                <RefreshCw />
                <span>{t("thread.streamRetryAction")}</span>
              </Button>
            }
          />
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
          isStreaming={activity.activeTurnRunning}
          retryDisabled={activity.retryDisabled}
          onRetryTurn={(turnId, prompt) =>
            void actions.handleRetryTurn(turnId, prompt)
          }
          searchQuery={search.searchOpen ? search.searchQuery : ""}
          matches={search.matches}
          activeMatchIndex={search.effectiveActiveMatchIndex}
          jumpNonce={search.searchJumpNonce}
          loadedTurnCount={turns.length}
          totalTurnCount={totalTurnCount}
          hasMoreHistory={hasMoreHistory}
          hasNewerHistory={hasNewerHistory}
          loadingOlder={loadingOlder}
          loadingNewer={loadingNewer}
          historyError={historyError}
          anchoredTurnId={anchoredTurnId}
          anchorNonce={anchorNonce}
          anchoredRowKind={
            search.primedSearch?.turnId === anchoredTurnId
              ? search.primedSearch.matchKind
              : undefined
          }
          onClearAnchoredTurn={handleClearAnchoredTurn}
          onLoadOlderHistory={handleLoadOlderHistory}
          onLoadNewerHistory={handleLoadNewerHistory}
          onJumpToLatestHistory={handleJumpToLatestHistory}
          checkpointRestoreContext={checkpointRestoreContext}
        />
      ) : (
        <EmptyThreadOverview
          thread={projectedThread}
          providerLabel={providerLabel}
        />
      )}

      {activity.showRecoveryBanner && pendingRecovery && (
        <ThreadRecoveryBanner
          recovery={pendingRecovery}
          workspaceMissing={workspaceMissing}
          isConfirming={actions.isConfirmingRecovery}
          onConfirmContinue={() => void actions.handleConfirmRecovery()}
          onDismiss={() => dismissRecoveryTurn(pendingRecovery.turnId)}
        />
      )}

      {activity.showInteractionDock && (
        <InteractionDock
          threadId={thread.id}
          requests={pendingRequests}
          snapshotHydrated={snapshot !== null}
        />
      )}

      {(showExecutionPlanCapsule || showComposerGitPill) && (
        <div
          data-testid="execution-plan-dock"
          className="@container/plan-dock shrink-0 px-6 pb-2"
        >
          <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-center gap-2">
            {showExecutionPlanCapsule && (
              <ExecutionPlanCapsule plan={executionPlan} inline />
            )}
            {showComposerGitPill && <ComposerGitChangesPill />}
          </div>
        </div>
      )}

      {activity.showQueuedBanner && activeTurn && (
        <QueuedTurnBanner
          turn={activeTurn}
          cancelling={activity.isStopping}
          disabled={exitSettling}
          onCancel={() => void actions.handleInterrupt()}
        />
      )}

      <ThreadComposerArea
        thread={projectedThread}
        workspacePath={resolvedExecutionPath}
        workspaceId={threadWorkspaceId}
        worktreePath={threadWorktreePath}
        providerLabel={providerLabel}
        providerCapabilities={resolvedCapabilities}
        activity={activity}
        isRestoringArchive={actions.isRestoringArchive}
        isRebuildingWorktree={isRebuildingWorktree}
        canRebuildWorktree={canRebuildWorktree}
        exitSettling={exitSettling}
        isSubmitting={actions.isSubmitting}
        permissionModeUpdating={actions.isUpdatingPermissionMode}
        executionSettingsUpdating={actions.isUpdatingExecutionSettings}
        draft={draft}
        richDraft={richDraft}
        draftTruncated={draftTruncated}
        sendError={sendError}
        attachments={attachments}
        canRestoreArchived={Boolean(onRestoreThread)}
        composerEditorRef={composerEditorRef}
        onRestoreArchived={() => void actions.handleRestoreArchived()}
        onRebuildWorktree={() => void handleRebuildWorktree()}
        onOpenArchiveSettings={openArchiveSettings}
        onOpenProviderSettings={() => {
          openProviderSettings(projectedThread.instanceId);
        }}
        onPermissionModeChange={(mode) =>
          void actions.handleChangePermissionMode(mode)
        }
        onExecutionSettingsChange={(next) =>
          void actions.handleChangeExecutionSettings(next)
        }
        onDraftChange={(change) => {
          setThreadDraft(thread.id, change.text, {
            editorStateJson: change.editorStateJson,
            references: change.references,
          });
          actions.submitGuard.onDraftChanged(change.text);
          if (sendError && !change.hasInvalidReferences) {
            setThreadSendError(thread.id, null);
          }
        }}
        onDismissDraftTruncated={() => dismissThreadDraftTruncated(thread.id)}
        onDismissSendError={() => setThreadSendError(thread.id, null)}
        onInterrupt={() => void actions.handleInterrupt()}
        onSend={() => void actions.handleSend()}
      />
    </div>
  );
}
