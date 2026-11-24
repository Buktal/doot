/**
 * Renders the active ZCode-style settings section inside the floating main canvas.
 * Pairs with SettingsSidebar on the left (modeled on zcode-settings-dark.png).
 */
import { FolderOpen, Monitor, Moon, RefreshCw, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LanguagePreference, ThemePreference } from "@/agent/shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ProviderSetupPanel } from "@/features/providers/ProviderSetupPanel";
import { useCoreProviders } from "@/features/providers/useCoreProviders";
import { useShellStore } from "@/features/shell/shellStore";
import { APP_SHORTCUTS, formatShortcutKeys } from "@/lib/shortcuts";

// Validates a ToggleGroup selection value as a known ThemePreference.
function isThemePreference(value: string): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

// Validates a ToggleGroup selection value as a known LanguagePreference.
function isLanguagePreference(value: string): value is LanguagePreference {
  return value === "system" || value === "zh-cn" || value === "en-us";
}

// Right-hand settings canvas rendering the currently selected section with ZCode proportions.
export function SettingsView() {
  const { t } = useTranslation();
  const section = useShellStore((state) => state.settingsSection);
  const settings = useShellStore((state) => state.settings);
  const hostInfo = useShellStore((state) => state.hostInfo);
  const setTheme = useShellStore((state) => state.setTheme);
  const setLanguage = useShellStore((state) => state.setLanguage);
  const openLogDir = useShellStore((state) => state.openLogDir);
  const { anyProbing, recheckAll } = useCoreProviders();

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-10 pt-4 pb-12">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
        {section === "general" && (
          <>
            <div className="flex flex-col gap-1.5">
              <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
                {t("settings.generalTitle")}
              </h1>
              <p className="text-ui-sm text-muted-foreground">
                {t("settings.generalDescription")}
              </p>
            </div>

            <div className="flex flex-col rounded-xl border border-border bg-panel p-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-col gap-1">
                  <span className="text-ui-base font-medium text-foreground">
                    {t("settings.languageLabel")}
                  </span>
                  <span className="text-ui-sm text-muted-foreground">
                    {t("settings.languageHint")}
                  </span>
                </div>
                <ToggleGroup
                  variant="outline"
                  spacing={0}
                  value={[settings.language]}
                  onValueChange={(values) => {
                    const next = values[0];
                    if (next && isLanguagePreference(next)) {
                      void setLanguage(next);
                    }
                  }}
                  aria-label={t("settings.languageLabel")}
                >
                  <ToggleGroupItem value="system" className="text-ui-control">
                    {t("settings.languageSystem")}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="zh-cn" className="text-ui-control">
                    {t("settings.languageZh")}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="en-us" className="text-ui-control">
                    {t("settings.languageEn")}
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>
            </div>
          </>
        )}

        {section === "appearance" && (
          <>
            <div className="flex flex-col gap-1.5">
              <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
                {t("settings.appearanceTitle")}
              </h1>
              <p className="text-ui-sm text-muted-foreground">
                {t("settings.appearanceDescription")}
              </p>
            </div>

            <div className="flex flex-col rounded-xl border border-border bg-panel p-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-col gap-1">
                  <span className="text-ui-base font-medium text-foreground">
                    {t("settings.themeLabel")}
                  </span>
                  <span className="text-ui-sm text-muted-foreground">
                    {t("settings.themeHint")}
                  </span>
                </div>
                <ToggleGroup
                  variant="outline"
                  spacing={0}
                  value={[settings.theme]}
                  onValueChange={(values) => {
                    const next = values[0];
                    if (next && isThemePreference(next)) {
                      void setTheme(next);
                    }
                  }}
                  aria-label={t("settings.themeLabel")}
                >
                  <ToggleGroupItem value="system" className="text-ui-control">
                    <Monitor />
                    {t("settings.themeSystem")}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="light" className="text-ui-control">
                    <Sun />
                    {t("settings.themeLight")}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="dark" className="text-ui-control">
                    <Moon />
                    {t("settings.themeDark")}
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>
            </div>
          </>
        )}

        {section === "providers" && (
          <>
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className="flex flex-col gap-1.5">
                <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
                  {t("settings.providersTitle")}
                </h1>
                <p className="text-ui-sm text-muted-foreground">
                  {t("settings.providersDescription")}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={anyProbing}
                onClick={() => void recheckAll()}
                className="text-ui-control"
              >
                {anyProbing ? (
                  <Spinner data-icon="inline-start" />
                ) : (
                  <RefreshCw data-icon="inline-start" />
                )}
                {t("provider.recheckAll")}
              </Button>
            </div>

            <ProviderSetupPanel />
          </>
        )}

        {section === "shortcuts" && (
          <>
            <div className="flex flex-col gap-1.5">
              <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
                {t("settings.shortcutsTitle")}
              </h1>
              <p className="text-ui-sm text-muted-foreground">
                {t("settings.shortcutsDescription")}
              </p>
            </div>

            <div className="flex flex-col gap-3 rounded-xl border border-border bg-panel p-5">
              {APP_SHORTCUTS.map((spec, index) => (
                <div key={spec.id} className="flex flex-col gap-3">
                  {index > 0 && <Separator />}
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-ui-base text-foreground">
                      {t(spec.labelKey)}
                    </span>
                    <div className="flex items-center gap-1">
                      {formatShortcutKeys(spec, hostInfo.platform).map(
                        (key) => (
                          <Badge
                            key={key}
                            variant="secondary"
                            className="font-mono text-ui-xs"
                          >
                            {key}
                          </Badge>
                        ),
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {section === "about" && (
          <>
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className="flex flex-col gap-1.5">
                <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
                  {t("settings.aboutTitle")}
                </h1>
                <p className="text-ui-sm text-muted-foreground">
                  {t("settings.aboutDescription")}
                </p>
              </div>
              <Button
                type="button"
                disabled={!hostInfo.logDir}
                onClick={() => void openLogDir()}
                className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
              >
                <FolderOpen data-icon="inline-start" />
                {t("settings.openLogDir")}
              </Button>
            </div>

            <div className="flex flex-col gap-4 rounded-xl border border-border bg-panel p-5">
              <div className="flex items-center justify-between gap-4">
                <span className="text-ui-base text-muted-foreground">
                  {t("settings.versionLabel")}
                </span>
                <span className="font-mono text-ui-sm tabular-nums text-foreground">
                  v{hostInfo.version}
                </span>
              </div>
              <Separator />
              <div className="flex flex-col gap-1">
                <span className="text-ui-base text-muted-foreground">
                  {t("settings.logDirLabel")}
                </span>
                <span
                  title={hostInfo.logDir ?? undefined}
                  className="truncate font-mono text-ui-sm text-foreground"
                >
                  {hostInfo.logDir ?? t("settings.logDirUnavailable")}
                </span>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
