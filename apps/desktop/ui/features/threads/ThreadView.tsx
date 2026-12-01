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
import { type ReactNode, useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  getActiveTurn,
  threadProjectionStore,
  useThreadProjection,
} from "@/agent/projection";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  type ComposerEditorHandle,
  QueuedTurnBanner,
  registerActiveComposerReferenceInserter,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
  useComposerAttachments,
} from "@/features/composer";
import {
  ComposerGitChangesPill,
  isGitWorkflowAvailable,
  useWorkspaceGitStore,
} from "@/features/git";
import { getDefaultDriverCapabilities } from "@/features/providers/providerCapabilitiesModel";
import { useLifecycleStore } from "@/features/shell/lifecycleStore";
import { useShellStore } from "@/features/shell/shellStore";
import { useStorageQuota } from "@/features/storage/useStorageQuota";
import { providerDisplayLabel } from "@/features/workspaces/workspaceUtils";
import { ArchivedThreadBanner } from "./ArchivedThreadBanner";
import { EmptyThreadOverview } from "./EmptyThreadOverview";
import { InteractionDock } from "./interactions/InteractionDock";
import { findPendingThreadRecovery } from "./recoveryModel";
import { ThreadComposerArea } from "./ThreadComposerArea";
import { ThreadRecoveryBanner } from "./ThreadRecoveryBanner";
import { ConversationTimeline } from "./timeline/ConversationTimeline";
import { ThreadSearchBar } from "./timeline/ThreadSearchBar";
import { buildTimelineRows } from "./timeline/timelineModel";
import { ExecutionPlanCapsule } from "./turn/ExecutionPlanCapsule";
import { useThreadActions } from "./useThreadActions";
import { useThreadSearch } from "./useThreadSearch";

export interface PrimedThreadSearch {
  query: string;
  turnId: string;
  matchKind?: "user" | "assistant";
  nonce: number;
}

interface ThreadViewProps {
  thread: Thread;
  workspace: Workspace | null;
  writeLeaseBusy?: boolean;
  searchOpen: boolean;
  searchFocusNonce: number;
  primedSearch?: PrimedThreadSearch | null;
  onSearchOpenChange: (open: boolean) => void;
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
  writeLeaseBusy = false,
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
  const richDraft = useShellStore(
    (state) => state.threadRichDrafts[thread.id] ?? null,
  );
  const draftTruncated = useShellStore((state) =>
    Boolean(state.threadDraftTruncated[thread.id]),
  );
  const composerEditorRef = useRef<ComposerEditorHandle | null>(null);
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
  const openProviderSettings = useShellStore(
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
  const activeTurnRunning = activeTurn !== null;
  const activeTurnStopping = activeTurn?.status === "stopping";
  const activeTurnInterruptible = activeTurn !== null && !activeTurnStopping;
  const latestTurnId = turns[turns.length - 1]?.id ?? null;

  const providerLabel =
    projectedThread.instanceDisplayName?.trim() ||
    providerDisplayLabel(projectedThread.provider.provider);
  const workspaceMissing = workspace !== null && !workspace.available;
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

  const resolvedWorkspacePath = workspace?.path ?? projectedThread.workspace;
  const effectiveInstanceId = resolveThreadExecutionInstanceId(projectedThread);
  const composerEditable =
    !isArchived &&
    !isInstanceDeleted &&
    !quotaReadOnly &&
    !exitSettling &&
    pendingRequests.length === 0;

  // Registers the active thread's Lexical composer so the File Explorer can insert `@` references into it.
  useEffect(() => {
    if (!composerEditable) return;
    return registerActiveComposerReferenceInserter((reference) => {
      composerEditorRef.current?.insertWorkspaceReference(reference);
    });
  }, [composerEditable]);
  const resolvedCapabilities = useMemo(
    () => resolveThreadComposerCapabilities(projectedThread, snapshot),
    [projectedThread, snapshot],
  );
  const attachments = useComposerAttachments({
    scopeKey: thread.id,
    providerId: projectedThread.provider.provider,
    capabilities: resolvedCapabilities,
    workspacePath: resolvedWorkspacePath,
    onDropWorkspaceReferences: (refs) => {
      for (const ref of refs) {
        composerEditorRef.current?.insertWorkspaceReference(ref);
      }
    },
    disabled:
      isArchived ||
      isInstanceDeleted ||
      quotaReadOnly ||
      activeTurnRunning ||
      exitSettling,
  });

  const readReadyAttachments = useCallback(() => {
    const items = useComposerAttachmentStore.getState().scopes[thread.id] ?? [];
    return toTurnAttachmentMetas(items);
  }, [thread.id]);

  const actions = useThreadActions({
    threadId: thread.id,
    projectedThreadId: projectedThread.id,
    workspacePath: workspace?.path ?? projectedThread.workspace,
    instanceId: effectiveInstanceId,
    permissionMode: projectedThread.permissionMode,
    modelId: projectedThread.modelId,
    reasoningEffort: projectedThread.reasoningEffort,
    activeTurn,
    latestTurnId,
    isArchived,
    quotaReadOnly,
    workspaceMissing,
    exitSettling,
    attachmentsCanSubmit: attachments.guard.canSubmit,
    readReadyAttachments,
    onClearSubmittedAttachments: attachments.clearSubmittedAttachments,
    pendingRecovery,
    composerEditorRef,
    dismissRecoveryTurn,
    onRestoreThread,
  });

  const search = useThreadSearch({
    rows,
    searchOpen,
    primedSearch,
    anchorNonce,
    platform,
    hasPendingInteraction: pendingRequests.length > 0,
    activeTurnInterruptible,
    onSearchOpenChange,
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

  const hasSubmitContent =
    draft.trim().length > 0 ||
    (richDraft?.references.length ?? 0) > 0 ||
    attachments.readyMetas.length > 0;
  const sendDisabled =
    !hasSubmitContent ||
    !attachments.guard.canSubmit ||
    isArchived ||
    isInstanceDeleted ||
    quotaReadOnly ||
    workspaceMissing ||
    actions.isSubmitting ||
    actions.isConfirmingRecovery ||
    activeTurnRunning ||
    exitSettling;

  const streamConnecting =
    projection === null ||
    (projection.status === "connecting" && snapshot === null);
  const streamError =
    projection?.status === "error"
      ? (projection.error ?? t("thread.streamErrorFallback"))
      : null;
  const isStopping = activeTurnStopping || actions.isInterrupting;

  const gitStatus = useWorkspaceGitStore((state) => state.status);
  const gitWorkspaceId = useWorkspaceGitStore((state) => state.workspaceId);
  const showComposerGitPill =
    !isArchived &&
    !workspaceMissing &&
    workspace !== null &&
    gitWorkspaceId === workspace.id &&
    isGitWorkflowAvailable(gitStatus);
  const showExecutionPlanCapsule =
    executionPlan !== null && executionPlan.steps.length > 0;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {searchOpen && (
        <div className="pointer-events-none absolute top-2 right-6 z-20 flex justify-end">
          <div className="pointer-events-auto">
            <ThreadSearchBar
              query={search.searchQuery}
              matchCount={search.matches.length}
              activeMatchIndex={search.effectiveActiveMatchIndex}
              focusNonce={searchFocusNonce}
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
          <Alert className="flex items-start justify-between gap-3 rounded-xl border border-warning bg-warning-surface text-warning-surface-foreground">
            <div className="flex min-w-0 items-start gap-2.5">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
              <div className="flex min-w-0 flex-col gap-0.5">
                <AlertTitle className="text-ui-control font-semibold text-warning-surface-foreground">
                  {t("thread.instanceDeletedTitle")}
                </AlertTitle>
                <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                  {t("thread.instanceDeletedDescription", {
                    instance: providerLabel,
                  })}
                </AlertDescription>
              </div>
            </div>
          </Alert>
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
          isStreaming={activeTurnRunning}
          retryDisabled={
            isArchived ||
            isInstanceDeleted ||
            quotaReadOnly ||
            workspaceMissing ||
            actions.isSubmitting ||
            actions.isConfirmingRecovery ||
            activeTurnRunning ||
            exitSettling ||
            (latestTurnId !== null &&
              actions.retriedFailedTurnId === latestTurnId)
          }
          onRetryTurn={(turnId, prompt) =>
            void actions.handleRetryTurn(turnId, prompt)
          }
          searchQuery={searchOpen ? search.searchQuery : ""}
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
            primedSearch?.turnId === anchoredTurnId
              ? primedSearch.matchKind
              : undefined
          }
          onClearAnchoredTurn={handleClearAnchoredTurn}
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
            isConfirming={actions.isConfirmingRecovery}
            onConfirmContinue={() => void actions.handleConfirmRecovery()}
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

      {(showExecutionPlanCapsule || showComposerGitPill) && (
        <div
          data-testid="execution-plan-dock"
          className="@container/plan-dock shrink-0 px-6 pb-2"
        >
          <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-center gap-2">
            {showExecutionPlanCapsule && (
              <ExecutionPlanCapsule plan={executionPlan} inline />
            )}
            {showComposerGitPill && (
              <ComposerGitChangesPill writeLeaseBusy={writeLeaseBusy} />
            )}
          </div>
        </div>
      )}

      {!isArchived && activeTurn?.status === "queued" && (
        <QueuedTurnBanner
          turn={activeTurn}
          cancelling={isStopping}
          disabled={exitSettling}
          onCancel={() => void actions.handleInterrupt()}
        />
      )}

      <ThreadComposerArea
        thread={projectedThread}
        workspacePath={workspace?.path ?? projectedThread.workspace}
        providerLabel={providerLabel}
        providerCapabilities={resolvedCapabilities}
        isArchived={isArchived}
        isInstanceDeleted={isInstanceDeleted}
        isRestoringArchive={actions.isRestoringArchive}
        quotaReadOnly={quotaReadOnly}
        hiddenByInteraction={!isArchived && pendingRequests.length > 0}
        activeTurnRunning={activeTurnRunning}
        isStopping={isStopping}
        exitSettling={exitSettling}
        isSubmitting={actions.isSubmitting}
        permissionModeUpdating={actions.isUpdatingPermissionMode}
        executionSettingsUpdating={actions.isUpdatingExecutionSettings}
        sendDisabled={sendDisabled}
        draft={draft}
        richDraft={richDraft}
        draftTruncated={draftTruncated}
        sendError={sendError}
        attachments={attachments.items}
        attachmentError={attachments.scopeError}
        providerWarnings={attachments.providerWarnings}
        isDragOver={attachments.isDragOver}
        dropZoneRef={attachments.dropZoneRef}
        canRestoreArchived={Boolean(onRestoreThread)}
        composerEditorRef={composerEditorRef}
        onRestoreArchived={() => void actions.handleRestoreArchived()}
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
        onComposerPasteFiles={attachments.handleNativePaste}
        onDropNonWorkspaceFiles={(files) =>
          attachments.stageFileList(files, "drop")
        }
        allowEmptySubmit={attachments.readyMetas.length > 0}
        onPickAttachments={() => void attachments.handlePickAttachments()}
        onRemoveAttachment={attachments.removeAttachment}
        onRetryAttachment={attachments.retryAttachment}
        onDismissAttachmentError={attachments.dismissError}
        onDismissDraftTruncated={() => dismissThreadDraftTruncated(thread.id)}
        onDismissSendError={() => setThreadSendError(thread.id, null)}
        onInterrupt={() => void actions.handleInterrupt()}
        onSend={() => void actions.handleSend()}
      />
    </div>
  );
}
