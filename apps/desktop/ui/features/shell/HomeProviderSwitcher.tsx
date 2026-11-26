/**
 * Renders the Home composer trailing provider switcher dropdown with live readiness status badges
 * and deterministic narrow-collapse attributes (`data-composer-collapse-priority="2"`).
 */
import { Check, ChevronDown, Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import type { CoreProviderId } from "@/features/providers/providerCatalog";
import { readinessBadgeSpec } from "@/features/providers/providerReadiness";
import type { CoreProviderState } from "@/features/providers/useCoreProviders";
import { cn } from "@/lib/utils";

export interface HomeProviderSwitcherProps {
  providers: readonly CoreProviderState[];
  activeProvider: CoreProviderState;
  activeShortName: string;
  onSelectProvider: (providerId: CoreProviderId) => void;
  onManageProviders: (providerId: CoreProviderId) => void;
}

// Renders the multi-provider switcher trigger and menu for the Home composer toolbar.
export function HomeProviderSwitcher({
  providers,
  activeProvider,
  activeShortName,
  onSelectProvider,
  onManageProviders,
}: HomeProviderSwitcherProps) {
  const { t } = useTranslation();
  const activeBadge = readinessBadgeSpec(activeProvider.readiness.kind);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            data-testid="home-provider-switcher"
            data-composer-collapse-priority="2"
            data-composer-provider-control=""
            aria-label={`${t("home.switchProviderLabel")}: ${activeShortName}`}
            title={activeShortName}
            className="group/provider inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-ui-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[composer-compact=true]:w-7 data-[composer-compact=true]:justify-center data-[composer-compact=true]:gap-0 data-[composer-compact=true]:px-0"
          />
        }
      >
        {activeProvider.isProbing ? (
          <Spinner className="size-3 shrink-0" />
        ) : (
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              activeBadge.dotClass,
            )}
          />
        )}
        <span className="whitespace-nowrap text-foreground group-data-[composer-compact=true]/provider:hidden">
          {activeShortName}
        </span>
        {activeProvider.readiness.kind !== "ready" && (
          <span className="whitespace-nowrap text-ui-xs text-muted-foreground group-data-[composer-compact=true]/provider:hidden">
            · {t(activeBadge.labelKey)}
          </span>
        )}
        <ChevronDown className="size-3 shrink-0 text-subtle-foreground group-data-[composer-compact=true]/provider:hidden" />
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="end"
        side="top"
        sideOffset={6}
        className="w-60 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground"
      >
        {providers.map((entry) => {
          const entryBadge = readinessBadgeSpec(entry.readiness.kind);
          const isSelected = entry.meta.id === activeProvider.meta.id;
          return (
            <DropdownMenuItem
              key={entry.meta.id}
              onClick={() => onSelectProvider(entry.meta.id)}
              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-ui-control"
            >
              <div className="flex min-w-0 items-center gap-2">
                {entry.isProbing ? (
                  <Spinner className="size-3 shrink-0" />
                ) : (
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      entryBadge.dotClass,
                    )}
                  />
                )}
                <div className="flex min-w-0 flex-col">
                  <span className="truncate font-medium text-foreground">
                    {t(entry.meta.shortNameKey)}
                  </span>
                  <span className="truncate text-ui-xs text-muted-foreground">
                    {t(entryBadge.labelKey)}
                  </span>
                </div>
              </div>
              {isSelected && (
                <Check className="size-3.5 shrink-0 text-foreground" />
              )}
            </DropdownMenuItem>
          );
        })}

        <DropdownMenuSeparator className="my-1 bg-border-subtle" />

        <DropdownMenuItem
          onClick={() => onManageProviders(activeProvider.meta.id)}
          className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-ui-sm text-muted-foreground"
        >
          <Settings className="size-3.5" />
          <span>{t("home.manageProviders")}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
