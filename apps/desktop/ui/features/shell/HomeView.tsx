/**
 * Renders the centered ZCode-inspired home workbench canvas (modeled on zcode-home-dark.png).
 * Features a subtle brand watermark, time-of-day greeting, double-layered composer with workspace/branch
 * and multi-provider controls powered by the shared `ComposerTray`, and starter prompt chips.
 */

import type { PermissionMode, ProviderSettings } from "@pamu/contracts";
import { ArrowRight, ArrowUp } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost } from "@/agent/shell";
import { BrandWatermark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
  ComposerTray,
  HOME_ATTACHMENT_SCOPE,
  resolveProviderSeedExecutionSettings,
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
import {
  useActiveWorkspace,
  useWorkspaceCommandBusy,
  useWorkspacesQuery,
} from "@/features/workspaces/useWorkspaces";
import {
  openWorkspaceWithPicker,
  relocateWorkspaceWithPicker,
} from "@/features/workspaces/workspaceCommands";
import type { TranslationKey } from "@/lib/i18n";
import { useNavigationStore, useSettingsStore } from "@/state";
import { HomeHeaderControls } from "./HomeHeaderControls";
import { HomeProviderSwitcher } from "./HomeProviderSwitcher";
import { HomeStarterChips } from "./HomeStarterChips";
import { useHomeSubmission } from "./useHomeSubmission";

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
  const { workspaces } = useWorkspacesQuery();
  const activeWorkspace = useActiveWorkspace(workspaces);
  const isBusy = useWorkspaceCommandBusy();
  const hostActionsAvailable = isDesktopHost();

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
  const submitGuardRef = useRef<TurnSubmitGuard>(new TurnSubmitGuard());
  const composerEditorRef = useRef<ComposerEditorHandle | null>(null);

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

  const attachments = useComposerAttachments({
    scopeKey: HOME_ATTACHMENT_SCOPE,
    providerId: activeInstance.instance.driver,
    capabilities: activeInstance.capabilities,
    workspacePath: activeWorkspace?.path ?? null,
    editorRef: composerEditorRef,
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

          <ComposerTray
            editorKey="home-composer"
            editorRef={composerEditorRef}
            workspacePath={activeWorkspace?.path ?? null}
            workspaceAvailable={Boolean(activeWorkspace?.available)}
            providerSettings={activeProviderSettings}
            providerCapabilities={activeInstance.capabilities}
            providerLabel={activeShortName}
            providerDotClass={activeBadge.dotClass}
            permissionMode={selectedPermissionMode}
            modelId={selectedModelId}
            reasoningEffort={selectedReasoningEffort}
            draft={draft}
            richDraft={richDraft}
            placeholder={t("home.composerPlaceholder")}
            ariaLabel={t("home.composerLabel")}
            minRows={3}
            editorDisabled={quotaReadOnly}
            referenceInserterEnabled={!quotaReadOnly}
            plusDisabled={busy || quotaReadOnly}
            permissionDisabled={busy || quotaReadOnly}
            modelDisabled={busy || quotaReadOnly}
            attachments={attachments}
            className="relative flex flex-col rounded-xl border border-border-subtle bg-card"
            toolbarClassName="px-2.5 pb-2.5"
            topNotices={
              quotaReadOnly ? (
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
              ) : noticeVisible && needsSetup ? (
                <div className="border-b border-border-subtle px-3.5 py-1.5 text-ui-xs text-warning">
                  {noticeText}
                </div>
              ) : null
            }
            errorMessage={composerError}
            errorTestId="home-composer-error"
            errorPaddingClassName="px-3.5 py-2"
            onDismissError={() => setComposerError(null)}
            onDraftChange={(change) => {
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
