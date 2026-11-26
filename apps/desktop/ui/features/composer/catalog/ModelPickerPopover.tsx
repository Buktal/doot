/**
 * ZCode-style Model & Reasoning Effort Popover modeled on `zcode-composer-model-picker-dark.png`.
 * Built with `Popover` (never `DropdownMenu`) so the inline search filter and discrete effort slider
 * stay interactive, supports on-demand catalog fetching with explicit Refresh + error Retry, and
 * registers `Mod+M` (open/toggle) and `Mod+T` (cycle effort) with IME composition protection.
 */
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  CircleX,
  Cpu,
  RefreshCw,
  Search,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ModelInfo,
  ProviderCatalogSnapshot,
  ProviderSettings,
} from "@/agent/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { useShellStore } from "@/features/shell/shellStore";
import {
  formatShortcutKeys,
  getShortcutSpec,
  matchAppShortcut,
} from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import {
  effortLevelLabelKey,
  filterCatalogModels,
  findSelectedCatalogModel,
  getNextReasoningEffort,
  matchesDefaultModelOption,
  resolveEffectiveReasoningEffort,
} from "./modelCatalogUtils";
import { useProviderCatalog } from "./useProviderCatalog";

export interface ModelPickerContentProps {
  providerLabel: string;
  providerDotClass?: string;
  snapshot: ProviderCatalogSnapshot;
  isLoading: boolean;
  isRefreshing: boolean;
  modelId: string | null;
  reasoningEffort: string | null;
  effortShortcutLabel: string;
  onSelectModel: (
    nextModelId: string | null,
    nextEffort: string | null,
  ) => void;
  onSelectEffort: (nextEffort: string) => void;
  onRefresh: () => void;
  onOpenProviderSettings?: () => void;
}

// Renders the interactive popover interior: provider header, search box, model list, error banner, and effort slider.
export function ModelPickerContent({
  providerLabel,
  providerDotClass = "bg-success",
  snapshot,
  isLoading,
  isRefreshing,
  modelId,
  reasoningEffort,
  effortShortcutLabel,
  onSelectModel,
  onSelectEffort,
  onRefresh,
  onOpenProviderSettings,
}: ModelPickerContentProps) {
  const { t } = useTranslation();
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const defaultTitle = t("composer.modelPickerDefaultTitle");
  const filteredModels = useMemo(
    () => filterCatalogModels(snapshot.models, searchQuery),
    [searchQuery, snapshot.models],
  );
  const showDefaultOption = useMemo(
    () => matchesDefaultModelOption(searchQuery, defaultTitle),
    [defaultTitle, searchQuery],
  );

  const selectedModel = useMemo(
    () => findSelectedCatalogModel(snapshot.models, modelId),
    [modelId, snapshot.models],
  );
  const effortLevels = selectedModel?.effortLevels ?? [];
  const activeEffort = useMemo(
    () => resolveEffectiveReasoningEffort(selectedModel, reasoningEffort),
    [reasoningEffort, selectedModel],
  );
  const activeEffortIndex = activeEffort
    ? Math.max(0, effortLevels.indexOf(activeEffort))
    : 0;
  const activeEffortLabel = (() => {
    if (!activeEffort) return "—";
    const key = effortLevelLabelKey(activeEffort);
    return key ? t(key) : activeEffort;
  })();
  const sliderProgress =
    effortLevels.length > 1
      ? (activeEffortIndex / (effortLevels.length - 1)) * 100
      : 0;

  const busy = isLoading || isRefreshing;

  // Selects a model and normalizes its effective reasoning effort when switching models.
  const handleChooseModel = (candidate: ModelInfo | null) => {
    if (!candidate) {
      onSelectModel(null, null);
      return;
    }
    const resolvedEffort = resolveEffectiveReasoningEffort(
      candidate,
      reasoningEffort,
    );
    onSelectModel(candidate.id, resolvedEffort);
  };

  return (
    <div
      data-testid="model-picker-content"
      className="flex w-76 flex-col overflow-hidden"
    >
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
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" && !event.nativeEvent.isComposing) {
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
                setSearchQuery("");
                searchInputRef.current?.focus();
              }}
              className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-full p-0.5 text-subtle-foreground transition-colors hover:text-foreground"
            >
              <CircleX className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {snapshot.error && (
        <div
          data-testid="model-picker-error"
          className="mx-2 mb-1.5 flex items-start justify-between gap-2 rounded-lg border border-warning bg-warning-surface px-2.5 py-1.5 text-ui-xs text-warning-surface-foreground"
        >
          <div className="flex min-w-0 items-start gap-1.5">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <span className="min-w-0 break-words">
              {snapshot.error || t("composer.modelPickerErrorFallback")}
            </span>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="model-picker-retry"
            disabled={busy}
            onClick={onRefresh}
            className="shrink-0 border-warning bg-card text-ui-xs text-foreground hover:bg-surface-hover"
          >
            {t("composer.modelPickerRetry")}
          </Button>
        </div>
      )}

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
            onClick={() => handleChooseModel(null)}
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
            modelId !== null &&
            model.id.toLowerCase() === modelId.toLowerCase();
          return (
            <button
              key={model.id}
              type="button"
              role="option"
              aria-selected={isSelected}
              data-testid={`model-option-${model.id}`}
              onClick={() => handleChooseModel(model)}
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

        {isLoading && snapshot.models.length === 0 && (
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

      {effortLevels.length >= 2 && (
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
                className="doot-effort-slider-fill absolute inset-y-0 left-0 rounded-full transition-all"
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
              className="doot-effort-slider-range absolute inset-0 m-0 h-7 w-full cursor-pointer appearance-none bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
        </div>
      )}
    </div>
  );
}

export interface ModelPickerPopoverProps {
  providerSettings: ProviderSettings;
  providerLabel: string;
  providerDotClass?: string;
  workspacePath: string | null;
  modelId: string | null;
  reasoningEffort: string | null;
  disabled?: boolean;
  shortcutEnabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onChange: (next: {
    modelId: string | null;
    reasoningEffort: string | null;
  }) => void;
  onOpenProviderSettings?: () => void;
  onCatalogChange?: (snapshot: ProviderCatalogSnapshot) => void;
}

// Composer bottom-right model & reasoning effort Popover with on-demand catalog fetching and Mod+M / Mod+T shortcuts.
export function ModelPickerPopover({
  providerSettings,
  providerLabel,
  providerDotClass,
  workspacePath,
  modelId,
  reasoningEffort,
  disabled = false,
  shortcutEnabled = true,
  open: controlledOpen,
  onOpenChange,
  onChange,
  onOpenProviderSettings,
  onCatalogChange,
}: ModelPickerPopoverProps) {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = controlledOpen ?? internalOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setInternalOpen(next);
      }
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );

  // Strictly on demand: fetch catalog only when the popover opens or user clicks Refresh.
  const { snapshot, isLoading, isRefreshing, refresh } = useProviderCatalog({
    settings: providerSettings,
    workspacePath,
    enabled: isOpen,
  });

  useEffect(() => {
    onCatalogChange?.(snapshot);
  }, [onCatalogChange, snapshot]);

  const selectedModel = useMemo(
    () => findSelectedCatalogModel(snapshot.models, modelId),
    [modelId, snapshot.models],
  );
  const activeEffort = useMemo(
    () => resolveEffectiveReasoningEffort(selectedModel, reasoningEffort),
    [reasoningEffort, selectedModel],
  );
  const activeEffortLabel = useMemo(() => {
    if (!activeEffort) return null;
    const key = effortLevelLabelKey(activeEffort);
    return key ? t(key) : activeEffort;
  }, [activeEffort, t]);

  const effortShortcutLabel = useMemo(
    () =>
      formatShortcutKeys(
        getShortcutSpec("cycle-reasoning-effort"),
        platform,
      ).join(platform === "macos" ? "" : "+"),
    [platform],
  );

  // Registers Mod+M (toggle picker) and Mod+T (cycle reasoning effort) while honoring IME and open dialogs.
  useEffect(() => {
    if (!shortcutEnabled || disabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (document.querySelector('[data-slot="dialog-content"]')) return;
      const shortcut = matchAppShortcut(event, platform);
      if (shortcut === "open-model-picker") {
        event.preventDefault();
        setOpen(!isOpen);
        return;
      }
      if (shortcut === "cycle-reasoning-effort") {
        const nextEffort = getNextReasoningEffort(
          selectedModel,
          reasoningEffort,
        );
        if (!nextEffort) return;
        event.preventDefault();
        onChange({ modelId, reasoningEffort: nextEffort });
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    disabled,
    isOpen,
    modelId,
    onChange,
    platform,
    reasoningEffort,
    selectedModel,
    setOpen,
    shortcutEnabled,
  ]);

  const triggerLabel =
    selectedModel?.displayName ??
    modelId ??
    t("composer.modelPickerDefaultTrigger");

  const triggerTitle = activeEffortLabel
    ? `${triggerLabel} · ${activeEffortLabel}`
    : triggerLabel;

  return (
    <Popover open={isOpen} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={disabled}
        render={
          <button
            type="button"
            disabled={disabled}
            data-testid="model-picker-trigger"
            data-model-id={modelId ?? "default"}
            data-reasoning-effort={activeEffort ?? ""}
            data-composer-collapse-priority="3"
            data-composer-model-control=""
            aria-label={`${t("composer.modelPickerTriggerLabel")}: ${triggerTitle}`}
            title={triggerTitle}
            className="group/model inline-flex h-7 max-w-52 shrink-0 items-center gap-1.5 rounded-md px-2 text-ui-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 data-[composer-compact=true]:w-7 data-[composer-compact=true]:justify-center data-[composer-compact=true]:gap-0 data-[composer-compact=true]:px-0"
          />
        }
      >
        <Cpu
          aria-hidden="true"
          className="hidden size-3.5 shrink-0 text-foreground group-data-[composer-compact=true]/model:inline-block"
        />
        <span className="truncate font-medium text-foreground group-data-[composer-compact=true]/model:hidden">
          {triggerLabel}
        </span>
        {activeEffortLabel && (
          <span
            data-testid="model-picker-trigger-effort"
            data-composer-collapse-priority="1"
            className="shrink-0 whitespace-nowrap text-ui-xs text-muted-foreground data-[composer-compact=true]:hidden group-data-[composer-compact=true]/model:hidden"
          >
            {activeEffortLabel}
          </span>
        )}
        <ChevronDown className="size-3 shrink-0 text-subtle-foreground group-data-[composer-compact=true]/model:hidden" />
      </PopoverTrigger>

      <PopoverContent
        align="end"
        side="top"
        sideOffset={6}
        data-testid="model-picker-popover"
        className="w-auto rounded-xl border border-border bg-popover p-0 text-popover-foreground shadow-composer-soft"
      >
        <ModelPickerContent
          providerLabel={providerLabel}
          providerDotClass={providerDotClass}
          snapshot={snapshot}
          isLoading={isLoading}
          isRefreshing={isRefreshing}
          modelId={modelId}
          reasoningEffort={reasoningEffort}
          effortShortcutLabel={effortShortcutLabel}
          onSelectModel={(nextModelId, nextEffort) => {
            onChange({ modelId: nextModelId, reasoningEffort: nextEffort });
            setOpen(false);
          }}
          onSelectEffort={(nextEffort) => {
            onChange({ modelId, reasoningEffort: nextEffort });
          }}
          onRefresh={() => void refresh()}
          onOpenProviderSettings={
            onOpenProviderSettings
              ? () => {
                  setOpen(false);
                  onOpenProviderSettings();
                }
              : undefined
          }
        />
      </PopoverContent>
    </Popover>
  );
}
