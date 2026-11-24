/**
 * Renders the full diagnostics, custom executable path form, and install/login guide for one provider.
 * Keyed by provider ID at its call site so switching providers resets transient draft state cleanly.
 */
import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  FolderSearch,
  KeyRound,
  RefreshCw,
  RotateCcw,
  Terminal,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BROWSER_PREVIEW_UNAVAILABLE_REASON } from "@/agent/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { useShellStore } from "@/features/shell/shellStore";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import type { CoreProviderId } from "./providerCatalog";
import {
  normalizePathInput,
  type ProviderReadiness,
  readinessBadgeSpec,
} from "./providerReadiness";
import type { CoreProviderState } from "./useCoreProviders";

interface ProviderDetailSectionProps {
  active: CoreProviderState;
  compact: boolean;
  hostActionsAvailable: boolean;
  onRecheck: (id: CoreProviderId) => Promise<void>;
  onSavePath: (id: CoreProviderId, rawPath: string) => Promise<boolean>;
  onResetPath: (id: CoreProviderId) => Promise<boolean>;
  onBrowse: () => Promise<string | null>;
  onOpenDocs: (id: CoreProviderId) => Promise<void>;
}

// Copies text to the clipboard with a short-lived copied confirmation and unmount timer cleanup.
function useCopyFeedback(): [boolean, (text: string) => Promise<void>] {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const copy = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }, []);

  return [copied, copy];
}

// Formats the secondary account-status card title and localized explanation from live probe results.
function describeAuthStatus(
  active: CoreProviderState,
  t: (key: string) => string,
): { dotClass: string; title: string; detail: string } {
  const { readiness, meta } = active;
  if (!readiness.cliAvailable) {
    return {
      dotClass: "bg-subtle-foreground",
      title: t("provider.authWaitingCli"),
      detail: t("provider.authWaitingCliHint"),
    };
  }
  if (readiness.auth?.status === "authenticated") {
    const parts = [readiness.auth.label, readiness.auth.account].filter(
      Boolean,
    );
    return {
      dotClass: "bg-success",
      title: t("provider.authAuthenticated"),
      detail:
        parts.length > 0
          ? parts.join(" · ")
          : t("provider.authAuthenticatedFallback"),
    };
  }
  if (readiness.auth?.status === "unauthenticated") {
    return {
      dotClass: "bg-warning",
      title: t("provider.authUnauthenticated"),
      detail: readiness.auth.detail ?? t("provider.authUnauthenticatedHint"),
    };
  }
  return {
    dotClass: "bg-warning",
    title: t("provider.authUnknown"),
    detail: readiness.auth?.detail ?? t(meta.authUnknownHintKey),
  };
}

// Picks the localized unavailable hint matching why the CLI could not launch.
function cliUnavailableHintKey(kind: ProviderReadiness["kind"]): string {
  if (kind === "path-invalid") return "provider.cliPathInvalidHint";
  if (kind === "cli-unavailable") return "provider.cliUnavailableHint";
  return "provider.cliMissingHint";
}

// Renders a copyable monospace shell command row with immediate copied confirmation.
function CommandCopyRow({
  command,
  label,
}: {
  command: string;
  label: string;
}) {
  const { t } = useTranslation();
  const [copied, copy] = useCopyFeedback();

  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-card px-3 py-2">
      <code className="min-w-0 flex-1 truncate font-mono text-ui-sm text-foreground">
        {command}
      </code>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={copied ? t("provider.copied") : label}
        onClick={() => void copy(command)}
        className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
      >
        {copied ? <Check className="text-success" /> : <Copy />}
      </Button>
    </div>
  );
}

// Card 1: Dual-axis diagnostics separating CLI launchability from account login status.
function DiagnosticsCard({
  active,
  busy,
  onRecheck,
}: {
  active: CoreProviderState;
  busy: boolean;
  onRecheck: () => void;
}) {
  const { t } = useTranslation();
  const [copiedPath, copyPath] = useCopyFeedback();
  const badge = readinessBadgeSpec(active.readiness.kind);
  const authSummary = describeAuthStatus(active, t);
  const errorText =
    active.readiness.errorReason === BROWSER_PREVIEW_UNAVAILABLE_REASON
      ? t("provider.previewUnavailable")
      : active.readiness.errorReason;

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-border bg-panel p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui-lg font-semibold text-foreground">
              {t(active.meta.nameKey)}
            </span>
            <span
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
              <span>{t(badge.labelKey)}</span>
            </span>
          </div>
          <p className="text-ui-sm text-muted-foreground">
            {t(active.meta.subtitleKey)}
          </p>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={active.isProbing || busy}
          onClick={onRecheck}
          className="text-ui-control"
        >
          {active.isProbing ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <RefreshCw data-icon="inline-start" />
          )}
          {active.isProbing ? t("provider.probing") : t("provider.recheck")}
        </Button>
      </div>

      <Separator />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-card p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-ui-sm font-medium text-muted-foreground">
              <Terminal className="size-3.5" />
              <span>{t("provider.cliCardTitle")}</span>
            </span>
            <span className="inline-flex items-center gap-1.5 text-ui-xs font-medium text-foreground">
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  active.readiness.cliAvailable
                    ? "bg-success"
                    : active.readiness.kind === "checking"
                      ? "bg-subtle-foreground"
                      : "bg-destructive",
                )}
              />
              <span>
                {active.readiness.cliAvailable
                  ? t("provider.cliLaunchable")
                  : active.readiness.kind === "checking"
                    ? t("provider.statusChecking")
                    : t("provider.cliUnavailable")}
              </span>
            </span>
          </div>

          {active.readiness.cliAvailable ? (
            <div className="flex flex-col gap-1">
              <span className="font-mono text-ui-sm tabular-nums text-foreground">
                {active.readiness.version}
              </span>
              {active.readiness.executablePath && (
                <div className="flex items-center gap-1">
                  <span
                    title={active.readiness.executablePath}
                    className="min-w-0 flex-1 truncate font-mono text-ui-xs text-muted-foreground"
                  >
                    {active.readiness.executablePath}
                  </span>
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
                </div>
              )}
            </div>
          ) : (
            <p className="text-ui-xs text-muted-foreground">
              {t(cliUnavailableHintKey(active.readiness.kind))}
            </p>
          )}
        </div>

        <div className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-card p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-ui-sm font-medium text-muted-foreground">
              <KeyRound className="size-3.5" />
              <span>{t("provider.authCardTitle")}</span>
            </span>
            <span className="inline-flex items-center gap-1.5 text-ui-xs font-medium text-foreground">
              <span
                className={cn("size-1.5 rounded-full", authSummary.dotClass)}
              />
              <span>{authSummary.title}</span>
            </span>
          </div>
          <p className="text-ui-xs text-muted-foreground">
            {authSummary.detail}
          </p>
        </div>
      </div>

      {errorText && (
        <div className="flex items-start gap-2.5 rounded-lg border border-destructive bg-destructive-surface px-3.5 py-2.5 text-destructive-surface-foreground">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <p className="min-w-0 flex-1 whitespace-pre-line break-words font-mono text-ui-xs">
            {errorText}
          </p>
        </div>
      )}
    </div>
  );
}

// Card 3: Provider-specific install and login commands with optional official docs link.
function SetupGuideCard({
  active,
  hostActionsAvailable,
  onOpenDocs,
}: {
  active: CoreProviderState;
  hostActionsAvailable: boolean;
  onOpenDocs: () => void;
}) {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const installCommands = active.meta.installCommands[platform];

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-border bg-panel p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <span className="text-ui-base font-medium text-foreground">
            {t("provider.guideTitle")}
          </span>
          <p className="text-ui-sm text-muted-foreground">
            {t("provider.guideSubtitle")}
          </p>
        </div>
        {hostActionsAvailable && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onOpenDocs}
            className="text-ui-sm text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          >
            <span>{t("provider.openDocs")}</span>
            <ExternalLink data-icon="inline-end" />
          </Button>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-surface font-mono text-ui-xs font-medium text-foreground">
              1
            </span>
            <span className="text-ui-control font-medium text-foreground">
              {t("provider.stepInstallTitle")}
            </span>
          </div>
          {installCommands.map((item) => (
            <CommandCopyRow
              key={item.command}
              command={item.command}
              label={t(item.labelKey)}
            />
          ))}
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-surface font-mono text-ui-xs font-medium text-foreground">
              2
            </span>
            <span className="text-ui-control font-medium text-foreground">
              {t("provider.stepLoginTitle")}
            </span>
          </div>
          <CommandCopyRow
            command={active.meta.loginCommand.command}
            label={t(active.meta.loginCommand.labelKey)}
          />
          <p className="text-ui-xs text-muted-foreground">
            {t(active.meta.loginHintKey)}
          </p>
        </div>
      </div>
    </div>
  );
}

// Displays diagnostics, custom path input, and install/login instructions for the selected provider.
export function ProviderDetailSection({
  active,
  compact,
  hostActionsAvailable,
  onRecheck,
  onSavePath,
  onResetPath,
  onBrowse,
  onOpenDocs,
}: ProviderDetailSectionProps) {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const [pathDraft, setPathDraft] = useState(active.configuredPath ?? "");
  const [savingPath, setSavingPath] = useState(false);

  useEffect(() => {
    setPathDraft(active.configuredPath ?? "");
  }, [active.configuredPath]);

  const draftChanged = normalizePathInput(pathDraft) !== active.configuredPath;

  // Persists the typed custom executable path and immediately triggers a fresh probe.
  const handleSavePath = async () => {
    if (savingPath) return;
    setSavingPath(true);
    try {
      await onSavePath(active.meta.id, pathDraft);
    } finally {
      setSavingPath(false);
    }
  };

  // Opens the native OS file picker and persists the selected CLI executable immediately.
  const handleBrowse = async () => {
    if (savingPath) return;
    const selected = await onBrowse();
    if (!selected) return;
    setPathDraft(selected);
    setSavingPath(true);
    try {
      await onSavePath(active.meta.id, selected);
    } finally {
      setSavingPath(false);
    }
  };

  // Clears the custom path override and falls back to host PATH / vendor discovery.
  const handleResetPath = async () => {
    if (savingPath) return;
    setSavingPath(true);
    try {
      setPathDraft("");
      await onResetPath(active.meta.id);
    } finally {
      setSavingPath(false);
    }
  };

  // Submits the path input on Enter while yielding cleanly to active CJK IME composition.
  const handlePathKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void handleSavePath();
    }
  };

  return (
    <div className={cn("flex w-full flex-col", compact ? "gap-4" : "gap-5")}>
      <DiagnosticsCard
        active={active}
        busy={savingPath}
        onRecheck={() => void onRecheck(active.meta.id)}
      />

      <div className="flex flex-col gap-3 rounded-xl border border-border bg-panel p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <label
              htmlFor="provider-executable-path"
              className="text-ui-base font-medium text-foreground"
            >
              {t("provider.pathLabel")}
            </label>
            <p className="text-ui-sm text-muted-foreground">
              {t("provider.pathHint")}
            </p>
          </div>
          {active.configuredPath && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={savingPath || active.isProbing}
              onClick={() => void handleResetPath()}
              className="text-ui-sm text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <RotateCcw data-icon="inline-start" />
              {t("provider.resetAutoDetect")}
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="provider-executable-path"
            type="text"
            value={pathDraft}
            onChange={(event) => setPathDraft(event.target.value)}
            onKeyDown={handlePathKeyDown}
            placeholder={
              platform === "windows"
                ? t(active.meta.pathPlaceholderWindowsKey)
                : t(active.meta.pathPlaceholderUnixKey)
            }
            className="min-w-0 flex-1 border-input-border bg-input font-mono text-ui-control text-foreground placeholder:text-subtle-foreground"
          />
          {hostActionsAvailable && (
            <Button
              type="button"
              variant="outline"
              disabled={savingPath || active.isProbing}
              onClick={() => void handleBrowse()}
              className="shrink-0 text-ui-control"
            >
              <FolderSearch data-icon="inline-start" />
              {t("provider.browse")}
            </Button>
          )}
          <Button
            type="button"
            disabled={savingPath || active.isProbing || !draftChanged}
            onClick={() => void handleSavePath()}
            className="shrink-0 bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
          >
            {savingPath && <Spinner data-icon="inline-start" />}
            {t("provider.saveAndProbe")}
          </Button>
        </div>
      </div>

      <SetupGuideCard
        active={active}
        hostActionsAvailable={hostActionsAvailable}
        onOpenDocs={() => void onOpenDocs(active.meta.id)}
      />
    </div>
  );
}
