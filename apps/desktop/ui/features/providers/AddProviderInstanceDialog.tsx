/**
 * Modal dialog for adding a new Provider Instance (multi-account built-in, remote OpenCode,
 * or Generic ACP local command) while enforcing the 64-instance ceiling with explicit guidance.
 */

import type {
  CreateProviderInstanceInput,
  ProviderAccentColor,
  ProviderDriverKind,
} from "@pamu/contracts";
import { AlertCircle, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import type { TranslationKey } from "@/lib/i18n";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { useModalScope } from "@/state";
import {
  ALL_DRIVER_IDS,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
  PROVIDER_DRIVER_CATALOG,
} from "./providerCatalog";
import {
  type AddInstanceDraft,
  compileCreateInstanceInput,
  validateAddInstanceDraft,
} from "./providerFormModel";

export interface AddProviderInstanceDialogProps {
  open: boolean;
  existingInstanceCount: number;
  onClose: () => void;
  onCreate: (input: CreateProviderInstanceInput) => Promise<boolean>;
}

// Creates a clean default draft when switching driver selection inside the dialog.
function createInitialDraft(driver: ProviderDriverKind): AddInstanceDraft {
  return {
    driver,
    displayName: "",
    accentColor: PROVIDER_DRIVER_CATALOG[driver].defaultAccentColor,
    commandPath: "",
    commandArgs: [],
    serverUrl: "",
    homePath: "",
  };
}

export interface AddProviderInstanceDialogBodyProps {
  existingInstanceCount: number;
  draft: AddInstanceDraft;
  argRowIds: readonly string[];
  submitting: boolean;
  visibleError: TranslationKey | null;
  onSelectDriver: (driver: ProviderDriverKind) => void;
  onDraftChange: (
    updater: (prev: AddInstanceDraft) => AddInstanceDraft,
  ) => void;
  onAddArg: () => void;
  onRemoveArg: (index: number) => void;
  onClose: () => void;
  onSubmit: () => void;
}

// Pure dialog body for adding a Provider Instance (exported separately for deterministic SSR tests).
export function AddProviderInstanceDialogBody({
  existingInstanceCount,
  draft,
  argRowIds,
  submitting,
  visibleError,
  onSelectDriver,
  onDraftChange,
  onAddArg,
  onRemoveArg,
  onClose,
  onSubmit,
}: AddProviderInstanceDialogBodyProps) {
  const { t } = useTranslation();
  const atLimit = existingInstanceCount >= MAX_PROVIDER_INSTANCES;

  return (
    <div
      data-testid="add-provider-instance-body"
      className="flex flex-col gap-4"
    >
      {atLimit && (
        <div
          data-testid="add-instance-limit-warning"
          className="flex items-start gap-2 rounded-lg border border-destructive bg-destructive-surface px-3 py-2 text-ui-xs text-destructive-surface-foreground"
        >
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>
            {t("provider.limitReachedError", { max: MAX_PROVIDER_INSTANCES })}
          </span>
        </div>
      )}

      {/* Driver selection grid: 5 built-ins + Generic ACP (Local Command) */}
      <div className="flex flex-col gap-1.5">
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("provider.addSelectDriver")}
        </span>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {ALL_DRIVER_IDS.map((driverId) => {
            const meta = PROVIDER_DRIVER_CATALOG[driverId];
            const selected = draft.driver === driverId;
            return (
              <button
                key={driverId}
                type="button"
                data-testid={`add-driver-option-${driverId}`}
                aria-pressed={selected}
                disabled={atLimit || submitting}
                onClick={() => onSelectDriver(driverId)}
                className={cn(
                  "flex flex-col gap-1 rounded-lg border p-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                  selected
                    ? "border-border-hover bg-selected text-foreground"
                    : "border-border-subtle bg-panel text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate text-ui-control font-medium text-foreground">
                    {t(meta.shortNameKey)}
                  </span>
                  <span className="shrink-0 rounded-sm bg-surface px-1 py-0.5 text-ui-xs text-muted-foreground">
                    {t(meta.protocolTagKey)}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Display name & semantic accent color swatch picker */}
      <div className="flex flex-col gap-1.5">
        <label
          htmlFor="add-instance-display-name"
          className="text-ui-xs font-medium text-muted-foreground"
        >
          {t("provider.displayNameLabel")}
        </label>
        <Input
          id="add-instance-display-name"
          data-testid="add-instance-name-input"
          type="text"
          disabled={atLimit || submitting}
          value={draft.displayName}
          onChange={(event) =>
            onDraftChange((prev) => ({
              ...prev,
              displayName: event.target.value,
            }))
          }
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              onSubmit();
            }
          }}
          placeholder={t("provider.displayNamePlaceholder")}
          className="h-8 border-input-border bg-input text-ui-control text-foreground placeholder:text-subtle-foreground"
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("provider.accentColorLabel")}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {PROVIDER_ACCENT_COLORS.map((color: ProviderAccentColor) => {
            const selected = draft.accentColor === color;
            return (
              <button
                key={color}
                type="button"
                data-testid={`add-accent-${color}`}
                aria-label={color}
                aria-pressed={selected}
                disabled={atLimit || submitting}
                onClick={() =>
                  onDraftChange((prev) => ({ ...prev, accentColor: color }))
                }
                className={cn(
                  "inline-flex size-6 items-center justify-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "border-foreground bg-selected"
                    : "border-border-subtle bg-panel hover:border-border-hover",
                )}
              >
                <span
                  className={cn(
                    "size-3.5 rounded-full",
                    PROVIDER_ACCENT_DOT_CLASS[color],
                  )}
                />
              </button>
            );
          })}
        </div>
      </div>

      {/* Driver-specific initial shortcut fields */}
      {(draft.driver === "claude" || draft.driver === "codex") && (
        <div className="flex flex-col gap-1">
          <label
            htmlFor="add-instance-home-path"
            className="text-ui-xs font-medium text-muted-foreground"
          >
            {draft.driver === "claude"
              ? t("provider.claudeHomePathLabel")
              : t("provider.codexHomePathLabel")}
          </label>
          <Input
            id="add-instance-home-path"
            data-testid="add-instance-home-input"
            type="text"
            disabled={atLimit || submitting}
            value={draft.homePath}
            onChange={(event) =>
              onDraftChange((prev) => ({
                ...prev,
                homePath: event.target.value,
              }))
            }
            placeholder={t("provider.homePathPlaceholder")}
            className="h-8 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
          />
        </div>
      )}

      {draft.driver === "opencode" && (
        <div className="flex flex-col gap-1">
          <label
            htmlFor="add-instance-server-url"
            className="text-ui-xs font-medium text-muted-foreground"
          >
            {t("provider.opencodeServerUrlLabel")}
          </label>
          <Input
            id="add-instance-server-url"
            data-testid="add-instance-server-url-input"
            type="text"
            disabled={atLimit || submitting}
            value={draft.serverUrl}
            onChange={(event) =>
              onDraftChange((prev) => ({
                ...prev,
                serverUrl: event.target.value,
              }))
            }
            placeholder={t("provider.opencodeServerUrlPlaceholder")}
            className="h-8 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
          />
        </div>
      )}

      {draft.driver === "acp" && (
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-1">
            <label
              htmlFor="add-acp-command-path"
              className="text-ui-xs font-medium text-muted-foreground"
            >
              {t("provider.acpCommandPathLabel")}
            </label>
            <Input
              id="add-acp-command-path"
              data-testid="add-acp-command-input"
              type="text"
              disabled={atLimit || submitting}
              value={draft.commandPath}
              onChange={(event) =>
                onDraftChange((prev) => ({
                  ...prev,
                  commandPath: event.target.value,
                }))
              }
              placeholder={t("provider.acpPathUnix")}
              className="h-8 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-ui-xs font-medium text-muted-foreground">
                {t("provider.acpArgsLabel")}
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="add-acp-arg-button"
                disabled={atLimit || submitting}
                onClick={onAddArg}
                className="text-ui-xs"
              >
                <Plus data-icon="inline-start" />
                {t("provider.acpAddArg")}
              </Button>
            </div>
            {draft.commandArgs.map((arg, index) => {
              const rowKey = argRowIds[index] ?? `new-arg-val-${arg}`;
              return (
                <div key={rowKey} className="flex items-center gap-1.5">
                  <Input
                    type="text"
                    data-testid={`add-acp-arg-input-${index}`}
                    disabled={atLimit || submitting}
                    value={arg}
                    onChange={(event) => {
                      const val = event.target.value;
                      onDraftChange((prev) => {
                        const next = [...prev.commandArgs];
                        next[index] = val;
                        return { ...prev, commandArgs: next };
                      });
                    }}
                    placeholder={t("provider.acpArgPlaceholder")}
                    className="h-8 flex-1 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={atLimit || submitting}
                    aria-label={t("provider.removeArg")}
                    onClick={() => onRemoveArg(index)}
                    className="text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 />
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {visibleError && !atLimit && (
        <p
          data-testid="add-instance-validation-error"
          className="text-ui-xs text-destructive"
        >
          {t(visibleError, { max: MAX_PROVIDER_INSTANCES })}
        </p>
      )}

      <DialogFooter className="mt-2 bg-surface">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={submitting}
          onClick={onClose}
          className="text-ui-control"
        >
          {t("deleteThreadDialog.cancel")}
        </Button>
        <Button
          type="button"
          size="sm"
          data-testid="add-instance-submit-button"
          disabled={atLimit || submitting}
          onClick={onSubmit}
          className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
        >
          {submitting && <Spinner data-icon="inline-start" />}
          {t("provider.addInstanceSubmit")}
        </Button>
      </DialogFooter>
    </div>
  );
}

// Renders the Add Provider Instance dialog covering 5 built-ins + Generic ACP (local command).
export function AddProviderInstanceDialog({
  open,
  existingInstanceCount,
  onClose,
  onCreate,
}: AddProviderInstanceDialogProps) {
  const { t } = useTranslation();
  useModalScope("add-provider-instance", open);
  const [draft, setDraft] = useState<AddInstanceDraft>(() =>
    createInitialDraft("claude"),
  );
  const [argRowIds, setArgRowIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submittedOnce, setSubmittedOnce] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft(createInitialDraft("claude"));
      setArgRowIds([]);
      setSubmittedOnce(false);
      setSubmitting(false);
    }
  }, [open]);

  const atLimit = existingInstanceCount >= MAX_PROVIDER_INSTANCES;
  const validationError = validateAddInstanceDraft(
    draft,
    existingInstanceCount,
  );
  const visibleError = atLimit
    ? "provider.limitReachedError"
    : submittedOnce
      ? validationError
      : null;

  const handleSelectDriver = (driver: ProviderDriverKind) => {
    setArgRowIds([]);
    setDraft((prev) => ({
      ...createInitialDraft(driver),
      displayName: prev.displayName,
    }));
  };

  const handleSubmit = async () => {
    setSubmittedOnce(true);
    if (validationError || submitting) return;
    setSubmitting(true);
    try {
      const ok = await onCreate(compileCreateInstanceInput(draft));
      if (ok) onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        data-testid="add-provider-instance-dialog"
        className="max-h-[85vh] overflow-y-auto rounded-2xl border border-border bg-popover p-5 text-popover-foreground sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle className="text-ui-lg font-semibold text-foreground">
            {t("provider.addInstanceTitle")}
          </DialogTitle>
          <DialogDescription className="text-ui-sm text-muted-foreground">
            {t("provider.addInstanceDescription", {
              count: existingInstanceCount,
              max: MAX_PROVIDER_INSTANCES,
            })}
          </DialogDescription>
        </DialogHeader>

        <AddProviderInstanceDialogBody
          existingInstanceCount={existingInstanceCount}
          draft={draft}
          argRowIds={argRowIds}
          submitting={submitting}
          visibleError={visibleError}
          onSelectDriver={handleSelectDriver}
          onDraftChange={setDraft}
          onAddArg={() => {
            setArgRowIds((prev) => [
              ...prev,
              `new-arg-${Date.now()}-${prev.length}`,
            ]);
            setDraft((prev) => ({
              ...prev,
              commandArgs: [...prev.commandArgs, ""],
            }));
          }}
          onRemoveArg={(index) => {
            setArgRowIds((prev) => prev.filter((_, idx) => idx !== index));
            setDraft((prev) => ({
              ...prev,
              commandArgs: prev.commandArgs.filter((_, idx) => idx !== index),
            }));
          }}
          onClose={onClose}
          onSubmit={() => void handleSubmit()}
        />
      </DialogContent>
    </Dialog>
  );
}
