/**
 * Section 1 of the Provider Instance detail panel: live status, resolved path,
 * structured diagnostics (Claude Node/Bridge/CLI, OpenCode 1.x upgrade alert, Pi launchArgs),
 * one-click Install / In-Place Upgrade controls, throttled live log viewer with Cancel,
 * and read-only external package manager manual update guidance.
 */

import type { InstallPlan, InstallTaskSummary } from "@doot/contracts";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Info,
  RefreshCw,
  Square,
  Terminal,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { BROWSER_PREVIEW_UNAVAILABLE_REASON } from "@/agent/client";
import { isTerminalInstallStage } from "@/agent/installer";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { cn } from "@/lib/utils";
import { readinessBadgeSpec } from "./providerReadiness";
import type { ProviderInstanceState } from "./useProviderInstances";

export interface ProviderStatusInstallSectionProps {
  active: ProviderInstanceState;
  hostActionsAvailable: boolean;
  supportsInstaller: boolean;
  plan: InstallPlan | null;
  isInspectingPlan: boolean;
  currentTask: InstallTaskSummary | null;
  logLines: readonly string[];
  logTruncated: boolean;
  installerError: string | null;
  installerSubmitting: boolean;
  onRecheck: () => void;
  onStartInstall: () => void;
  onStartUpgrade: () => void;
  onCancelInstall: (taskId: string) => void;
  onOpenDocs: () => void;
}

// Resolves localized stage pill text and semantic colors for an installer task.
function installStageSpec(stage: InstallTaskSummary["stage"]): {
  labelKey: string;
  pillClass: string;
} {
  switch (stage) {
    case "queued":
      return {
        labelKey: "provider.installStageQueued",
        pillClass: "bg-surface text-muted-foreground",
      };
    case "running":
    case "output":
      return {
        labelKey: "provider.installStageRunning",
        pillClass: "bg-info-surface text-info-surface-foreground",
      };
    case "succeeded":
      return {
        labelKey: "provider.installStageSucceeded",
        pillClass: "bg-success-surface text-success-surface-foreground",
      };
    case "cancelled":
      return {
        labelKey: "provider.installStageCancelled",
        pillClass: "bg-warning-surface text-warning-surface-foreground",
      };
    case "failed":
      return {
        labelKey: "provider.installStageFailed",
        pillClass: "bg-destructive-surface text-destructive-surface-foreground",
      };
  }
}

// Renders status diagnostics, one-click install/upgrade actions, live logs, and manual update guidance.
export function ProviderStatusInstallSection({
  active,
  hostActionsAvailable,
  supportsInstaller,
  plan,
  isInspectingPlan,
  currentTask,
  logLines,
  logTruncated,
  installerError,
  installerSubmitting,
  onRecheck,
  onStartInstall,
  onStartUpgrade,
  onCancelInstall,
  onOpenDocs,
}: ProviderStatusInstallSectionProps) {
  const { t } = useTranslation();
  const [copiedPath, copyPath] = useCopyFeedback();
  const [copiedManual, copyManual] = useCopyFeedback();
  const badge = readinessBadgeSpec(active.readiness.kind);

  const errorText =
    active.readiness.errorReason === BROWSER_PREVIEW_UNAVAILABLE_REASON
      ? t("provider.previewUnavailable")
      : active.readiness.errorReason;

  const taskInFlight =
    currentTask !== null && !isTerminalInstallStage(currentTask.stage);
  const manualGuidance =
    currentTask?.manualFallback ?? plan?.manualGuidance ?? null;
  const stageBadge = currentTask ? installStageSpec(currentTask.stage) : null;

  return (
    <div
      data-testid="provider-status-install-section"
      className="flex flex-col gap-3.5 rounded-xl border border-border-subtle bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Terminal className="size-4 text-muted-foreground" />
          <h3 className="text-ui-base font-medium text-foreground">
            {t("provider.statusSectionTitle")}
          </h3>
          <span
            data-testid="provider-status-badge"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-ui-xs font-medium",
              badge.pillClass,
            )}
          >
            {active.isProbing ? (
              <Spinner className="size-3" />
            ) : (
              <span className={cn("size-1.5 rounded-full", badge.dotClass)} />
            )}
            <span>
              {active.instance.enabled
                ? t(badge.labelKey)
                : t("provider.statusDisabled")}
            </span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {hostActionsAvailable && active.meta.supportsDocs && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onOpenDocs}
              className="text-ui-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <span>{t("provider.openDocs")}</span>
              <ExternalLink data-icon="inline-end" />
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={active.isProbing || !active.instance.enabled}
            onClick={onRecheck}
            className="text-ui-xs"
          >
            {active.isProbing ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <RefreshCw data-icon="inline-start" />
            )}
            {active.isProbing ? t("provider.probing") : t("provider.recheck")}
          </Button>
        </div>
      </div>

      {/* Version & resolved binary path */}
      {active.readiness.cliAvailable && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-panel px-3 py-2">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-mono text-ui-sm tabular-nums text-foreground">
              {active.readiness.version}
            </span>
            {active.readiness.executablePath && (
              <span
                title={active.readiness.executablePath}
                className="truncate font-mono text-ui-xs text-muted-foreground"
              >
                {active.readiness.executablePath}
              </span>
            )}
          </div>
          {active.readiness.executablePath && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("provider.copyPath")}
              onClick={() => {
                if (active.readiness.executablePath) {
                  void copyPath(active.readiness.executablePath);
                }
              }}
              className="shrink-0 text-subtle-foreground hover:bg-surface-hover hover:text-foreground"
            >
              {copiedPath ? <Check className="text-success" /> : <Copy />}
            </Button>
          )}
        </div>
      )}

      {/* Structured diagnostics (Claude Node/Bridge/CLI breakdown, OpenCode 1.x upgrade alert, Pi launchArgs) */}
      {active.readiness.diagnostics.length > 0 && (
        <div
          data-testid="provider-diagnostics-list"
          className="flex flex-col gap-1.5"
        >
          {active.readiness.diagnostics.map((diag) => (
            <div
              key={`${diag.code}-${diag.summary}`}
              data-diagnostic-code={diag.code}
              className={cn(
                "flex items-start gap-2 rounded-lg border px-3 py-2 text-ui-xs",
                diag.severity === "error"
                  ? "border-destructive bg-destructive-surface text-destructive-surface-foreground"
                  : diag.severity === "warning"
                    ? "border-warning bg-warning-surface text-warning-surface-foreground"
                    : "border-border-subtle bg-panel text-muted-foreground",
              )}
            >
              {diag.severity === "error" ? (
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              ) : diag.severity === "warning" ? (
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              ) : (
                <Info className="mt-0.5 size-3.5 shrink-0 text-info" />
              )}
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-medium">{diag.summary}</span>
                {diag.detail && (
                  <span className="font-mono text-ui-xs">{diag.detail}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Fallback raw probe error when no structured diagnostic already explains it */}
      {errorText && active.readiness.diagnostics.length === 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-destructive bg-destructive-surface px-3 py-2 text-ui-xs text-destructive-surface-foreground">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          <p className="min-w-0 flex-1 whitespace-pre-line break-words font-mono">
            {errorText}
          </p>
        </div>
      )}

      {/* One-click Install / In-Place Upgrade controls for the 5 built-in drivers */}
      {supportsInstaller && (
        <div className="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-panel p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-ui-control font-medium text-foreground">
                {t("provider.installerTitle")}
              </span>
              <span className="text-ui-xs text-muted-foreground">
                {isInspectingPlan
                  ? t("provider.installerInspecting")
                  : plan
                    ? plan.recommendedAction === "install"
                      ? t("provider.installerChannelInstall", {
                          channel: plan.installChannelLabel,
                        })
                      : plan.recommendedAction === "upgrade"
                        ? t("provider.installerChannelUpgrade", {
                            channel: plan.installChannelLabel,
                          })
                        : t("provider.installerChannelManual", {
                            manager:
                              plan.manualGuidance?.manager ??
                              plan.installChannelLabel,
                          })
                    : t("provider.installerUnavailableHint")}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {taskInFlight && currentTask && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="installer-cancel-button"
                  onClick={() => onCancelInstall(currentTask.taskId)}
                  className="text-ui-xs"
                >
                  <Square data-icon="inline-start" className="fill-current" />
                  {t("provider.installCancel")}
                </Button>
              )}

              {plan?.recommendedAction === "install" && (
                <Button
                  type="button"
                  size="sm"
                  data-testid="installer-install-button"
                  disabled={taskInFlight || installerSubmitting}
                  onClick={onStartInstall}
                  className="bg-primary text-ui-xs text-primary-foreground hover:bg-primary-hover"
                >
                  {installerSubmitting ? (
                    <Spinner data-icon="inline-start" />
                  ) : (
                    <Download data-icon="inline-start" />
                  )}
                  {t("provider.installOneClick")}
                </Button>
              )}

              {plan?.recommendedAction === "upgrade" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="installer-upgrade-button"
                  disabled={taskInFlight || installerSubmitting}
                  onClick={onStartUpgrade}
                  className="text-ui-xs"
                >
                  {installerSubmitting ? (
                    <Spinner data-icon="inline-start" />
                  ) : (
                    <ArrowUpCircle data-icon="inline-start" />
                  )}
                  {t("provider.upgradeInPlace")}
                </Button>
              )}
            </div>
          </div>

          {/* Read-only manual update card for Nix / winget / choco / MacPorts / unmanaged installs */}
          {manualGuidance && (
            <div
              data-testid="installer-manual-guidance"
              className="flex flex-col gap-2 rounded-lg border border-warning bg-warning-surface p-3 text-warning-surface-foreground"
            >
              <div className="flex flex-col gap-0.5">
                <span className="text-ui-xs font-medium">
                  {t("provider.manualUpdateTitle", {
                    manager: manualGuidance.manager,
                  })}
                </span>
                <span className="text-ui-xs">{manualGuidance.reason}</span>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-card px-2.5 py-1.5 text-foreground">
                <code className="min-w-0 flex-1 truncate font-mono text-ui-xs">
                  {manualGuidance.command}
                </code>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="installer-copy-manual-button"
                  aria-label={
                    copiedManual
                      ? t("provider.copied")
                      : t("provider.copyManualCommand")
                  }
                  onClick={() => void copyManual(manualGuidance.command)}
                  className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                >
                  {copiedManual ? <Check className="text-success" /> : <Copy />}
                </Button>
              </div>
            </div>
          )}

          {installerError && (
            <div className="rounded-md border border-destructive bg-destructive-surface px-2.5 py-1.5 text-ui-xs text-destructive-surface-foreground">
              {installerError}
            </div>
          )}

          {/* Live serial progress drawer + bounded monospace output tail */}
          {currentTask && stageBadge && (
            <div
              data-testid="installer-progress-panel"
              data-install-stage={currentTask.stage}
              className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-card p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-ui-xs font-medium",
                    stageBadge.pillClass,
                  )}
                >
                  {taskInFlight ? (
                    <Spinner className="size-3" />
                  ) : currentTask.stage === "succeeded" ? (
                    <CheckCircle2 className="size-3" />
                  ) : null}
                  <span>{t(stageBadge.labelKey)}</span>
                </span>
                {currentTask.error && (
                  <span className="truncate text-ui-xs text-destructive">
                    {currentTask.error}
                  </span>
                )}
              </div>

              {logLines.length > 0 && (
                <div
                  data-testid="installer-log-output"
                  className="max-h-36 overflow-y-auto rounded-md border border-border-subtle bg-terminal-background px-2.5 py-2 font-mono text-ui-xs text-terminal-foreground"
                >
                  {logTruncated && (
                    <div className="pb-1 text-subtle-foreground">
                      {t("provider.installerLogTruncated")}
                    </div>
                  )}
                  <pre className="m-0 whitespace-pre-wrap break-words font-mono">
                    {logLines.join("\n")}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
