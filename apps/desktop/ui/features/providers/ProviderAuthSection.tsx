/**
 * Section 2 of the Provider Instance detail panel: account authentication status and actions.
 * Supports Google Antigravity's 4 authentication methods, in-app OAuth login/cancel/logout,
 * OAuth URL open/copy fallback, and explicit per-model catalog refresh.
 */

import type { AntigravityAuthMethod } from "@pamu/contracts";
import {
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  Lock,
  LogIn,
  LogOut,
  RefreshCw,
  RotateCcw,
  Square,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import type { SimpleTranslateFn, TranslationKey } from "@/lib/i18n";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { cn } from "@/lib/utils";
import type { SecretFieldDraft } from "./providerFormModel";
import type { AntigravityLoginPhase } from "./useAntigravityAuth";
import type { ProviderInstanceState } from "./useProviderInstances";

const ANTIGRAVITY_AUTH_METHODS: readonly {
  id: AntigravityAuthMethod;
  labelKey: TranslationKey;
}[] = [
  { id: "oauth-personal", labelKey: "provider.agyAuthOauthPersonal" },
  { id: "oauth-business", labelKey: "provider.agyAuthOauthBusiness" },
  { id: "gemini-api-key", labelKey: "provider.agyAuthGeminiApiKey" },
  { id: "agent-platform", labelKey: "provider.agyAuthAgentPlatform" },
];

export interface AntigravityAuthControllerView {
  phase: AntigravityLoginPhase;
  isLoginInProgress: boolean;
  authUrl: string | null;
  hint: string | null;
  error: string | null;
  isLoggingOut: boolean;
  isRefreshingModels: boolean;
  refreshedModelCount: number | null;
  startLogin: () => void;
  cancelLogin: () => void;
  logout: () => void;
  refreshModels: () => void;
}

export interface ProviderAuthSectionProps {
  active: ProviderInstanceState;
  authMethod: AntigravityAuthMethod;
  apiKey: SecretFieldDraft;
  gcpProject: string;
  gcpLocation: string;
  onAuthMethodChange: (method: AntigravityAuthMethod) => void;
  onApiKeyChange: (next: SecretFieldDraft) => void;
  onGcpProjectChange: (value: string) => void;
  onGcpLocationChange: (value: string) => void;
  /** Cohesive live OAuth & model-refresh controller state for Antigravity instances. */
  antigravityAuth: AntigravityAuthControllerView;
}

// Formats account authentication status summary cleanly across all drivers.
function summarizeAuth(
  active: ProviderInstanceState,
  t: SimpleTranslateFn,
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

// Renders authentication status, Antigravity 4-method interactive auth & model refresh, or CLI login guidance.
export function ProviderAuthSection({
  active,
  authMethod,
  apiKey,
  gcpProject,
  gcpLocation,
  onAuthMethodChange,
  onApiKeyChange,
  onGcpProjectChange,
  onGcpLocationChange,
  antigravityAuth,
}: ProviderAuthSectionProps) {
  const {
    phase: agyPhase,
    isLoginInProgress: agyLoginInProgress,
    authUrl: agyAuthUrl,
    hint: agyHint,
    error: agyError,
    isLoggingOut: agyLoggingOut,
    isRefreshingModels: agyRefreshingModels,
    refreshedModelCount: agyRefreshedModelCount,
    startLogin: onAgyStartLogin,
    cancelLogin: onAgyCancelLogin,
    logout: onAgyLogout,
    refreshModels: onAgyRefreshModels,
  } = antigravityAuth;
  const { t } = useTranslation();
  const [copiedCmd, copyCmd] = useCopyFeedback();
  const [copiedUrl, copyUrl] = useCopyFeedback();
  const summary = summarizeAuth(active, t);
  const isAntigravity = active.instance.driver === "antigravity";
  const isOauthMethod =
    authMethod === "oauth-personal" || authMethod === "oauth-business";
  const needsApiKey =
    authMethod === "gemini-api-key" || authMethod === "agent-platform";
  const needsGcpFields =
    authMethod === "oauth-business" || authMethod === "agent-platform";

  return (
    <div
      data-testid="provider-auth-section"
      className="flex flex-col gap-3.5 rounded-xl border border-border-subtle bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-ui-base font-medium text-foreground">
          <KeyRound className="size-4 text-muted-foreground" />
          <span>{t("provider.authCardTitle")}</span>
        </span>
        <span className="inline-flex items-center gap-1.5 text-ui-xs font-medium text-foreground">
          <span className={cn("size-1.5 rounded-full", summary.dotClass)} />
          <span>{summary.title}</span>
        </span>
      </div>

      <p className="text-ui-xs text-muted-foreground">{summary.detail}</p>

      {isAntigravity ? (
        <div className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-panel p-3">
          {/* 4-method selector */}
          <div className="flex flex-col gap-1.5">
            <span className="text-ui-xs font-medium text-muted-foreground">
              {t("provider.agyAuthMethodLabel")}
            </span>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {ANTIGRAVITY_AUTH_METHODS.map((option) => {
                const selected = authMethod === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    data-testid={`agy-auth-method-${option.id}`}
                    aria-pressed={selected}
                    onClick={() => onAuthMethodChange(option.id)}
                    className={cn(
                      "flex items-center justify-between rounded-lg border px-3 py-2 text-left text-ui-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      selected
                        ? "border-border-hover bg-selected font-medium text-foreground"
                        : "border-border-subtle bg-card text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    )}
                  >
                    <span className="truncate">{t(option.labelKey)}</span>
                    {selected && <Check className="size-3.5 shrink-0" />}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Conditional GCP project & location for oauth-business and agent-platform */}
          {needsGcpFields && (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label
                  htmlFor="agy-gcp-project"
                  className="text-ui-xs font-medium text-muted-foreground"
                >
                  {t("provider.agyGcpProjectLabel")}
                </label>
                <Input
                  id="agy-gcp-project"
                  data-testid="agy-gcp-project-input"
                  type="text"
                  value={gcpProject}
                  onChange={(e) => onGcpProjectChange(e.target.value)}
                  placeholder={t("provider.agyGcpProjectPlaceholder")}
                  className="h-8 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
                />
              </div>
              <div className="flex flex-col gap-1">
                <label
                  htmlFor="agy-gcp-location"
                  className="text-ui-xs font-medium text-muted-foreground"
                >
                  {t("provider.agyGcpLocationLabel")}
                </label>
                <Input
                  id="agy-gcp-location"
                  data-testid="agy-gcp-location-input"
                  type="text"
                  value={gcpLocation}
                  onChange={(e) => onGcpLocationChange(e.target.value)}
                  placeholder={t("provider.agyGcpLocationPlaceholder")}
                  className="h-8 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
                />
              </div>
            </div>
          )}

          {/* Conditional masked API key field (zero plaintext echo) */}
          {needsApiKey && (
            <div className="flex flex-col gap-1">
              <span className="text-ui-xs font-medium text-muted-foreground">
                {t("provider.agyApiKeyLabel")}
              </span>
              {apiKey.hasStoredSecret && apiKey.mode === "keep" ? (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface px-3 py-1.5">
                  <span
                    data-testid="agy-apikey-masked-badge"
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
                      onClick={() =>
                        onApiKeyChange({
                          ...apiKey,
                          mode: "set",
                          inputValue: "",
                        })
                      }
                      className="text-ui-xs"
                    >
                      {t("provider.secretReplace")}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        onApiKeyChange({
                          ...apiKey,
                          mode: "clear",
                          inputValue: "",
                        })
                      }
                      className="text-ui-xs text-destructive"
                    >
                      {t("provider.secretClear")}
                    </Button>
                  </div>
                </div>
              ) : apiKey.hasStoredSecret && apiKey.mode === "clear" ? (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-warning bg-warning-surface px-3 py-1.5 text-warning-surface-foreground">
                  <span className="text-ui-xs">
                    {t("provider.secretWillClear")}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      onApiKeyChange({
                        ...apiKey,
                        mode: "keep",
                        inputValue: "",
                      })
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
                    data-testid="agy-apikey-input"
                    value={apiKey.inputValue}
                    onChange={(e) =>
                      onApiKeyChange({
                        ...apiKey,
                        mode: "set",
                        inputValue: e.target.value,
                      })
                    }
                    placeholder={t("provider.secretEnterNewPlaceholder")}
                    className="h-8 flex-1 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
                  />
                  {apiKey.hasStoredSecret && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        onApiKeyChange({
                          ...apiKey,
                          mode: "keep",
                          inputValue: "",
                        })
                      }
                      className="text-ui-xs text-muted-foreground"
                    >
                      {t("provider.secretKeep")}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* In-app OAuth login / cancel / logout + explicit Refresh Models controls */}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {isOauthMethod &&
              (agyLoginInProgress ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="agy-cancel-login-button"
                  onClick={onAgyCancelLogin}
                  className="text-ui-xs"
                >
                  <Square data-icon="inline-start" className="fill-current" />
                  {t("provider.agyCancelLogin")}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  data-testid="agy-login-button"
                  onClick={onAgyStartLogin}
                  className="bg-primary text-ui-xs text-primary-foreground hover:bg-primary-hover"
                >
                  <LogIn data-icon="inline-start" />
                  {t("provider.agySignIn")}
                </Button>
              ))}

            {isOauthMethod && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="agy-logout-button"
                disabled={agyLoggingOut || agyLoginInProgress}
                onClick={onAgyLogout}
                className="text-ui-xs"
              >
                {agyLoggingOut ? (
                  <Spinner data-icon="inline-start" />
                ) : (
                  <LogOut data-icon="inline-start" />
                )}
                {t("provider.agySignOut")}
              </Button>
            )}

            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="agy-refresh-models-button"
              disabled={agyRefreshingModels}
              onClick={onAgyRefreshModels}
              className="text-ui-xs"
            >
              {agyRefreshingModels ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <RefreshCw data-icon="inline-start" />
              )}
              {t("provider.agyRefreshModels")}
            </Button>

            {agyRefreshedModelCount !== null && (
              <span
                data-testid="agy-refreshed-models-count"
                className="text-ui-xs text-muted-foreground"
              >
                {t("provider.agyModelsRefreshed", {
                  count: agyRefreshedModelCount,
                })}
              </span>
            )}
          </div>

          {/* Live OAuth status, fallback URL copy/open, and error messages */}
          {agyAuthUrl && (
            <div
              data-testid="agy-auth-url-box"
              className="flex flex-col gap-1.5 rounded-lg border border-info bg-info-surface p-2.5 text-info-surface-foreground"
            >
              <span className="text-ui-xs font-medium">
                {t("provider.agyAuthUrlHint")}
              </span>
              <div className="flex items-center gap-1.5 rounded-md border border-border-subtle bg-card px-2 py-1 text-foreground">
                <code className="min-w-0 flex-1 truncate font-mono text-ui-xs">
                  {agyAuthUrl}
                </code>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("provider.copyAuthUrl")}
                  onClick={() => void copyUrl(agyAuthUrl)}
                >
                  {copiedUrl ? <Check className="text-success" /> : <Copy />}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("provider.openAuthUrl")}
                  onClick={() => void openExternalUrl(agyAuthUrl)}
                >
                  <ExternalLink />
                </Button>
              </div>
            </div>
          )}

          {agyHint && (
            <p className="text-ui-xs text-muted-foreground">{agyHint}</p>
          )}
          {agyPhase === "completed" && (
            <p
              data-testid="agy-login-completed"
              className="text-ui-xs text-success"
            >
              {t("provider.agyLoginCompleted")}
            </p>
          )}
          {agyPhase === "cancelled" && (
            <p
              data-testid="agy-login-cancelled"
              className="text-ui-xs text-muted-foreground"
            >
              {t("provider.agyLoginCancelled")}
            </p>
          )}
          {agyError && (
            <div className="rounded-md border border-destructive bg-destructive-surface px-2.5 py-1.5 text-ui-xs text-destructive-surface-foreground">
              {agyError}
            </div>
          )}
        </div>
      ) : (
        active.meta.loginCommand && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-panel px-3 py-2">
              <code className="min-w-0 flex-1 truncate font-mono text-ui-xs text-foreground">
                {active.meta.loginCommand.command}
              </code>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={
                  copiedCmd
                    ? t("provider.copied")
                    : t(active.meta.loginCommand.labelKey)
                }
                onClick={() => {
                  if (active.meta.loginCommand) {
                    void copyCmd(active.meta.loginCommand.command);
                  }
                }}
                className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              >
                {copiedCmd ? <Check className="text-success" /> : <Copy />}
              </Button>
            </div>
            <p className="text-ui-xs text-muted-foreground">
              {t(active.meta.loginHintKey)}
            </p>
          </div>
        )
      )}
    </div>
  );
}
