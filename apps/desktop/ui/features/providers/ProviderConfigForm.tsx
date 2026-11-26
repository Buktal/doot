/**
 * Section 3 of the Provider Instance detail panel: driver-specific strongly typed configuration form.
 * Composes executable path input, `ProviderDriverFields`, custom models list, `ProviderEnvVarsEditor`,
 * and Save/Reset controls.
 */
import { FolderSearch, Plus, RotateCcw, Save, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useShellStore } from "@/features/shell/shellStore";
import { isImeComposing } from "@/lib/shortcuts";
import { ProviderDriverFields } from "./ProviderDriverFields";
import { ProviderEnvVarsEditor } from "./ProviderEnvVarsEditor";
import {
  isValidOptionalServerUrl,
  type ProviderInstanceFormDraft,
} from "./providerFormModel";
import type { ProviderInstanceState } from "./useProviderInstances";

export interface ProviderConfigFormProps {
  active: ProviderInstanceState;
  draft: ProviderInstanceFormDraft;
  hostActionsAvailable: boolean;
  saving: boolean;
  onDraftChange: (
    updater: (prev: ProviderInstanceFormDraft) => ProviderInstanceFormDraft,
  ) => void;
  onBrowseExecutable: () => Promise<string | null>;
  onBrowseDirectory: () => Promise<string | null>;
  onSave: () => Promise<void>;
  onResetDraft: () => void;
}

// Renders driver-specific typed configuration fields, custom models, env vars, and Save/Reset controls.
export function ProviderConfigForm({
  active,
  draft,
  hostActionsAvailable,
  saving,
  onDraftChange,
  onBrowseExecutable,
  onBrowseDirectory,
  onSave,
  onResetDraft,
}: ProviderConfigFormProps) {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const [newModelInput, setNewModelInput] = useState("");
  const driver = active.instance.driver;

  const urlInvalid =
    driver === "opencode" && !isValidOptionalServerUrl(draft.serverUrl);

  const handleBrowseBinary = async () => {
    const picked = await onBrowseExecutable();
    if (!picked) return;
    onDraftChange((prev) =>
      driver === "acp"
        ? { ...prev, commandPath: picked }
        : { ...prev, binaryPath: picked },
    );
  };

  const handleAddCustomModel = () => {
    const trimmed = newModelInput.trim();
    if (!trimmed) return;
    if (!draft.customModels.includes(trimmed)) {
      onDraftChange((prev) => ({
        ...prev,
        customModels: [...prev.customModels, trimmed],
      }));
    }
    setNewModelInput("");
  };

  return (
    <div
      data-testid="provider-config-form"
      className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h3 className="text-ui-base font-medium text-foreground">
            {t("provider.configSectionTitle")}
          </h3>
          <p className="text-ui-xs text-muted-foreground">
            {t("provider.configSectionSubtitle")}
          </p>
        </div>
      </div>

      {/* Executable or ACP command path */}
      <div className="flex flex-col gap-1.5">
        <label
          htmlFor="provider-executable-path"
          className="text-ui-control font-medium text-foreground"
        >
          {driver === "acp"
            ? t("provider.acpCommandPathLabel")
            : t("provider.pathLabel")}
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="provider-executable-path"
            data-testid="provider-path-input"
            type="text"
            disabled={saving}
            value={driver === "acp" ? draft.commandPath : draft.binaryPath}
            onChange={(event) => {
              const value = event.target.value;
              onDraftChange((prev) =>
                driver === "acp"
                  ? { ...prev, commandPath: value }
                  : { ...prev, binaryPath: value },
              );
            }}
            placeholder={
              platform === "windows"
                ? t(active.meta.pathPlaceholderWindowsKey)
                : t(active.meta.pathPlaceholderUnixKey)
            }
            className="h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
          />
          {hostActionsAvailable && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => void handleBrowseBinary()}
              className="shrink-0 text-ui-xs"
            >
              <FolderSearch data-icon="inline-start" />
              {t("provider.browse")}
            </Button>
          )}
        </div>
      </div>

      {/* Driver-specific configuration fields */}
      <ProviderDriverFields
        driver={driver}
        draft={draft}
        hostActionsAvailable={hostActionsAvailable}
        saving={saving}
        urlInvalid={urlInvalid}
        onDraftChange={onDraftChange}
        onBrowseDirectory={onBrowseDirectory}
      />

      {/* Custom models list */}
      <div className="flex flex-col gap-2">
        <span className="text-ui-control font-medium text-foreground">
          {t("provider.customModelsLabel")}
        </span>
        <div className="flex items-center gap-2">
          <Input
            type="text"
            data-testid="custom-model-input"
            disabled={saving}
            value={newModelInput}
            onChange={(event) => setNewModelInput(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event.nativeEvent)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                handleAddCustomModel();
              }
            }}
            placeholder={t("provider.customModelsPlaceholder")}
            className="h-8 flex-1 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving || newModelInput.trim().length === 0}
            onClick={handleAddCustomModel}
            className="shrink-0 text-ui-xs"
          >
            <Plus data-icon="inline-start" />
            {t("provider.addModel")}
          </Button>
        </div>
        {draft.customModels.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {draft.customModels.map((model) => (
              <span
                key={model}
                className="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-surface px-2 py-0.5 font-mono text-ui-xs text-foreground"
              >
                <span>{model}</span>
                <button
                  type="button"
                  aria-label={t("provider.removeModel")}
                  disabled={saving}
                  onClick={() =>
                    onDraftChange((prev) => ({
                      ...prev,
                      customModels: prev.customModels.filter(
                        (item) => item !== model,
                      ),
                    }))
                  }
                  className="rounded-sm text-muted-foreground hover:text-destructive"
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Custom environment variables with sensitive masking */}
      <ProviderEnvVarsEditor
        rows={draft.environment}
        disabled={saving}
        onChange={(nextEnv) =>
          onDraftChange((prev) => ({ ...prev, environment: nextEnv }))
        }
      />

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={saving}
          onClick={onResetDraft}
          className="text-ui-xs text-muted-foreground"
        >
          <RotateCcw data-icon="inline-start" />
          {t("provider.resetChanges")}
        </Button>
        <Button
          type="button"
          size="sm"
          data-testid="provider-save-button"
          disabled={saving || urlInvalid}
          onClick={() => void onSave()}
          className="bg-primary text-ui-xs text-primary-foreground hover:bg-primary-hover"
        >
          {saving ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <Save data-icon="inline-start" />
          )}
          {t("provider.saveAndProbe")}
        </Button>
      </div>
    </div>
  );
}
