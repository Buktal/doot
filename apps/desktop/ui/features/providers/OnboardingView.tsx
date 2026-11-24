/**
 * Renders the first-launch Provider onboarding stage inside the floating rounded canvas.
 * Scans Codex, Claude Code, and Google Antigravity and lets users enter once any provider is usable.
 */
import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { BrandWatermark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import { useShellStore } from "@/features/shell/shellStore";
import { ProviderSetupPanel } from "./ProviderSetupPanel";
import type { CoreProviderId } from "./providerCatalog";
import { useCoreProviders } from "./useCoreProviders";

// Centered first-launch onboarding canvas for verifying local Coding Agent CLI readiness.
export function OnboardingView() {
  const { t } = useTranslation();
  const completeOnboarding = useShellStore((state) => state.completeOnboarding);
  const { anyCanEnterWorkbench, activeProviderId, readinessMap } =
    useCoreProviders();
  const [selectedId, setSelectedId] =
    useState<CoreProviderId>(activeProviderId);

  // Atomically persists the user's ready selection and dismisses onboarding in a single settings write.
  const handleEnterWorkbench = async () => {
    const chosen = readinessMap[selectedId].canEnterWorkbench
      ? selectedId
      : activeProviderId;
    await completeOnboarding(chosen);
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-8 pt-6 pb-12">
      <BrandWatermark className="pointer-events-none absolute top-8 size-56" />

      <div className="relative z-10 flex w-full max-w-2xl flex-col gap-6">
        <div className="flex flex-col gap-1.5 text-center">
          <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
            {t("onboarding.title")}
          </h1>
          <p className="text-ui-sm text-muted-foreground">
            {t("onboarding.description")}
          </p>
        </div>

        <ProviderSetupPanel
          compact
          selectedProvider={selectedId}
          onSelectProvider={setSelectedId}
        />

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <Button
            type="button"
            variant="ghost"
            onClick={() => void completeOnboarding()}
            className="text-ui-control text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          >
            {t("onboarding.skipForNow")}
          </Button>

          <Button
            type="button"
            disabled={!anyCanEnterWorkbench}
            onClick={() => void handleEnterWorkbench()}
            className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
          >
            <span>{t("onboarding.enterWorkbench")}</span>
            <ArrowRight data-icon="inline-end" />
          </Button>
        </div>
      </div>
    </div>
  );
}
