/**
 * Renders the centered ZCode-inspired home workbench canvas (modeled on zcode-home-dark.png).
 * Features a subtle brand watermark, time-of-day greeting, double-layered composer with real workspace/branch and multi-provider selectors, and starter pills.
 */

import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  Bug,
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Layers,
  Paperclip,
  Plus,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { sendTurn } from "@/agent/client";
import type { PermissionMode } from "@/agent/types";
import { BrandWatermark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  AttachmentStrip,
  ComposerDropOverlay,
  HOME_ATTACHMENT_SCOPE,
  PermissionModeSelector,
  resolveProviderSeedPermissionMode,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
  useComposerAttachments,
} from "@/features/composer";
import type { CoreProviderId } from "@/features/providers/providerCatalog";
import { readinessBadgeSpec } from "@/features/providers/providerReadiness";
import { useCoreProviders } from "@/features/providers/useCoreProviders";
import { useShellStore } from "@/features/shell/shellStore";
import { useStorageQuota } from "@/features/storage/useStorageQuota";
import {
  dispatchIdempotentTurn,
  TurnSubmitGuard,
  threadSubmitRegistry,
} from "@/features/threads";
import { useWorkspaces } from "@/features/workspaces/useWorkspaces";
import { truncatePathMiddle } from "@/features/workspaces/workspaceUtils";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

// Picks a natural time-of-day greeting translation key based on local wall-clock hour.
function greetingKeyForHour(hour: number): string {
  if (hour < 12) return "home.greetingMorning";
  if (hour < 18) return "home.greetingAfternoon";
  return "home.greetingEvening";
}

// Primary workspace home stage hosting the greeting, layered composer, and quick starter pills.
export function HomeView() {
  const { t } = useTranslation();
  const setActiveView = useShellStore((state) => state.setActiveView);
  const selectWorkspace = useShellStore((state) => state.selectWorkspace);
  const settings = useShellStore((state) => state.settings);
  const setProviderDefaultPermissionMode = useShellStore(
    (state) => state.setProviderDefaultPermissionMode,
  );
  const setThreadDraft = useShellStore((state) => state.setThreadDraft);
  const setThreadSendError = useShellStore((state) => state.setThreadSendError);
  const openProviderSettings = useShellStore(
    (state) => state.openProviderSettings,
  );
  const openArchiveSettings = useShellStore(
    (state) => state.openArchiveSettings,
  );
  const { isReadOnly: quotaReadOnly } = useStorageQuota();
  const { providers, activeProvider, selectProvider } = useCoreProviders();
  const {
    workspaces,
    activeWorkspace,
    isBusy,
    hostActionsAvailable,
    openWorkspaceWithPicker,
    relocateWorkspaceWithPicker,
    createWorkspaceThread,
    refreshWorkspaces,
  } = useWorkspaces();
  const [draft, setDraft] = useState("");
  const [noticeVisible, setNoticeVisible] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [permissionOverrides, setPermissionOverrides] = useState<
    Partial<Record<CoreProviderId, PermissionMode>>
  >({});
  const submitGuardRef = useRef<TurnSubmitGuard>(new TurnSubmitGuard());

  const selectedPermissionMode =
    permissionOverrides[activeProvider.meta.id] ??
    resolveProviderSeedPermissionMode(settings, activeProvider.meta.id);

  const attachments = useComposerAttachments({
    scopeKey: HOME_ATTACHMENT_SCOPE,
    providerId: activeProvider.meta.id,
    disabled: isSubmitting || quotaReadOnly,
  });

  const hasDraft = draft.trim().length > 0 || attachments.readyMetas.length > 0;
  const busy = isBusy || isSubmitting;
  const greetingKey = greetingKeyForHour(new Date().getHours());
  const activeBadge = readinessBadgeSpec(activeProvider.readiness.kind);
  const activeShortName = t(activeProvider.meta.shortNameKey);
  const workspaceMissing =
    activeWorkspace !== null && !activeWorkspace.available;
  const needsSetup =
    activeProvider.readiness.kind === "cli-missing" ||
    activeProvider.readiness.kind === "path-invalid" ||
    activeProvider.readiness.kind === "cli-unavailable" ||
    activeProvider.readiness.kind === "unauthenticated";

  const noticeText = workspaceMissing
    ? t("home.workspaceMissingNotice")
    : needsSetup
      ? t("home.providerSetupRequiredNotice", { name: activeShortName })
      : activeProvider.readiness.kind === "checking"
        ? t("home.providerCheckingNotice", { name: activeShortName })
        : activeProvider.readiness.kind === "auth-unknown"
          ? t("home.providerAuthUnknownNotice", { name: activeShortName })
          : t("home.workspaceNotSelectedNotice", { name: activeShortName });

  // Creates a bound thread and immediately dispatches the first turn when a prompt or ready attachment was entered.
  const handleCreateOrPrompt = async () => {
    if (busy || quotaReadOnly || !attachments.guard.canSubmit) return;
    if (!activeWorkspace) {
      setNoticeVisible(true);
      if (hostActionsAvailable) {
        await openWorkspaceWithPicker();
      }
      return;
    }
    if (!activeWorkspace.available) {
      setNoticeVisible(true);
      return;
    }
    if (needsSetup && hasDraft) {
      setNoticeVisible(true);
      return;
    }

    if (!hasDraft) {
      const created = await createWorkspaceThread({
        workspace: activeWorkspace,
        providerId: activeProvider.meta.id,
        permissionMode: selectedPermissionMode,
      });
      if (created) {
        setNoticeVisible(false);
      }
      return;
    }

    const promptToSend = draft;
    const attachmentsToSend = toTurnAttachmentMetas(
      useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE] ?? [],
    );
    const providerId = activeProvider.meta.id;
    const permissionModeToSubmit = selectedPermissionMode;
    const guard = submitGuardRef.current;

    setIsSubmitting(true);
    try {
      const created = await createWorkspaceThread({
        workspace: activeWorkspace,
        providerId,
        permissionMode: permissionModeToSubmit,
      });
      if (!created) return;

      const sent = await dispatchIdempotentTurn({
        guard,
        threadId: created.id,
        readDraft: () => promptToSend,
        allowEmptyPrompt: attachmentsToSend.length > 0,
        send: (params) =>
          sendTurn({
            ...params,
            input:
              attachmentsToSend.length > 0
                ? {
                    prompt: params.prompt,
                    attachments: attachmentsToSend,
                    references: [],
                    permissionMode: permissionModeToSubmit,
                    modelId: null,
                    reasoningEffort: null,
                  }
                : undefined,
          }),
        onSubmittingChange: () => {},
        onBeforeSend: () => {
          setDraft("");
          setNoticeVisible(false);
          setThreadSendError(created.id, null);
        },
        onSuccess: () => {
          if (attachmentsToSend.length > 0) {
            attachments.clearSubmittedAttachments();
          }
          // Persist the provider's default permission seed only after a turn submits successfully.
          void setProviderDefaultPermissionMode(
            providerId,
            permissionModeToSubmit,
          );
        },
        onFailure: (message, submission) => {
          // Hand off the failed prompt, staged attachments, and original turnId to ThreadView so retry stays idempotent.
          if (attachmentsToSend.length > 0) {
            useComposerAttachmentStore
              .getState()
              .handoffScope(HOME_ATTACHMENT_SCOPE, created.id);
          }
          threadSubmitRegistry.seedPending(
            created.id,
            submission.prompt,
            submission.turnId,
          );
          setThreadDraft(created.id, submission.prompt);
          setThreadSendError(created.id, message);
        },
        fallbackError: t("errors.sendTurnFailed"),
      });
      if (sent) {
        await refreshWorkspaces();
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  // Handles Enter to create a thread and send the first turn while yielding cleanly to CJK IME composition.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (hasDraft) {
        void handleCreateOrPrompt();
      }
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 pb-14">
      <BrandWatermark className="pointer-events-none absolute top-12 size-64" />

      <div className="relative z-10 flex w-full max-w-2xl flex-col items-center gap-7">
        <h1 className="text-center text-ui-xl font-semibold tracking-tight text-foreground">
          {t(greetingKey)}
        </h1>

        <div className="flex w-full flex-col rounded-2xl border border-border bg-composer-tray p-1.5 shadow-composer-soft transition-colors focus-within:border-border-hover">
          <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pt-1 pb-2">
            <div className="flex min-w-0 items-center gap-1">
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      className="inline-flex h-7 max-w-52 items-center gap-1.5 rounded-md px-2 text-ui-control text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  }
                >
                  {workspaceMissing ? (
                    <AlertTriangle className="size-3.5 shrink-0 text-warning" />
                  ) : (
                    <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate">
                    {activeWorkspace
                      ? activeWorkspace.name
                      : t("home.workspacePlaceholder")}
                  </span>
                  <ChevronDown className="size-3 shrink-0 text-subtle-foreground" />
                </DropdownMenuTrigger>

                <DropdownMenuContent
                  align="start"
                  side="bottom"
                  sideOffset={6}
                  className="w-72 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground"
                >
                  {workspaces.length > 0 && (
                    <div className="px-2.5 py-1 text-ui-xs font-medium text-subtle-foreground">
                      {t("home.recentWorkspacesLabel")}
                    </div>
                  )}

                  {workspaces.map((ws) => {
                    const isSelected = activeWorkspace?.id === ws.id;
                    return (
                      <DropdownMenuItem
                        key={ws.id}
                        onClick={() => {
                          selectWorkspace(ws.id);
                          setNoticeVisible(false);
                        }}
                        className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-ui-control"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          {ws.available ? (
                            <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <AlertTriangle className="size-3.5 shrink-0 text-warning" />
                          )}
                          <div className="flex min-w-0 flex-col">
                            <span className="truncate font-medium text-foreground">
                              {ws.name}
                            </span>
                            <span className="truncate font-mono text-ui-xs text-muted-foreground">
                              {ws.available
                                ? truncatePathMiddle(ws.path, 34)
                                : t("sidebar.workspaceMissing")}
                            </span>
                          </div>
                        </div>
                        {isSelected && (
                          <Check className="size-3.5 shrink-0 text-foreground" />
                        )}
                      </DropdownMenuItem>
                    );
                  })}

                  {workspaces.length > 0 && (
                    <DropdownMenuSeparator className="my-1 bg-border-subtle" />
                  )}

                  <DropdownMenuItem
                    disabled={!hostActionsAvailable}
                    onClick={() => void openWorkspaceWithPicker()}
                    className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-ui-control text-foreground"
                  >
                    <FolderPlus className="size-3.5 text-muted-foreground" />
                    <span>{t("home.openWorkspaceMenuAction")}</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              {workspaceMissing && activeWorkspace ? (
                <button
                  type="button"
                  disabled={!hostActionsAvailable}
                  onClick={() =>
                    void relocateWorkspaceWithPicker(activeWorkspace.id)
                  }
                  className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-xs font-medium text-warning transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <RefreshCw className="size-3" />
                  <span>{t("home.workspaceMissingChip")}</span>
                </button>
              ) : activeWorkspace ? (
                activeWorkspace.isGitRepo && activeWorkspace.gitBranch ? (
                  <span
                    title={activeWorkspace.path}
                    className="inline-flex h-7 max-w-44 items-center gap-1.5 rounded-md px-2 font-mono text-ui-control text-muted-foreground"
                  >
                    <GitBranch className="size-3.5 shrink-0 text-subtle-foreground" />
                    <span className="truncate">
                      {activeWorkspace.gitBranch}
                    </span>
                  </span>
                ) : (
                  <span
                    title={activeWorkspace.path}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-control text-muted-foreground"
                  >
                    <Folder className="size-3.5 shrink-0 text-subtle-foreground" />
                    <span>{t("home.plainFolderLabel")}</span>
                  </span>
                )
              ) : (
                <button
                  type="button"
                  disabled={!hostActionsAvailable}
                  onClick={() => void openWorkspaceWithPicker()}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-control text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <FolderPlus className="size-3.5 text-subtle-foreground" />
                  <span>{t("sidebar.openWorkspace")}</span>
                </button>
              )}
            </div>

            {needsSetup ? (
              <button
                type="button"
                onClick={() => openProviderSettings(activeProvider.meta.id)}
                className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-ui-xs font-medium text-warning transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>
                  {activeProvider.readiness.kind === "unauthenticated"
                    ? t("home.configureLoginCta", { name: activeShortName })
                    : t("home.configureProviderCta", { name: activeShortName })}
                </span>
                <ArrowRight className="size-3" />
              </button>
            ) : (
              noticeVisible && (
                <span className="truncate text-ui-xs text-warning">
                  {noticeText}
                </span>
              )
            )}
          </div>

          <div
            ref={attachments.dropZoneRef}
            className="relative flex flex-col rounded-xl border border-border-subtle bg-card"
          >
            <ComposerDropOverlay visible={attachments.isDragOver} />

            <AttachmentStrip
              items={attachments.items}
              scopeError={attachments.scopeError}
              providerWarnings={attachments.providerWarnings}
              providerLabel={activeShortName}
              onRemove={attachments.removeAttachment}
              onRetry={attachments.retryAttachment}
              onDismissError={attachments.dismissError}
            />

            {quotaReadOnly ? (
              <div
                data-testid="home-quota-readonly"
                className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-destructive-surface px-3.5 py-2 text-ui-xs text-destructive-surface-foreground"
              >
                <span>{t("storage.homeReadOnlyNotice")}</span>
                <button
                  type="button"
                  onClick={openArchiveSettings}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span>{t("storage.goToCleanupAction")}</span>
                  <ArrowRight className="size-3" />
                </button>
              </div>
            ) : (
              noticeVisible &&
              needsSetup && (
                <div className="border-b border-border-subtle px-3.5 py-1.5 text-ui-xs text-warning">
                  {noticeText}
                </div>
              )
            )}
            <textarea
              rows={3}
              value={draft}
              disabled={quotaReadOnly}
              onChange={(event) => {
                const next = event.target.value;
                setDraft(next);
                submitGuardRef.current.onDraftChanged(next);
                if (noticeVisible) setNoticeVisible(false);
              }}
              onKeyDown={handleKeyDown}
              onPaste={attachments.handlePaste}
              placeholder={t("home.composerPlaceholder")}
              aria-label={t("home.composerLabel")}
              className="w-full resize-none bg-transparent px-3.5 pt-3 pb-2 text-ui-reading text-card-foreground placeholder:text-subtle-foreground focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
            />

            <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5">
              <div className="flex items-center gap-1">
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        data-testid="home-plus-menu-trigger"
                        disabled={busy || quotaReadOnly}
                        aria-label={t("attachments.addAction")}
                        className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                      />
                    }
                  >
                    <Plus className="size-4" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    side="top"
                    sideOffset={6}
                    className="w-48 rounded-lg border border-border bg-popover p-1 text-popover-foreground"
                  >
                    <DropdownMenuItem
                      data-testid="home-add-attachments-item"
                      onClick={() => void attachments.handlePickAttachments()}
                      className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-ui-control"
                    >
                      <Paperclip className="size-3.5 text-muted-foreground" />
                      <span>{t("attachments.addAction")}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={!hostActionsAvailable}
                      onClick={() => void openWorkspaceWithPicker()}
                      className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-ui-control"
                    >
                      <FolderPlus className="size-3.5 text-muted-foreground" />
                      <span>{t("sidebar.openWorkspace")}</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <PermissionModeSelector
                  value={selectedPermissionMode}
                  disabled={busy || quotaReadOnly}
                  onChange={(nextMode) => {
                    setPermissionOverrides((prev) => ({
                      ...prev,
                      [activeProvider.meta.id]: nextMode,
                    }));
                  }}
                />
              </div>

              <div className="flex items-center gap-1.5">
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label={t("home.switchProviderLabel")}
                        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      />
                    }
                  >
                    {activeProvider.isProbing ? (
                      <Spinner className="size-3" />
                    ) : (
                      <span
                        className={cn(
                          "size-1.5 rounded-full",
                          activeBadge.dotClass,
                        )}
                      />
                    )}
                    <span className="text-foreground">{activeShortName}</span>
                    {activeProvider.readiness.kind !== "ready" && (
                      <span className="text-ui-xs text-muted-foreground">
                        · {t(activeBadge.labelKey)}
                      </span>
                    )}
                    <ChevronDown className="size-3 text-subtle-foreground" />
                  </DropdownMenuTrigger>

                  <DropdownMenuContent
                    align="end"
                    side="top"
                    sideOffset={6}
                    className="w-60 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground"
                  >
                    {providers.map((entry) => {
                      const entryBadge = readinessBadgeSpec(
                        entry.readiness.kind,
                      );
                      const isSelected =
                        entry.meta.id === activeProvider.meta.id;
                      return (
                        <DropdownMenuItem
                          key={entry.meta.id}
                          onClick={() => void selectProvider(entry.meta.id)}
                          className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-ui-control"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            {entry.isProbing ? (
                              <Spinner className="size-3 shrink-0" />
                            ) : (
                              <span
                                className={cn(
                                  "size-1.5 shrink-0 rounded-full",
                                  entryBadge.dotClass,
                                )}
                              />
                            )}
                            <div className="flex min-w-0 flex-col">
                              <span className="truncate font-medium text-foreground">
                                {t(entry.meta.shortNameKey)}
                              </span>
                              <span className="truncate text-ui-xs text-muted-foreground">
                                {t(entryBadge.labelKey)}
                              </span>
                            </div>
                          </div>
                          {isSelected && (
                            <Check className="size-3.5 shrink-0 text-foreground" />
                          )}
                        </DropdownMenuItem>
                      );
                    })}

                    <DropdownMenuSeparator className="my-1 bg-border-subtle" />

                    <DropdownMenuItem
                      onClick={() =>
                        openProviderSettings(activeProvider.meta.id)
                      }
                      className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-ui-sm text-muted-foreground"
                    >
                      <Settings className="size-3.5" />
                      <span>{t("home.manageProviders")}</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>

                <Button
                  type="button"
                  size="icon-sm"
                  aria-label={
                    hasDraft ? t("home.send") : t("home.createEmptyThread")
                  }
                  disabled={
                    busy ||
                    quotaReadOnly ||
                    workspaceMissing ||
                    !attachments.guard.canSubmit ||
                    (!activeWorkspace && !hasDraft)
                  }
                  onClick={() => void handleCreateOrPrompt()}
                  className="size-7 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                >
                  {busy ? <Spinner className="size-3.5" /> : <ArrowUp />}
                </Button>
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => {
              setDraft(t("home.pillFixBugPrompt"));
              setNoticeVisible(false);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Bug className="size-3.5" />
            <span>{t("home.pillFixBug")}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setDraft(t("home.pillReviewPrompt"));
              setNoticeVisible(false);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Sparkles className="size-3.5" />
            <span>{t("home.pillReview")}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setDraft(t("home.pillArchPrompt"));
              setNoticeVisible(false);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Layers className="size-3.5" />
            <span>{t("home.pillArch")}</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveView("settings")}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <SlidersHorizontal className="size-3.5" />
            <span>{t("home.pillSettings")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
