/**
 * Renders the horizontal row of quick starter prompt pills beneath the Home workbench composer.
 */
import { Bug, Layers, SlidersHorizontal, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";

export interface HomeStarterChipsProps {
  onSelectPrompt: (prompt: string) => void;
  onOpenSettings: () => void;
}

// Renders quick-fill prompt starter chips and the Settings shortcut pill for HomeView.
export function HomeStarterChips({
  onSelectPrompt,
  onOpenSettings,
}: HomeStarterChipsProps) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      <button
        type="button"
        onClick={() => onSelectPrompt(t("home.pillFixBugPrompt"))}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Bug className="size-3.5" />
        <span>{t("home.pillFixBug")}</span>
      </button>

      <button
        type="button"
        onClick={() => onSelectPrompt(t("home.pillReviewPrompt"))}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Sparkles className="size-3.5" />
        <span>{t("home.pillReview")}</span>
      </button>

      <button
        type="button"
        onClick={() => onSelectPrompt(t("home.pillArchPrompt"))}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Layers className="size-3.5" />
        <span>{t("home.pillArch")}</span>
      </button>

      <button
        type="button"
        onClick={onOpenSettings}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <SlidersHorizontal className="size-3.5" />
        <span>{t("home.pillSettings")}</span>
      </button>
    </div>
  );
}
