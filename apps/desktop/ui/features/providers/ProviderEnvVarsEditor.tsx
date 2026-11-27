/**
 * Environment variable editor for Provider Instances supporting normal and `sensitive` secret bindings.
 * Stored sensitive values are never echoed; users explicitly Keep, Replace (`set`), or Clear them.
 */
import { Lock, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { EnvVarDraftRow } from "./providerFormModel";

export interface ProviderEnvVarsEditorProps {
  rows: readonly EnvVarDraftRow[];
  disabled?: boolean;
  onChange: (next: EnvVarDraftRow[]) => void;
}

// Renders an editable table of instance environment variables with strict sensitive-value masking.
export function ProviderEnvVarsEditor({
  rows,
  disabled = false,
  onChange,
}: ProviderEnvVarsEditorProps) {
  const { t } = useTranslation();

  const updateRow = (
    rowId: string,
    updater: (row: EnvVarDraftRow) => EnvVarDraftRow,
  ) => {
    onChange(rows.map((row) => (row.rowId === rowId ? updater(row) : row)));
  };

  const addRow = () => {
    const nextRow: EnvVarDraftRow = {
      rowId: `env-new-${Date.now()}-${rows.length}`,
      name: "",
      sensitive: false,
      value: "",
      hasStoredSecret: false,
      secretMode: "set",
    };
    onChange([...rows, nextRow]);
  };

  const removeRow = (rowId: string) => {
    onChange(rows.filter((row) => row.rowId !== rowId));
  };

  return (
    <div
      data-testid="provider-env-editor"
      className="flex flex-col gap-2.5 rounded-xl border border-border-subtle bg-card p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <span className="text-ui-control font-medium text-foreground">
            {t("provider.envVarsLabel")}
          </span>
          <span className="text-ui-xs text-muted-foreground">
            {t("provider.envVarsHint")}
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="env-add-row-button"
          disabled={disabled}
          onClick={addRow}
          className="text-ui-xs"
        >
          <Plus data-icon="inline-start" />
          {t("provider.envAddRow")}
        </Button>
      </div>

      {rows.length === 0 ? (
        <p className="text-ui-xs text-subtle-foreground">
          {t("provider.envEmpty")}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {rows.map((row, index) => {
            const isMaskedStored =
              row.sensitive && row.hasStoredSecret && row.secretMode === "keep";
            const isMarkedClear =
              row.sensitive &&
              row.hasStoredSecret &&
              row.secretMode === "clear";
            return (
              <div
                key={row.rowId}
                data-testid={`env-row-${index}`}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-panel p-2"
              >
                <Input
                  type="text"
                  aria-label={t("provider.envNamePlaceholder")}
                  placeholder={t("provider.envNamePlaceholder")}
                  disabled={disabled}
                  value={row.name}
                  onChange={(event) =>
                    updateRow(row.rowId, (prev) => ({
                      ...prev,
                      name: event.target.value,
                    }))
                  }
                  className="h-8 w-40 shrink-0 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
                />

                {isMaskedStored ? (
                  <div className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface px-2.5 py-1.5">
                    <span
                      data-testid={`env-masked-badge-${index}`}
                      className="inline-flex items-center gap-1.5 truncate font-mono text-ui-xs text-muted-foreground"
                    >
                      <Lock className="size-3 shrink-0" />
                      <span>{t("provider.secretSavedMasked")}</span>
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={disabled}
                        onClick={() =>
                          updateRow(row.rowId, (prev) => ({
                            ...prev,
                            secretMode: "set",
                            value: "",
                          }))
                        }
                        className="text-ui-xs"
                      >
                        {t("provider.secretReplace")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={disabled}
                        onClick={() =>
                          updateRow(row.rowId, (prev) => ({
                            ...prev,
                            secretMode: "clear",
                            value: "",
                          }))
                        }
                        className="text-ui-xs text-destructive"
                      >
                        {t("provider.secretClear")}
                      </Button>
                    </div>
                  </div>
                ) : isMarkedClear ? (
                  <div className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md border border-warning bg-warning-surface px-2.5 py-1.5 text-warning-surface-foreground">
                    <span className="truncate text-ui-xs">
                      {t("provider.secretWillClear")}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={disabled}
                      onClick={() =>
                        updateRow(row.rowId, (prev) => ({
                          ...prev,
                          secretMode: "keep",
                          value: "",
                        }))
                      }
                      className="text-ui-xs"
                    >
                      <RotateCcw data-icon="inline-start" />
                      {t("provider.secretKeep")}
                    </Button>
                  </div>
                ) : (
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <Input
                      type={row.sensitive ? "password" : "text"}
                      autoComplete="off"
                      aria-label={t("provider.envValuePlaceholder")}
                      placeholder={
                        row.sensitive
                          ? t("provider.secretEnterNewPlaceholder")
                          : t("provider.envValuePlaceholder")
                      }
                      disabled={disabled}
                      value={row.value}
                      onChange={(event) =>
                        updateRow(row.rowId, (prev) => ({
                          ...prev,
                          value: event.target.value,
                          secretMode: prev.sensitive ? "set" : prev.secretMode,
                        }))
                      }
                      className="h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
                    />
                    {row.sensitive && row.hasStoredSecret && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={disabled}
                        onClick={() =>
                          updateRow(row.rowId, (prev) => ({
                            ...prev,
                            secretMode: "keep",
                            value: "",
                          }))
                        }
                        className="shrink-0 text-ui-xs text-muted-foreground"
                      >
                        {t("provider.secretKeep")}
                      </Button>
                    )}
                  </div>
                )}

                <div className="flex shrink-0 items-center gap-1.5">
                  <ToggleSwitch
                    checked={row.sensitive}
                    disabled={disabled}
                    ariaLabel={t("provider.envSensitiveLabel")}
                    testId={`env-sensitive-toggle-${index}`}
                    onCheckedChange={(nextSensitive) =>
                      updateRow(row.rowId, (prev) => ({
                        ...prev,
                        sensitive: nextSensitive,
                        value: nextSensitive ? "" : prev.value,
                        secretMode: nextSensitive
                          ? prev.hasStoredSecret
                            ? "keep"
                            : "set"
                          : "keep",
                      }))
                    }
                  />
                  <span className="text-ui-xs text-muted-foreground">
                    {t("provider.envSensitiveShort")}
                  </span>
                </div>

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={disabled}
                  aria-label={t("provider.envRemoveRow")}
                  onClick={() => removeRow(row.rowId)}
                  className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-destructive"
                >
                  <Trash2 />
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
