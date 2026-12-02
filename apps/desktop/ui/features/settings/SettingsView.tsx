/**
 * Renders the active ZCode-style settings section inside the floating main canvas.
 * Pairs with SettingsSidebar on the left (modeled on zcode-settings-general-dark.png and zcode-settings-appearance-dark.png).
 */

import type { LanguagePreference, ThemePreference } from "@pamu/contracts";
import {
  Check,
  ChevronDown,
  FileArchive,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Sun,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  FieldContent,
  FormField,
  FormFieldDescription,
  FormFieldTitle,
  ShortcutKbd,
} from "@/components/FormField";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { ProviderSetupPanel, useProviderInstances } from "@/features/providers";
import { StorageQuotaCard } from "@/features/storage";
import type { TranslationKey } from "@/i18n";
import { APP_SHORTCUTS, formatShortcutKeys } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import {
  type SettingsSection,
  useDialogStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import { AboutSettingsSection } from "./AboutSettingsSection";
import { ArchiveManagementSection } from "./ArchiveManagementSection";
import { TerminalShellSettingRow } from "./TerminalShellSettingRow";
import { WorktreesDirectorySettingRow } from "./WorktreesDirectorySettingRow";

interface SelectOption<T extends string> {
  value: T;
  labelKey: TranslationKey;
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
          <Button
            type="button"
            variant="outline"
            aria-label={ariaLabel}
            className="h-9 min-w-44 justify-between gap-2 bg-surface px-3 font-normal hover:border-border-hover"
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

      <AppDropdownMenuContent
        align="end"
        side="bottom"
        sideOffset={6}
        className="w-44 rounded-xl p-1.5"
      >
        <DropdownMenuGroup>
          {options.map((option) => {
            const OptionIcon = option.icon;
            return (
              <AppDropdownMenuItem
                key={option.value}
                onClick={() => onSelect(option.value)}
                className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2"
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
              </AppDropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}

// Renders the General settings section (interface language and default terminal shell).
export function GeneralSettingsSection() {
  const { t } = useTranslation();
  const settings = useSettingsStore((state) => state.settings);
  const setLanguage = useSettingsStore((state) => state.setLanguage);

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
        <FormField
          orientation="horizontal"
          className="flex-wrap items-center justify-between gap-4 px-5 py-4 has-[>[data-slot=field-content]]:items-center"
        >
          <FieldContent>
            <FormFieldTitle>{t("settings.languageLabel")}</FormFieldTitle>
            <FormFieldDescription>
              {t("settings.languageHint")}
            </FormFieldDescription>
          </FieldContent>

          <SettingsSelectDropdown
            ariaLabel={t("settings.languageLabel")}
            value={settings.language}
            options={LANGUAGE_OPTIONS}
            onSelect={(next) => void setLanguage(next)}
          />
        </FormField>

        <TerminalShellSettingRow />
        <WorktreesDirectorySettingRow />
      </div>
    </>
  );
}

// Right-hand settings canvas rendering the currently selected section with ZCode proportions and dropdown controls.
export function SettingsView({
  section: sectionOverride,
}: {
  section?: SettingsSection;
} = {}) {
  const { t } = useTranslation();
  const storeSection = useNavigationStore((state) => state.settingsSection);
  const section = sectionOverride ?? storeSection;
  const settings = useSettingsStore((state) => state.settings);
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const setDiagnosticBundleOpen = useDialogStore(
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
              <FormField
                orientation="horizontal"
                className="flex-wrap items-center justify-between gap-4 px-5 py-4 has-[>[data-slot=field-content]]:items-center"
              >
                <FieldContent>
                  <FormFieldTitle>{t("settings.themeLabel")}</FormFieldTitle>
                  <FormFieldDescription>
                    {t("settings.themeHint")}
                  </FormFieldDescription>
                </FieldContent>

                <SettingsSelectDropdown
                  ariaLabel={t("settings.themeLabel")}
                  value={settings.theme}
                  options={THEME_OPTIONS}
                  onSelect={(next) => void setTheme(next)}
                />
              </FormField>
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
                      <ShortcutKbd key={key}>{key}</ShortcutKbd>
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
          <AboutSettingsSection
            diagnosticActionsSlot={
              <Button
                type="button"
                size="sm"
                data-testid="about-export-diagnostic-bundle-button"
                onClick={() => setDiagnosticBundleOpen(true)}
              >
                <FileArchive data-icon="inline-start" />
                {t("settings.exportDiagnosticBundle")}
              </Button>
            }
          />
        )}
      </div>
    </div>
  );
}
