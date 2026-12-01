/**
 * Renders the centered ZCode-inspired home workbench canvas (modeled on zcode-home-dark.png).
 * Features a subtle brand watermark, time-of-day greeting, double-layered composer with workspace/branch
 * and multi-provider controls, and starter prompt chips.
 */

import type { PermissionMode, ProviderSettings } from "@pamu/contracts";
import { ArrowRight, ArrowUp, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BrandWatermark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  AttachmentStrip,
  ComposerDropOverlay,
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
  ComposerToolbar,
  HOME_ATTACHMENT_SCOPE,
  type LocalSlashCommandAction,
  registerActiveComposerReferenceInserter,
  resolveProviderSeedExecutionSettings,
  SlashCommandNode,
  SlashCommandPlugin,
  useComposerAttachments,
} from "@/features/composer";
import {
  buildInstanceProviderSettings,
  resolveInstanceSwitcherLabel,
} from "@/features/providers/providerCatalog";
import { readinessBadgeSpec } from "@/features/providers/providerReadiness";
import { useProviderInstances } from "@/features/providers/useProviderInstances";
import { useStorageQuota } from "@/features/storage/useStorageQuota";
import { TurnSubmitGuard } from "@/features/threads";
import { useUnsavedGuardStore } from "@/features/workspace-pane/files/unsavedGuardStore";
import { useWorkspaces } from "@/features/workspaces/useWorkspaces";
import type { TranslationKey } from "@/lib/i18n";
import { useDraftStore, useNavigationStore, useSettingsStore } from "@/state";
import { HomeHeaderControls } from "./HomeHeaderControls";
import { HomeProviderSwitcher } from "./HomeProviderSwitcher";
import { HomeStarterChips } from "./HomeStarterChips";
import { useHomeSubmission } from "./useHomeSubmission";

const HOME_COMPOSER_EXTRA_NODES = [SlashCommandNode] as const;

interface HomeExecutionOverride {
  modelId: string | null;
  reasoningEffort: string | null;
}

// Picks a natural time-of-day greeting translation key based on local wall-clock hour.
function greetingKeyForHour(hour: number): TranslationKey {
  if (hour < 12) return "home.greetingMorning";
  if (hour < 18) return "home.greetingAfternoon";
  return "home.greetingEvening";
}

// Primary workspace home stage hosting the greeting, layered composer, and quick starter pills.
export function HomeView() {
  const { t } = useTranslation();
  const setActiveView = useNavigationStore((state) => state.setActiveView);
  const selectWorkspace = useNavigationStore((state) => state.selectWorkspace);
  const settings = useSettingsStore((state) => state.settings);
  const setProviderExecutionDefaults = useSettingsStore(
    (state) => state.setProviderExecutionDefaults,
  );
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);
  const openProviderSettings = useSettingsStore(
    (state) => state.openProviderSettings,
  );
  const openArchiveSettings = useNavigationStore(
    (state) => state.openArchiveSettings,
  );
  const requestWorkspaceSwitch = useUnsavedGuardStore(
    (state) => state.requestWorkspaceSwitch,
  );
  const { isReadOnly: quotaReadOnly } = useStorageQuota();
  const { enabledInstances, activeInstance, selectDefaultInstance } =
    useProviderInstances();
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
  const [richDraft, setRichDraft] = useState<ComposerRichDraftPayload | null>(
    null,
  );
  const [composerError, setComposerError] = useState<string | null>(null);
  const [noticeVisible, setNoticeVisible] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [permissionOverrides, setPermissionOverrides] = useState<
    Record<string, PermissionMode>
  >({});
  const [executionOverrides, setExecutionOverrides] = useState<
    Record<string, HomeExecutionOverride>
  >({});
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);
  const [slashPopoverOpen, setSlashPopoverOpen] = useState(false);
  const submitGuardRef = useRef<TurnSubmitGuard>(new TurnSubmitGuard());
  const composerEditorRef = useRef<ComposerEditorHandle | null>(null);

  // Registers the Home composer while mounted and writable so the File Explorer can insert `@` references.
  useEffect(() => {
    if (quotaReadOnly) return;
    return registerActiveComposerReferenceInserter((reference) => {
      composerEditorRef.current?.insertWorkspaceReference(reference);
    });
  }, [quotaReadOnly]);

  const activeInstanceId = activeInstance.instance.id;
  const seedDefaults = resolveProviderSeedExecutionSettings(
    settings,
    activeInstanceId,
  );
  const selectedPermissionMode =
    permissionOverrides[activeInstanceId] ?? seedDefaults.permissionMode;
  const executionOverride = executionOverrides[activeInstanceId];
  const selectedModelId =
    executionOverride !== undefined
      ? executionOverride.modelId
      : seedDefaults.modelId;
  const selectedReasoningEffort =
    executionOverride !== undefined
      ? executionOverride.reasoningEffort
      : seedDefaults.reasoningEffort;

  const activeProviderSettings = useMemo<ProviderSettings>(
    () => buildInstanceProviderSettings(activeInstance.instance),
    [activeInstance.instance],
  );

  // Routes zero-side-effect local `/` commands to their corresponding HomeView composer popovers.
  const handleExecuteLocalSlashCommand = useCallback(
    (action: LocalSlashCommandAction) => {
      if (action === "model") setModelPickerOpen(true);
      else if (action === "mode") setPermissionMenuOpen(true);
    },
    [],
  );

  const attachments = useComposerAttachments({
    scopeKey: HOME_ATTACHMENT_SCOPE,
    providerId: activeInstance.instance.driver,
    capabilities: activeInstance.capabilities,
    workspacePath: activeWorkspace?.path ?? null,
    onDropWorkspaceReferences: (refs) => {
      for (const ref of refs) {
        composerEditorRef.current?.insertWorkspaceReference(ref);
      }
    },
    disabled: isSubmitting || quotaReadOnly,
  });

  const hasDraft =
    draft.trim().length > 0 ||
    (richDraft?.references.length ?? 0) > 0 ||
    attachments.readyMetas.length > 0;
  const busy = isBusy || isSubmitting;
  const greetingKey = greetingKeyForHour(new Date().getHours());
  const activeBadge = readinessBadgeSpec(activeInstance.readiness.kind);
  const switcherDisplay = resolveInstanceSwitcherLabel(
    activeInstance.instance,
    enabledInstances.map((entry) => entry.instance),
    t(activeInstance.meta.shortNameKey),
  );
  const activeShortName = switcherDisplay.label;
  const workspaceMissing =
    activeWorkspace !== null && !activeWorkspace.available;
  const needsSetup =
    !activeInstance.instance.enabled ||
    activeInstance.readiness.kind === "cli-missing" ||
    activeInstance.readiness.kind === "path-invalid" ||
    activeInstance.readiness.kind === "cli-unavailable" ||
    activeInstance.readiness.kind === "unauthenticated";

  const noticeText = workspaceMissing
    ? t("home.workspaceMissingNotice")
    : needsSetup
      ? t("home.providerSetupRequiredNotice", { name: activeShortName })
      : activeInstance.readiness.kind === "checking"
        ? t("home.providerCheckingNotice", { name: activeShortName })
        : activeInstance.readiness.kind === "auth-unknown"
          ? t("home.providerAuthUnknownNotice", { name: activeShortName })
          : t("home.workspaceNotSelectedNotice", { name: activeShortName });

  const handleCreateOrPrompt = useHomeSubmission({
    busy,
    quotaReadOnly,
    canSubmitAttachments: attachments.guard.canSubmit,
    activeWorkspace,
    hostActionsAvailable,
    needsSetup,
    hasDraft,
    draft,
    richDraft,
    instanceId: activeInstanceId,
    permissionMode: selectedPermissionMode,
    modelId: selectedModelId,
    reasoningEffort: selectedReasoningEffort,
    submitGuardRef,
    composerEditorRef,
    openWorkspaceWithPicker,
    createWorkspaceThread,
    refreshWorkspaces,
    setProviderExecutionDefaults,
    setThreadSendError,
    clearSubmittedAttachments: attachments.clearSubmittedAttachments,
    setDraft,
    setRichDraft,
    setComposerError,
    setNoticeVisible,
    setIsSubmitting,
  });

  return (
    <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 pb-14">
      <BrandWatermark className="pointer-events-none absolute top-12 size-64" />

      <div className="relative z-10 flex w-full max-w-2xl flex-col items-center gap-7">
        <h1 className="text-center text-ui-xl font-semibold tracking-tight text-foreground">
          {t(greetingKey)}
        </h1>

        <div className="flex w-full flex-col rounded-2xl border border-border bg-composer-tray p-1.5 shadow-composer-soft transition-colors focus-within:border-border-hover">
          <HomeHeaderControls
            workspaces={workspaces}
            activeWorkspace={activeWorkspace}
            workspaceMissing={workspaceMissing}
            hostActionsAvailable={hostActionsAvailable}
            activeInstance={activeInstance}
            activeShortName={activeShortName}
            needsSetup={needsSetup}
            noticeVisible={noticeVisible}
            noticeText={noticeText}
            onSelectWorkspace={(id) => {
              requestWorkspaceSwitch({
                fromWorkspaceId: activeWorkspace?.id ?? null,
                toWorkspaceId: id,
                onProceed: () => {
                  selectWorkspace(id);
                  setNoticeVisible(false);
                },
              });
            }}
            onOpenWorkspacePicker={() => void openWorkspaceWithPicker()}
            onRelocateWorkspace={(id) => void relocateWorkspaceWithPicker(id)}
            onOpenProviderSettings={openProviderSettings}
          />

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
            {composerError && (
              <div
                data-testid="home-composer-error"
                className="flex items-start justify-between gap-2 border-b border-border-subtle px-3.5 py-2 text-ui-xs text-destructive"
              >
                <span className="min-w-0 whitespace-pre-wrap break-words">
                  {composerError}
                </span>
                <button
                  type="button"
                  aria-label={t("errors.dismiss")}
                  onClick={() => setComposerError(null)}
                  className="shrink-0 rounded-sm p-0.5 text-destructive hover:bg-surface-hover"
                >
                  <X className="size-3" />
                </button>
              </div>
            )}
            <ComposerEditor
              ref={composerEditorRef}
              editorKey="home-composer"
              workspacePath={activeWorkspace?.path ?? null}
              value={draft}
              richDraft={richDraft}
              disabled={quotaReadOnly}
              allowEmptySubmit={attachments.readyMetas.length > 0}
              minRows={3}
              placeholder={t("home.composerPlaceholder")}
              ariaLabel={t("home.composerLabel")}
              extraNodes={HOME_COMPOSER_EXTRA_NODES}
              extraPopoverOpen={slashPopoverOpen}
              extraPlugins={
                <SlashCommandPlugin
                  providerSettings={activeProviderSettings}
                  workspacePath={activeWorkspace?.path ?? null}
                  disabled={quotaReadOnly}
                  onOpenChange={setSlashPopoverOpen}
                  onExecuteLocalCommand={handleExecuteLocalSlashCommand}
                />
              }
              onPasteFiles={attachments.handleNativePaste}
              onDropNonWorkspaceFiles={(files) =>
                attachments.stageFileList(files, "drop")
              }
              onChange={(change) => {
                setDraft(change.text);
                setRichDraft({
                  editorStateJson: change.editorStateJson,
                  references: change.references,
                });
                submitGuardRef.current.onDraftChanged(change.text);
                if (noticeVisible) setNoticeVisible(false);
                if (composerError && !change.hasInvalidReferences) {
                  setComposerError(null);
                }
              }}
              onSubmit={() => {
                if (hasDraft) void handleCreateOrPrompt();
              }}
            />

            <ComposerToolbar
              className="px-2.5 pb-2.5"
              providerSettings={activeProviderSettings}
              providerCapabilities={activeInstance.capabilities}
              providerLabel={activeShortName}
              providerDotClass={activeBadge.dotClass}
              workspacePath={activeWorkspace?.path ?? null}
              workspaceAvailable={Boolean(activeWorkspace?.available)}
              permissionMode={selectedPermissionMode}
              modelId={selectedModelId}
              reasoningEffort={selectedReasoningEffort}
              plusDisabled={busy || quotaReadOnly}
              permissionDisabled={busy || quotaReadOnly}
              modelDisabled={busy || quotaReadOnly}
              permissionMenuOpen={permissionMenuOpen}
              onPermissionMenuOpenChange={setPermissionMenuOpen}
              modelPickerOpen={modelPickerOpen}
              onModelPickerOpenChange={setModelPickerOpen}
              onPickAttachments={() => void attachments.handlePickAttachments()}
              onInsertMention={() =>
                composerEditorRef.current?.insertMentionTrigger()
              }
              onInsertSlash={() =>
                composerEditorRef.current?.insertSlashTrigger()
              }
              onPermissionModeChange={(nextMode) => {
                setPermissionOverrides((prev) => ({
                  ...prev,
                  [activeInstanceId]: nextMode,
                }));
              }}
              onExecutionSettingsChange={(next) => {
                setExecutionOverrides((prev) => ({
                  ...prev,
                  [activeInstanceId]: next,
                }));
              }}
              onOpenProviderSettings={() =>
                openProviderSettings(activeInstanceId)
              }
              trailingExtra={
                <HomeProviderSwitcher
                  instances={enabledInstances}
                  activeInstance={activeInstance}
                  activeLabel={activeShortName}
                  showActiveAccentDot={switcherDisplay.showAccentDot}
                  onSelectInstance={(id) => void selectDefaultInstance(id)}
                  onManageProviders={openProviderSettings}
                />
              }
              submitControl={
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
                  className="size-7 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                >
                  {busy ? <Spinner className="size-3.5" /> : <ArrowUp />}
                </Button>
              }
            />
          </div>
        </div>

        <HomeStarterChips
          onSelectPrompt={(prompt) => {
            setDraft(prompt);
            composerEditorRef.current?.setText(prompt);
            setNoticeVisible(false);
          }}
          onOpenSettings={() => setActiveView("settings")}
        />
      </div>
    </div>
  );
}
