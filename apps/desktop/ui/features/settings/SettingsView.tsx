/**
 * Renders the active ZCode-style settings section inside the floating main canvas.
 * Pairs with SettingsSidebar on the left (modeled on zcode-settings-general-dark.png and zcode-settings-appearance-dark.png).
 */
import {
  Check,
  ChevronDown,
  FileArchive,
  FolderOpen,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Sun,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { LanguagePreference, ThemePreference } from "@/agent/shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { ProviderSetupPanel } from "@/features/providers/ProviderSetupPanel";
import { useProviderInstances } from "@/features/providers/useProviderInstances";
import { useShellStore } from "@/features/shell/shellStore";
import { StorageQuotaCard } from "@/features/storage/StorageQuotaCard";
import { APP_SHORTCUTS, formatShortcutKeys } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { ArchiveManagementSection } from "./ArchiveManagementSection";
import { TerminalShellSettingRow } from "./TerminalShellSettingRow";

interface SelectOption<T extends string> {
  value: T;
  labelKey: string;
  icon?: typeof Monitor;
}

const LANGUAGE_OPTIONS: readonly SelectOption<LanguagePreference>[] = [
  { value: "system", labelKey: "settings.languageSystem" },
  { value: "zh-cn", labelKey: "settings.languageZh" },
  { value: "en-us", labelKey: "settings.languageEn" },
];

const THEME_OPTIONS: readonly SelectOption<ThemePreference>[] = [
  { value: "system", labelKey: "settings.themeSystem", icon: Monitor },
  { value: "dark", labelKey: "settings.themeDark", icon: Moon },
  { value: "light", labelKey: "settings.themeLight", icon: Sun },
];

// Reusable ZCode-style settings dropdown selector supporting optional leading icons and active checkmark.
function SettingsSelectDropdown<T extends string>({
  ariaLabel,
  value,
  options,
  onSelect,
}: {
  ariaLabel: string;
  value: T;
  options: readonly SelectOption<T>[];
  onSelect: (next: T) => void;
}) {
  const { t } = useTranslation();
  const activeOption =
    options.find((item) => item.value === value) ?? options[0];
  const ActiveIcon = activeOption?.icon;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={ariaLabel}
            className="inline-flex h-9 min-w-44 items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 text-ui-control text-foreground transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        <span className="inline-flex items-center gap-2">
          {ActiveIcon && (
            <ActiveIcon className="size-3.5 text-muted-foreground" />
          )}
          <span>{activeOption ? t(activeOption.labelKey) : ""}</span>
        </span>
        <ChevronDown className="size-3.5 text-subtle-foreground" />
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="end"
        side="bottom"
        sideOffset={6}
        className="w-44 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground"
      >
        {options.map((option) => {
          const OptionIcon = option.icon;
          return (
            <DropdownMenuItem
              key={option.value}
              onClick={() => onSelect(option.value)}
              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-ui-control"
            >
              <span className="inline-flex items-center gap-2">
                {OptionIcon && (
                  <OptionIcon className="size-3.5 text-muted-foreground" />
                )}
                <span>{t(option.labelKey)}</span>
              </span>
              {option.value === value && (
                <Check className="size-3.5 shrink-0 text-foreground" />
              )}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// Renders the General settings section (interface language and default terminal shell).
export function GeneralSettingsSection() {
  const { t } = useTranslation();
  const settings = useShellStore((state) => state.settings);
  const setLanguage = useShellStore((state) => state.setLanguage);

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
          {t("settings.generalTitle")}
        </h1>
        <p className="text-ui-sm text-muted-foreground">
          {t("settings.generalDescription")}
        </p>
      </div>

      <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-ui-base font-medium text-foreground">
              {t("settings.languageLabel")}
            </span>
            <span className="text-ui-sm text-muted-foreground">
              {t("settings.languageHint")}
            </span>
          </div>

          <SettingsSelectDropdown
            ariaLabel={t("settings.languageLabel")}
            value={settings.language}
            options={LANGUAGE_OPTIONS}
            onSelect={(next) => void setLanguage(next)}
          />
        </div>

        <TerminalShellSettingRow />
      </div>
    </>
  );
}

// Right-hand settings canvas rendering the currently selected section with ZCode proportions and dropdown controls.
export function SettingsView() {
  const { t } = useTranslation();
  const section = useShellStore((state) => state.settingsSection);
  const settings = useShellStore((state) => state.settings);
  const hostInfo = useShellStore((state) => state.hostInfo);
  const setTheme = useShellStore((state) => state.setTheme);
  const openLogDir = useShellStore((state) => state.openLogDir);
  const setDiagnosticBundleOpen = useShellStore(
    (state) => state.setDiagnosticBundleOpen,
  );
  const { anyProbing, recheckAll } = useProviderInstances();
  const [addInstanceOpen, setAddInstanceOpen] = useState(false);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-10 pt-4 pb-12">
      <div
        className={cn(
          "mx-auto flex w-full flex-col gap-6",
          section === "providers" ? "max-w-5xl" : "max-w-3xl",
        )}
      >
        {section === "general" && <GeneralSettingsSection />}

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

            <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
              <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
                <div className="flex flex-col gap-0.5">
                  <span className="text-ui-base font-medium text-foreground">
                    {t("settings.themeLabel")}
                  </span>
                  <span className="text-ui-sm text-muted-foreground">
                    {t("settings.themeHint")}
                  </span>
                </div>

                <SettingsSelectDropdown
                  ariaLabel={t("settings.themeLabel")}
                  value={settings.theme}
                  options={THEME_OPTIONS}
                  onSelect={(next) => void setTheme(next)}
                />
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
              <div className="flex items-center gap-2">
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
                <Button
                  type="button"
                  size="sm"
                  data-testid="settings-add-instance-button"
                  onClick={() => setAddInstanceOpen(true)}
                  className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
                >
                  <Plus data-icon="inline-start" />
                  {t("provider.addInstanceButton")}
                </Button>
              </div>
            </div>

            <ProviderSetupPanel
              addDialogOpen={addInstanceOpen}
              onAddDialogOpenChange={setAddInstanceOpen}
            />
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

            <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
              {APP_SHORTCUTS.map((spec) => (
                <div
                  key={spec.id}
                  className="flex items-center justify-between gap-4 px-5 py-3.5"
                >
                  <span className="text-ui-base text-foreground">
                    {t(spec.labelKey)}
                  </span>
                  <div className="flex items-center gap-1">
                    {formatShortcutKeys(spec, hostInfo.platform).map((key) => (
                      <Badge
                        key={key}
                        variant="secondary"
                        className="font-mono text-ui-xs"
                      >
                        {key}
                      </Badge>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {section === "archive" && (
          <ArchiveManagementSection headerSlot={<StorageQuotaCard />} />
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
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={!hostInfo.logDir}
                  onClick={() => void openLogDir()}
                  className="text-ui-control"
                >
                  <FolderOpen data-icon="inline-start" />
                  {t("settings.openLogDir")}
                </Button>
                <Button
                  type="button"
                  onClick={() => setDiagnosticBundleOpen(true)}
                  className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
                >
                  <FileArchive data-icon="inline-start" />
                  {t("settings.exportDiagnosticBundle")}
                </Button>
              </div>
            </div>

            <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
              <div className="flex items-center justify-between gap-4 px-5 py-4">
                <span className="text-ui-base text-muted-foreground">
                  {t("settings.versionLabel")}
                </span>
                <span className="font-mono text-ui-sm tabular-nums text-foreground">
                  v{hostInfo.version}
                </span>
              </div>
              <div className="flex flex-col gap-1 px-5 py-4">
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
