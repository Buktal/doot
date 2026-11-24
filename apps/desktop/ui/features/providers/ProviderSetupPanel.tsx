/**
 * Reusable ZCode-style multi-provider setup panel covering Codex, Claude Code, and Google Antigravity.
 * Pairs a 3-provider status switcher with a keyed ProviderDetailSection below.
 */
import { useTranslation } from "react-i18next";
import { Spinner } from "@/components/ui/spinner";
import { useShellStore } from "@/features/shell/shellStore";
import { cn } from "@/lib/utils";
import { ProviderDetailSection } from "./ProviderDetailSection";
import type { CoreProviderId } from "./providerCatalog";
import { readinessBadgeSpec } from "./providerReadiness";
import { type CoreProviderState, useCoreProviders } from "./useCoreProviders";

interface ProviderSetupPanelProps {
  compact?: boolean;
  selectedProvider?: CoreProviderId;
  onSelectProvider?: (id: CoreProviderId) => void;
}

// Compact top switcher card summarizing one core provider's live status.
function ProviderSelectorCard({
  entry,
  selected,
  onSelect,
}: {
  entry: CoreProviderState;
  selected: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const badge = readinessBadgeSpec(entry.readiness.kind);

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        "flex flex-col gap-2 rounded-xl border p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        selected
          ? "border-border-hover bg-selected"
          : "border-border-subtle bg-panel hover:border-border-hover hover:bg-surface-hover",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-ui-base font-medium text-foreground">
          {t(entry.meta.shortNameKey)}
        </span>
        <span className="shrink-0 rounded-md bg-surface px-1.5 py-0.5 text-ui-xs text-muted-foreground">
          {t(entry.meta.protocolTagKey)}
        </span>
      </div>

      <div className="flex items-center gap-1.5 text-ui-xs text-muted-foreground">
        {entry.isProbing ? (
          <Spinner className="size-3 shrink-0" />
        ) : (
          <span
            className={cn("size-1.5 shrink-0 rounded-full", badge.dotClass)}
          />
        )}
        <span className="truncate">{t(badge.labelKey)}</span>
      </div>
    </button>
  );
}

// Renders the 3-provider overview strip and full diagnostics/config detail for the selected provider.
export function ProviderSetupPanel({
  compact = false,
  selectedProvider,
  onSelectProvider,
}: ProviderSetupPanelProps) {
  const storeSelected = useShellStore(
    (state) => state.selectedSettingsProvider,
  );
  const setStoreSelected = useShellStore(
    (state) => state.setSelectedSettingsProvider,
  );
  const {
    providers,
    hostActionsAvailable,
    recheckProvider,
    saveCustomPath,
    resetToAutoDetect,
    browseExecutable,
    openDocs,
  } = useCoreProviders();

  const currentId = selectedProvider ?? storeSelected;
  const setCurrentId = onSelectProvider ?? setStoreSelected;
  const active =
    providers.find((entry) => entry.meta.id === currentId) ?? providers[0];

  return (
    <div className={cn("flex w-full flex-col", compact ? "gap-4" : "gap-5")}>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        {providers.map((entry) => (
          <ProviderSelectorCard
            key={entry.meta.id}
            entry={entry}
            selected={entry.meta.id === active.meta.id}
            onSelect={() => setCurrentId(entry.meta.id)}
          />
        ))}
      </div>

      <ProviderDetailSection
        key={active.meta.id}
        active={active}
        compact={compact}
        hostActionsAvailable={hostActionsAvailable}
        onRecheck={recheckProvider}
        onSavePath={saveCustomPath}
        onResetPath={resetToAutoDetect}
        onBrowse={browseExecutable}
        onOpenDocs={openDocs}
      />
    </div>
  );
}
