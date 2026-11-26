/**
 * Section 3 of the Provider Instance detail panel: driver-specific strongly typed configuration form.
 * Covers binary/command path, Claude/Codex isolated homes & shadowHome, OpenCode URL & masked password,
 * Pi launchArgs, Generic ACP line-by-line literal commandArgs, custom models, and sensitive env vars.
 */
import {
  ArrowDown,
  ArrowUp,
  FolderOpen,
  FolderSearch,
  Lock,
  Plus,
  RotateCcw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useShellStore } from "@/features/shell/shellStore";
import { isImeComposing } from "@/lib/shortcuts";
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
  const [argRowIds, setArgRowIds] = useState<string[]>(() =>
    draft.commandArgs.map((_, idx) => `cfg-arg-${idx}`),
  );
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

  const handleBrowseFolder = async (field: "homePath" | "shadowHomePath") => {
    const picked = await onBrowseDirectory();
    if (!picked) return;
    onDraftChange((prev) => ({ ...prev, [field]: picked }));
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

  const handleMoveArg = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= draft.commandArgs.length) return;
    setArgRowIds((prev) => {
      const next =
        prev.length === draft.commandArgs.length
          ? [...prev]
          : draft.commandArgs.map((_, idx) => `cfg-arg-${idx}`);
      const [moved] = next.splice(index, 1);
      if (moved !== undefined) next.splice(target, 0, moved);
      return next;
    });
    onDraftChange((prev) => {
      const next = [...prev.commandArgs];
      const [moved] = next.splice(index, 1);
      if (moved !== undefined) next.splice(target, 0, moved);
      return { ...prev, commandArgs: next };
    });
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

      {/* Claude & Codex isolated config home directory */}
      {(driver === "claude" || driver === "codex") && (
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="provider-home-path"
            className="text-ui-control font-medium text-foreground"
          >
            {driver === "claude"
              ? t("provider.claudeHomePathLabel")
              : t("provider.codexHomePathLabel")}
          </label>
          <p className="text-ui-xs text-muted-foreground">
            {driver === "claude"
              ? t("provider.claudeHomePathHint")
              : t("provider.codexHomePathHint")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id="provider-home-path"
              data-testid="provider-home-path-input"
              type="text"
              disabled={saving}
              value={draft.homePath}
              onChange={(event) =>
                onDraftChange((prev) => ({
                  ...prev,
                  homePath: event.target.value,
                }))
              }
              placeholder={t("provider.homePathPlaceholder")}
              className="h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
            />
            {hostActionsAvailable && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() => void handleBrowseFolder("homePath")}
                className="shrink-0 text-ui-xs"
              >
                <FolderOpen data-icon="inline-start" />
                {t("provider.browse")}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Codex optional auth-only shadowHome directory */}
      {driver === "codex" && (
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="codex-shadow-home-path"
            className="text-ui-control font-medium text-foreground"
          >
            {t("provider.codexShadowHomeLabel")}
          </label>
          <p className="text-ui-xs text-muted-foreground">
            {t("provider.codexShadowHomeHint")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id="codex-shadow-home-path"
              data-testid="codex-shadow-home-input"
              type="text"
              disabled={saving}
              value={draft.shadowHomePath}
              onChange={(event) =>
                onDraftChange((prev) => ({
                  ...prev,
                  shadowHomePath: event.target.value,
                }))
              }
              placeholder={t("provider.homePathPlaceholder")}
              className="h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
            />
            {hostActionsAvailable && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() => void handleBrowseFolder("shadowHomePath")}
                className="shrink-0 text-ui-xs"
              >
                <FolderOpen data-icon="inline-start" />
                {t("provider.browse")}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* OpenCode 2.x server URL & masked Basic Auth password */}
      {driver === "opencode" && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <label
              htmlFor="opencode-server-url"
              className="text-ui-control font-medium text-foreground"
            >
              {t("provider.opencodeServerUrlLabel")}
            </label>
            <Input
              id="opencode-server-url"
              data-testid="opencode-server-url-input"
              type="text"
              disabled={saving}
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
            {urlInvalid ? (
              <span className="text-ui-xs text-destructive">
                {t("provider.invalidServerUrl")}
              </span>
            ) : (
              <span className="text-ui-xs text-muted-foreground">
                {t("provider.opencodeServerUrlHint")}
              </span>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-ui-control font-medium text-foreground">
              {t("provider.opencodePasswordLabel")}
            </span>
            {draft.serverPassword.hasStoredSecret &&
            draft.serverPassword.mode === "keep" ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface px-3 py-1.5">
                <span
                  data-testid="opencode-password-masked-badge"
                  className="inline-flex items-center gap-1.5 font-mono text-ui-xs text-muted-foreground"
                >
                  <Lock className="size-3" />
                  <span>{t("provider.secretSavedMasked")}</span>
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="opencode-password-replace"
                    disabled={saving}
                    onClick={() =>
                      onDraftChange((prev) => ({
                        ...prev,
                        serverPassword: {
                          ...prev.serverPassword,
                          mode: "set",
                          inputValue: "",
                        },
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
                    data-testid="opencode-password-clear"
                    disabled={saving}
                    onClick={() =>
                      onDraftChange((prev) => ({
                        ...prev,
                        serverPassword: {
                          ...prev.serverPassword,
                          mode: "clear",
                          inputValue: "",
                        },
                      }))
                    }
                    className="text-ui-xs text-destructive"
                  >
                    {t("provider.secretClear")}
                  </Button>
                </div>
              </div>
            ) : draft.serverPassword.hasStoredSecret &&
              draft.serverPassword.mode === "clear" ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-warning bg-warning-surface px-3 py-1.5 text-warning-surface-foreground">
                <span className="text-ui-xs">
                  {t("provider.secretWillClear")}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={saving}
                  onClick={() =>
                    onDraftChange((prev) => ({
                      ...prev,
                      serverPassword: {
                        ...prev.serverPassword,
                        mode: "keep",
                        inputValue: "",
                      },
                    }))
                  }
                  className="text-ui-xs"
                >
                  <RotateCcw data-icon="inline-start" />
                  {t("provider.secretKeep")}
                </Button>
              </div>
            ) : (
              <div className="flex items-center gap-1.5">
                <Input
                  type="password"
                  autoComplete="off"
                  data-testid="opencode-password-input"
                  disabled={saving}
                  value={draft.serverPassword.inputValue}
                  onChange={(event) =>
                    onDraftChange((prev) => ({
                      ...prev,
                      serverPassword: {
                        ...prev.serverPassword,
                        mode: "set",
                        inputValue: event.target.value,
                      },
                    }))
                  }
                  placeholder={t("provider.secretEnterNewPlaceholder")}
                  className="h-8 flex-1 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
                />
                {draft.serverPassword.hasStoredSecret && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={saving}
                    onClick={() =>
                      onDraftChange((prev) => ({
                        ...prev,
                        serverPassword: {
                          ...prev.serverPassword,
                          mode: "keep",
                          inputValue: "",
                        },
                      }))
                    }
                    className="text-ui-xs text-muted-foreground"
                  >
                    {t("provider.secretKeep")}
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Pi custom launch arguments */}
      {driver === "pi" && (
        <div className="flex flex-col gap-1">
          <label
            htmlFor="pi-launch-args"
            className="text-ui-control font-medium text-foreground"
          >
            {t("provider.piLaunchArgsLabel")}
          </label>
          <Input
            id="pi-launch-args"
            data-testid="pi-launch-args-input"
            type="text"
            disabled={saving}
            value={draft.launchArgs}
            onChange={(event) =>
              onDraftChange((prev) => ({
                ...prev,
                launchArgs: event.target.value,
              }))
            }
            placeholder={t("provider.piLaunchArgsPlaceholder")}
            className="h-8 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
          />
          <span className="text-ui-xs text-muted-foreground">
            {t("provider.piLaunchArgsHint")}
          </span>
        </div>
      )}

      {/* Generic ACP line-by-line literal commandArgs editor + optional authMethodId */}
      {driver === "acp" && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-panel p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex flex-col gap-0.5">
                <span className="text-ui-control font-medium text-foreground">
                  {t("provider.acpArgsLabel")}
                </span>
                <span className="text-ui-xs text-muted-foreground">
                  {t("provider.acpArgsHint")}
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="acp-add-arg-button"
                disabled={saving}
                onClick={() => {
                  setArgRowIds((prev) => [
                    ...prev,
                    `cfg-arg-${Date.now()}-${prev.length}`,
                  ]);
                  onDraftChange((prev) => ({
                    ...prev,
                    commandArgs: [...prev.commandArgs, ""],
                  }));
                }}
                className="text-ui-xs"
              >
                <Plus data-icon="inline-start" />
                {t("provider.acpAddArg")}
              </Button>
            </div>

            {draft.commandArgs.length === 0 ? (
              <p className="text-ui-xs text-subtle-foreground">
                {t("provider.acpArgsEmpty")}
              </p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {draft.commandArgs.map((arg, index) => {
                  const rowKey = argRowIds[index] ?? `cfg-arg-row-${arg}`;
                  return (
                    <div key={rowKey} className="flex items-center gap-1.5">
                      <Input
                        type="text"
                        data-testid={`acp-arg-input-${index}`}
                        aria-label={t("provider.acpArgPlaceholder")}
                        placeholder={t("provider.acpArgPlaceholder")}
                        disabled={saving}
                        value={arg}
                        onChange={(event) => {
                          const val = event.target.value;
                          onDraftChange((prev) => {
                            const next = [...prev.commandArgs];
                            next[index] = val;
                            return { ...prev, commandArgs: next };
                          });
                        }}
                        className="h-8 flex-1 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={saving || index === 0}
                        aria-label={t("provider.moveUp")}
                        onClick={() => handleMoveArg(index, -1)}
                      >
                        <ArrowUp />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={
                          saving || index === draft.commandArgs.length - 1
                        }
                        aria-label={t("provider.moveDown")}
                        onClick={() => handleMoveArg(index, 1)}
                      >
                        <ArrowDown />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={saving}
                        aria-label={t("provider.removeArg")}
                        onClick={() => {
                          setArgRowIds((prev) =>
                            prev.filter((_, idx) => idx !== index),
                          );
                          onDraftChange((prev) => ({
                            ...prev,
                            commandArgs: prev.commandArgs.filter(
                              (_, idx) => idx !== index,
                            ),
                          }));
                        }}
                        className="text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor="acp-auth-method-id"
              className="text-ui-control font-medium text-foreground"
            >
              {t("provider.acpAuthMethodIdLabel")}
            </label>
            <Input
              id="acp-auth-method-id"
              type="text"
              disabled={saving}
              value={draft.authMethodId}
              onChange={(event) =>
                onDraftChange((prev) => ({
                  ...prev,
                  authMethodId: event.target.value,
                }))
              }
              placeholder={t("provider.acpAuthMethodIdPlaceholder")}
              className="h-8 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
            />
          </div>
        </div>
      )}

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
