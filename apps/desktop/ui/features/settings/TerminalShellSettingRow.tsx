/**
 * Renders the "Default terminal shell" setting row inside Settings -> General.
 * Supports manual path/name input, native file picking, reset-to-auto-detect,
 * client-side boundary validation, and an honest DOOT_TERMINAL_SHELL env override notice.
 */
import {
  AlertTriangle,
  Check,
  FolderSearch,
  RotateCcw,
  Save,
} from "lucide-react";
import { useEffect, useId, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { MAX_TERMINAL_SHELL_CHARS } from "@/agent/runtimeConstants";
import { getTerminalShellInfo, pickTerminalShell } from "@/agent/shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useShellStore } from "@/features/shell/shellStore";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import {
  createTerminalShellSettingController,
  type TerminalShellSettingState,
} from "./terminalShellSetting";

export interface TerminalShellSettingRowViewProps {
  state: TerminalShellSettingState;
  onDraftChange: (value: string) => void;
  onSave: () => Promise<boolean>;
  onBrowse: () => Promise<boolean>;
  onResetToAuto: () => Promise<boolean>;
}

// Renders env-override warning, resolved shell status, inline validation error, and saved confirmation.
function TerminalShellStatusFeedback({
  state,
  errorId,
  errorMessage,
}: {
  state: TerminalShellSettingState;
  errorId: string;
  errorMessage: string | null;
}) {
  const { t } = useTranslation();

  return (
    <>
      {state.shellInfo && state.shellInfo.source === "envOverride" && (
        <div
          data-testid="terminal-shell-env-override-notice"
          role="status"
          className="flex items-start gap-2 rounded-lg border border-warning bg-warning-surface px-3 py-2 text-ui-sm text-warning-surface-foreground"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-medium">
              {t("settings.general.terminalShell.envOverrideTitle")}
            </span>
            <span className="break-all font-mono text-ui-xs">
              {t("settings.general.terminalShell.envOverrideDescription", {
                shell:
                  state.shellInfo.envOverride ?? state.shellInfo.effectiveShell,
              })}
            </span>
          </div>
        </div>
      )}

      {state.shellInfo && state.shellInfo.source !== "envOverride" && (
        <p
          data-testid="terminal-shell-effective-status"
          className="break-all font-mono text-ui-xs text-muted-foreground"
        >
          {state.shellInfo.source === "settings"
            ? t("settings.general.terminalShell.configuredStatus", {
                shell: state.shellInfo.effectiveShell,
                autoShell: state.shellInfo.autoDetectedShell,
              })
            : t("settings.general.terminalShell.autoDetectedStatus", {
                shell: state.shellInfo.autoDetectedShell,
              })}
        </p>
      )}

      {errorMessage && (
        <div
          id={errorId}
          data-testid="terminal-shell-error"
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {state.savedNotice && !errorMessage && (
        <p
          data-testid="terminal-shell-saved-notice"
          role="status"
          className="inline-flex items-center gap-1.5 text-ui-xs text-success"
        >
          <Check className="size-3.5 shrink-0" />
          <span>{t("settings.general.terminalShell.savedNotice")}</span>
        </p>
      )}
    </>
  );
}

// Pure presentational row for Default Terminal Shell inside Settings -> General (exported for SSR tests).
export function TerminalShellSettingRowView({
  state,
  onDraftChange,
  onSave,
  onBrowse,
  onResetToAuto,
}: TerminalShellSettingRowViewProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const helperId = useId();
  const errorId = useId();

  const busy = state.saving || state.picking;
  const canReset =
    !busy && (state.savedShell !== null || state.draft.trim().length > 0);
  const autoDetectedShell = state.shellInfo?.autoDetectedShell ?? null;
  const placeholder = autoDetectedShell
    ? t("settings.general.terminalShell.placeholder", {
        shell: autoDetectedShell,
      })
    : t("settings.general.terminalShell.placeholderFallback");
  const errorMessage = state.errorKey
    ? t(state.errorKey, { max: MAX_TERMINAL_SHELL_CHARS })
    : null;
  const describedBy = [helperId, errorMessage ? errorId : null]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      data-testid="settings-terminal-shell-row"
      className="flex flex-col gap-3 px-5 py-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <label
            htmlFor={inputId}
            className="text-ui-base font-medium text-foreground"
          >
            {t("settings.general.terminalShell.label")}
          </label>
          <p id={helperId} className="text-ui-sm text-muted-foreground">
            {t("settings.general.terminalShell.description")}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {canReset && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="terminal-shell-reset"
              disabled={busy}
              onClick={() => void onResetToAuto()}
              className="text-ui-control text-muted-foreground hover:text-foreground"
            >
              <RotateCcw data-icon="inline-start" />
              {t("settings.general.terminalShell.resetAction")}
            </Button>
          )}
          <Button
            type="button"
            variant={state.isDirty ? "default" : "secondary"}
            size="sm"
            data-testid="terminal-shell-save"
            disabled={busy || !state.isDirty}
            onClick={() => void onSave()}
            className={cn(
              "text-ui-control",
              state.isDirty &&
                "bg-primary text-primary-foreground hover:bg-primary-hover",
            )}
          >
            {state.saving ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <Save data-icon="inline-start" />
            )}
            {t("settings.general.terminalShell.saveAction")}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={inputId}
          data-testid="terminal-shell-input"
          type="text"
          disabled={busy}
          value={state.draft}
          aria-invalid={errorMessage !== null}
          aria-describedby={describedBy}
          placeholder={placeholder}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Enter" && state.isDirty && !busy) {
              event.preventDefault();
              void onSave();
            }
          }}
          className={cn(
            "h-9 min-w-0 flex-1 rounded-lg border-input-border bg-input font-mono text-ui-control text-foreground placeholder:text-subtle-foreground",
            errorMessage && "border-destructive",
          )}
        />
        <Button
          type="button"
          variant="outline"
          size="default"
          data-testid="terminal-shell-browse"
          disabled={busy}
          onClick={() => void onBrowse()}
          className="h-9 shrink-0 rounded-lg text-ui-control"
        >
          <FolderSearch data-icon="inline-start" />
          {t("settings.general.terminalShell.browseAction")}
        </Button>
      </div>

      <TerminalShellStatusFeedback
        state={state}
        errorId={errorId}
        errorMessage={errorMessage}
      />
    </div>
  );
}

// Stateful Settings -> General row bound to useShellStore and the desktop ShellTransport facade.
export function TerminalShellSettingRow() {
  const savedShell = useShellStore((state) => state.settings.terminalShell);

  const controller = useMemo(
    () =>
      createTerminalShellSettingController({
        getSavedShell: () => useShellStore.getState().settings.terminalShell,
        saveShell: (shell) => useShellStore.getState().setTerminalShell(shell),
        getTerminalShellInfo,
        pickTerminalShell,
      }),
    [],
  );

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );

  useEffect(() => {
    controller.syncSavedShell(savedShell);
  }, [controller, savedShell]);

  useEffect(() => {
    void controller.refreshShellInfo();
  }, [controller]);

  return (
    <TerminalShellSettingRowView
      state={state}
      onDraftChange={controller.setDraft}
      onSave={controller.save}
      onBrowse={controller.browse}
      onResetToAuto={controller.resetToAuto}
    />
  );
}
