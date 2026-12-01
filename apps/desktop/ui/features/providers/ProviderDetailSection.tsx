/**
 * Detail panel for the selected Provider Instance inside Settings -> Providers.
 * Composes Identity Header + (1) Status & One-Click Installer + (2) Auth & Antigravity Login
 * + (3) Driver-Specific Config Form + (4) Honest Capability Matrix.
 */

import type {
  ProviderAccentColor,
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { Star, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { ProviderAuthSection } from "./ProviderAuthSection";
import { ProviderCapabilityMatrix } from "./ProviderCapabilityMatrix";
import { ProviderConfigForm } from "./ProviderConfigForm";
import { ProviderStatusInstallSection } from "./ProviderStatusInstallSection";
import {
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
  resolveAccentDotClass,
} from "./providerCatalog";
import {
  compileUpdateInstanceInput,
  createInstanceFormDraft,
  type ProviderInstanceFormDraft,
  persistDraftBeforeAction,
} from "./providerFormModel";
import { useAntigravityAuth } from "./useAntigravityAuth";
import { useProviderInstaller } from "./useProviderInstaller";
import type { ProviderInstanceState } from "./useProviderInstances";

export interface ProviderDetailSectionProps {
  active: ProviderInstanceState;
  hostActionsAvailable: boolean;
  onRecheck: (instanceId: string) => Promise<void>;
  onUpdate: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  onToggleEnabled: (instanceId: string, enabled: boolean) => Promise<unknown>;
  onSetDefault: (instanceId: string) => Promise<void>;
  onRequestDelete: (instance: ProviderInstanceConfig) => void;
  onBrowseExecutable: () => Promise<string | null>;
  onBrowseDirectory: () => Promise<string | null>;
  onOpenDocs: (driverId: string) => Promise<void>;
}

// Renders identity controls and all 4 structured detail sections for the currently selected Provider Instance.
export function ProviderDetailSection({
  active,
  hostActionsAvailable,
  onRecheck,
  onUpdate,
  onToggleEnabled,
  onSetDefault,
  onRequestDelete,
  onBrowseExecutable,
  onBrowseDirectory,
  onOpenDocs,
}: ProviderDetailSectionProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<ProviderInstanceFormDraft>(() =>
    createInstanceFormDraft(active.instance),
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(createInstanceFormDraft(active.instance));
  }, [active.instance]);

  const installer = useProviderInstaller({
    driver: active.instance.driver,
    instanceId: active.instance.id,
    onCompleted: () => {
      void onRecheck(active.instance.id);
    },
  });

  const agyAuth = useAntigravityAuth({
    instanceId: active.instance.id,
    enabled: active.instance.driver === "antigravity",
    onAuthChanged: (id) => {
      void onRecheck(id);
    },
  });

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const payload = compileUpdateInstanceInput(active.instance, draft);
      const saved = await onUpdate(payload);
      if (saved) {
        setDraft(createInstanceFormDraft(saved));
        await onRecheck(saved.id);
      }
    } finally {
      setSaving(false);
    }
  };

  // Persists unsaved Antigravity auth changes before launching OAuth login or model refresh.
  const runAntigravityActionWithSavedDraft = async (
    action: () => Promise<void>,
  ) => {
    if (saving) return;
    setSaving(true);
    let ready = false;
    try {
      ready = await persistDraftBeforeAction({
        existing: active.instance,
        draft,
        onUpdate,
        onSaved: (saved) => setDraft(createInstanceFormDraft(saved)),
      });
    } finally {
      setSaving(false);
    }
    if (ready) {
      await action();
    }
  };

  return (
    <div
      data-testid="provider-detail-section"
      data-instance-id={active.instance.id}
      className="flex min-w-0 flex-1 flex-col gap-4 p-5"
    >
      {/* Header & Instance Identity Controls */}
      <div className="flex flex-col gap-3 border-b border-border-subtle pb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span
              className={cn(
                "size-2.5 shrink-0 rounded-full",
                resolveAccentDotClass(
                  draft.accentColor,
                  active.instance.driver,
                ),
              )}
            />
            <Input
              type="text"
              data-testid="instance-display-name-input"
              aria-label={t("provider.displayNameLabel")}
              value={draft.displayName}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  displayName: event.target.value,
                }))
              }
              className="h-8 max-w-xs border-input-border bg-input text-ui-base font-semibold text-foreground"
            />
            <span className="shrink-0 rounded-md bg-surface px-2 py-0.5 text-ui-xs text-muted-foreground">
              {t(active.meta.shortNameKey)} · {t(active.meta.protocolTagKey)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5">
              <ToggleSwitch
                checked={active.instance.enabled}
                ariaLabel={t("provider.toggleInstanceEnabled", {
                  name: active.instance.displayName,
                })}
                testId="detail-instance-enable-switch"
                onCheckedChange={(checked) =>
                  void onToggleEnabled(active.instance.id, checked)
                }
              />
              <span className="text-ui-xs text-muted-foreground">
                {active.instance.enabled
                  ? t("provider.enabledLabel")
                  : t("provider.disabledLabel")}
              </span>
            </div>

            <Button
              type="button"
              variant={active.isDefault ? "secondary" : "outline"}
              size="xs"
              data-testid="set-default-instance-button"
              disabled={active.isDefault || !active.instance.enabled}
              onClick={() => void onSetDefault(active.instance.id)}
              className="text-ui-xs"
            >
              <Star data-icon="inline-start" />
              {active.isDefault
                ? t("provider.defaultBadge")
                : t("provider.setAsDefault")}
            </Button>

            {!active.instance.builtinDefault && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="delete-instance-button"
                onClick={() => onRequestDelete(active.instance)}
                className="text-ui-xs text-destructive hover:bg-destructive-surface hover:text-destructive-surface-foreground"
              >
                <Trash2 data-icon="inline-start" />
                {t("provider.deleteInstance")}
              </Button>
            )}
          </div>
        </div>

        {/* 8-preset semantic accent color picker */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ui-xs text-muted-foreground">
            {t("provider.accentColorLabel")}
          </span>
          <div className="flex items-center gap-1.5">
            {PROVIDER_ACCENT_COLORS.map((color: ProviderAccentColor) => {
              const selected = draft.accentColor === color;
              return (
                <button
                  key={color}
                  type="button"
                  data-testid={`detail-accent-${color}`}
                  aria-label={color}
                  aria-pressed={selected}
                  onClick={() =>
                    setDraft((prev) => ({ ...prev, accentColor: color }))
                  }
                  className={cn(
                    "inline-flex size-5 items-center justify-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "border-foreground bg-selected"
                      : "border-transparent hover:border-border-hover",
                  )}
                >
                  <span
                    className={cn(
                      "size-3 rounded-full",
                      PROVIDER_ACCENT_DOT_CLASS[color],
                    )}
                  />
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 1. Status, Diagnostics & One-Click Installer / Updater */}
      <ProviderStatusInstallSection
        active={active}
        hostActionsAvailable={hostActionsAvailable}
        supportsInstaller={installer.supportsInstaller}
        plan={installer.plan}
        isInspectingPlan={installer.isInspectingPlan}
        currentTask={installer.currentTask}
        logLines={installer.logLines}
        logTruncated={installer.logTruncated}
        installerError={installer.actionError}
        installerSubmitting={installer.submitting}
        onRecheck={() => void onRecheck(active.instance.id)}
        onStartInstall={() => void installer.startInstall()}
        onStartUpgrade={() => void installer.startUpgrade()}
        onCancelInstall={(taskId) => void installer.cancelTask(taskId)}
        onOpenDocs={() => void onOpenDocs(active.instance.driver)}
      />

      {/* 2. Authentication & Antigravity In-App Login */}
      <ProviderAuthSection
        active={active}
        authMethod={draft.authMethod}
        apiKey={draft.apiKey}
        gcpProject={draft.gcpProject}
        gcpLocation={draft.gcpLocation}
        onAuthMethodChange={(method) =>
          setDraft((prev) => ({ ...prev, authMethod: method }))
        }
        onApiKeyChange={(next) =>
          setDraft((prev) => ({ ...prev, apiKey: next }))
        }
        onGcpProjectChange={(value) =>
          setDraft((prev) => ({ ...prev, gcpProject: value }))
        }
        onGcpLocationChange={(value) =>
          setDraft((prev) => ({ ...prev, gcpLocation: value }))
        }
        antigravityAuth={{
          phase: agyAuth.phase,
          isLoginInProgress: agyAuth.isLoginInProgress,
          authUrl: agyAuth.authUrl,
          hint: agyAuth.hint,
          error: agyAuth.error,
          isLoggingOut: agyAuth.isLoggingOut,
          isRefreshingModels: agyAuth.isRefreshingModels,
          refreshedModelCount: agyAuth.refreshedModelCount,
          startLogin: () =>
            void runAntigravityActionWithSavedDraft(agyAuth.startLogin),
          cancelLogin: () => void agyAuth.cancelLogin(),
          logout: () => void agyAuth.logout(),
          refreshModels: () =>
            void runAntigravityActionWithSavedDraft(agyAuth.refreshModels),
        }}
      />

      {/* 3. Driver-Specific Configuration Form */}
      <ProviderConfigForm
        active={active}
        draft={draft}
        hostActionsAvailable={hostActionsAvailable}
        saving={saving}
        onDraftChange={setDraft}
        onBrowseExecutable={onBrowseExecutable}
        onBrowseDirectory={onBrowseDirectory}
        onSave={handleSave}
        onResetDraft={() => setDraft(createInstanceFormDraft(active.instance))}
      />

      {/* 4. Honest Capability Matrix */}
      <ProviderCapabilityMatrix
        driver={active.instance.driver}
        capabilities={active.capabilities}
        isNegotiated={active.capabilitiesNegotiated}
      />
    </div>
  );
}
