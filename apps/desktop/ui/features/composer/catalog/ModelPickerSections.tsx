/**
 * Focused subcomponents backing `ModelPickerContent`: header bar, IME-safe search bar,
 * scrollable model option list, and discrete reasoning effort slider.
 */

import type { ModelInfo } from "@pamu/contracts";
import {
  AlertCircle,
  Check,
  ChevronRight,
  CircleX,
  RefreshCw,
  Search,
} from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

// Renders the model picker top bar showing provider status dot, label, refresh button, and settings link.
export function ModelPickerHeader({
  providerLabel,
  providerDotClass,
  busy,
  onRefresh,
  onOpenProviderSettings,
}: {
  providerLabel: string;
  providerDotClass: string;
  busy: boolean;
  onRefresh: () => void;
  onOpenProviderSettings?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-3 py-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <span
          className={cn("size-2 shrink-0 rounded-full", providerDotClass)}
        />
        <span className="truncate text-ui-base font-medium text-foreground">
          {providerLabel}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="model-picker-refresh"
          aria-label={t("composer.modelPickerRefresh")}
          title={t("composer.modelPickerRefresh")}
          disabled={busy}
          onClick={onRefresh}
          className="text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className={cn("size-3.5", busy && "animate-spin")} />
        </Button>
        {onOpenProviderSettings && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="model-picker-provider-settings"
            aria-label={t("composer.modelPickerManageProvider")}
            title={t("composer.modelPickerManageProvider")}
            onClick={onOpenProviderSettings}
            className="text-muted-foreground hover:text-foreground"
          >
            <ChevronRight className="size-3.5" />
          </Button>
        )}
      </div>
    </div>
  );
}

// Renders the model search filter input with full CJK IME guard (`isImeComposing`) on ArrowDown focus transfer.
export function ModelPickerSearchBar({
  searchQuery,
  searchInputRef,
  listRef,
  onSearchChange,
}: {
  searchQuery: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  onSearchChange: (next: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-2 px-3 pt-2.5 pb-1.5">
      <span className="shrink-0 text-ui-sm font-normal text-muted-foreground">
        {t("composer.modelPickerHeading")}
      </span>
      <div className="relative min-w-0 flex-1">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-subtle-foreground"
        />
        <Input
          ref={searchInputRef}
          type="text"
          role="searchbox"
          value={searchQuery}
          data-testid="model-picker-search"
          aria-label={t("composer.modelPickerSearchPlaceholder")}
          placeholder={t("composer.modelPickerSearchPlaceholder")}
          onChange={(event) => onSearchChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "ArrowDown" &&
              !isImeComposing(event.nativeEvent)
            ) {
              event.preventDefault();
              listRef.current
                ?.querySelector<HTMLElement>('[role="option"]')
                ?.focus();
            }
          }}
          className="h-7 rounded-lg border-transparent bg-surface pr-7 pl-7 text-ui-sm text-foreground placeholder:text-subtle-foreground focus-visible:border-input-border focus-visible:bg-input"
        />
        {searchQuery && (
          <button
            type="button"
            data-testid="model-picker-search-clear"
            aria-label={t("composer.modelPickerClearSearch")}
            onClick={() => {
              onSearchChange("");
              searchInputRef.current?.focus();
            }}
            className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-full p-0.5 text-subtle-foreground transition-colors hover:text-foreground"
          >
            <CircleX className="size-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}

// Renders a warning banner with Retry CTA whenever a provider catalog refresh failed.
export function ModelPickerErrorBanner({
  error,
  busy,
  onRetry,
}: {
  error: string;
  busy: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="model-picker-error"
      className="mx-2 mb-1.5 flex items-start justify-between gap-2 rounded-lg border border-warning bg-warning-surface px-2.5 py-1.5 text-ui-xs text-warning-surface-foreground"
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <span className="min-w-0 break-words">
          {error || t("composer.modelPickerErrorFallback")}
        </span>
      </div>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-testid="model-picker-retry"
        disabled={busy}
        onClick={onRetry}
        className="shrink-0 border-warning bg-card text-ui-xs text-foreground hover:bg-surface-hover"
      >
        {t("composer.modelPickerRetry")}
      </Button>
    </div>
  );
}

// Renders the scrollable listbox containing the Default option, filtered catalog models, and loading/empty states.
export function ModelOptionList({
  listRef,
  defaultTitle,
  showDefaultOption,
  filteredModels,
  totalModelCount,
  modelId,
  isLoading,
  onChooseModel,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  defaultTitle: string;
  showDefaultOption: boolean;
  filteredModels: readonly ModelInfo[];
  totalModelCount: number;
  modelId: string | null;
  isLoading: boolean;
  onChooseModel: (candidate: ModelInfo | null) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label={t("composer.modelPickerHeading")}
      data-testid="model-picker-list"
      className="max-h-56 overflow-y-auto px-1.5 pb-1.5"
    >
      {showDefaultOption && (
        <button
          type="button"
          role="option"
          aria-selected={modelId === null}
          data-testid="model-option-default"
          onClick={() => onChooseModel(null)}
          className={cn(
            "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            modelId === null
              ? "bg-selected text-foreground"
              : "text-popover-foreground hover:bg-surface-hover",
          )}
        >
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-ui-control font-medium text-foreground">
              {defaultTitle}
            </span>
            <span className="truncate text-ui-xs text-muted-foreground">
              {t("composer.modelPickerDefaultDescription")}
            </span>
          </div>
          {modelId === null && (
            <Check className="size-3.5 shrink-0 text-foreground" />
          )}
        </button>
      )}

      {filteredModels.map((model) => {
        const isSelected =
          modelId !== null && model.id.toLowerCase() === modelId.toLowerCase();
        return (
          <button
            key={model.id}
            type="button"
            role="option"
            aria-selected={isSelected}
            data-testid={`model-option-${model.id}`}
            onClick={() => onChooseModel(model)}
            className={cn(
              "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              isSelected
                ? "bg-selected text-foreground"
                : "text-popover-foreground hover:bg-surface-hover",
            )}
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-ui-control font-medium text-foreground">
                  {model.displayName}
                </span>
                {model.supportsVision && (
                  <span
                    data-testid="model-vision-badge"
                    className="shrink-0 rounded-full border border-border bg-surface px-1.5 py-0.5 text-ui-xs leading-none text-muted-foreground"
                  >
                    {t("composer.modelPickerVisionBadge")}
                  </span>
                )}
              </div>
              {model.description && (
                <span className="truncate text-ui-xs text-muted-foreground">
                  {model.description}
                </span>
              )}
            </div>
            {isSelected && (
              <Check className="size-3.5 shrink-0 text-foreground" />
            )}
          </button>
        );
      })}

      {isLoading && totalModelCount === 0 && (
        <div
          data-testid="model-picker-loading"
          className="flex items-center gap-2 px-2.5 py-2 text-ui-sm text-muted-foreground"
        >
          <Spinner className="size-3.5" />
          <span>{t("composer.modelPickerLoading")}</span>
        </div>
      )}

      {!showDefaultOption && filteredModels.length === 0 && !isLoading && (
        <div
          data-testid="model-picker-empty"
          className="px-2.5 py-3 text-ui-sm text-subtle-foreground"
        >
          {t("composer.modelPickerEmptySearch")}
        </div>
      )}
    </div>
  );
}

// Renders the discrete reasoning effort slider section when the active model exposes >= 2 effort levels.
export function ReasoningEffortSlider({
  effortLevels,
  activeEffort,
  activeEffortIndex,
  activeEffortLabel,
  effortShortcutLabel,
  onSelectEffort,
}: {
  effortLevels: readonly string[];
  activeEffort: string | null;
  activeEffortIndex: number;
  activeEffortLabel: string;
  effortShortcutLabel: string;
  onSelectEffort: (nextEffort: string) => void;
}) {
  const { t } = useTranslation();
  const sliderProgress =
    effortLevels.length > 1
      ? (activeEffortIndex / (effortLevels.length - 1)) * 100
      : 0;

  return (
    <div
      data-testid="reasoning-effort-section"
      className="border-t border-border-subtle px-3 py-2.5"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-ui-sm text-muted-foreground">
            {t("composer.effortHeading")}
          </span>
          <span
            data-testid="reasoning-effort-active-label"
            className="text-ui-control font-medium text-foreground"
          >
            {activeEffortLabel}
          </span>
        </div>
        <kbd
          data-testid="reasoning-effort-shortcut"
          className="shrink-0 rounded-md border border-border-subtle bg-surface px-1.5 py-0.5 font-mono text-ui-xs text-muted-foreground"
        >
          {effortShortcutLabel}
        </kbd>
      </div>

      <div className="relative flex h-7 w-full items-center">
        <div
          aria-hidden="true"
          className="pointer-events-none relative h-5 w-full overflow-hidden rounded-full border border-border bg-surface"
        >
          <div
            data-testid="reasoning-effort-fill"
            className="pamu-effort-slider-fill absolute inset-y-0 left-0 rounded-full transition-all"
            style={{
              width: `calc(12px + (100% - 24px) * ${sliderProgress / 100})`,
            }}
          />
          <div className="absolute inset-x-3 inset-y-0 flex items-center justify-between">
            {effortLevels.map((level, index) => (
              <span
                key={level}
                className={cn(
                  "size-1 rounded-full",
                  index <= activeEffortIndex
                    ? "bg-primary-foreground"
                    : "bg-subtle-foreground",
                )}
              />
            ))}
          </div>
        </div>
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 size-6 -translate-y-1/2 rounded-full border border-border bg-card shadow-composer-soft transition-all"
          style={{
            left: `calc((100% - 24px) * ${sliderProgress / 100})`,
          }}
        />
        <input
          type="range"
          min={0}
          max={effortLevels.length - 1}
          step={1}
          value={activeEffortIndex}
          aria-label={t("composer.effortHeading")}
          aria-valuetext={activeEffortLabel}
          data-testid="reasoning-effort-slider"
          onChange={(event) => {
            const nextLevel = effortLevels[Number(event.target.value)];
            if (nextLevel && nextLevel !== activeEffort) {
              onSelectEffort(nextLevel);
            }
          }}
          className="pamu-effort-slider-range absolute inset-0 m-0 h-7 w-full cursor-pointer appearance-none bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </div>
    </div>
  );
}
