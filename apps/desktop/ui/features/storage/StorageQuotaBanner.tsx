/**
 * Top-of-canvas storage quota notice banner for 85% warning and 100% read-only enforcement.
 * Warning is non-blocking and dismissible; Exceeded stays persistent with cleanup and export shortcuts.
 */

import type { Thread } from "@pamu/contracts";
import { AlertCircle, AlertTriangle, ArrowRight, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useShellStore } from "@/features/shell/shellStore";
import { cn } from "@/lib/utils";
import { computeStorageUsagePercent, formatStorageBytes } from "./storageUtils";
import { ThreadExportMenu } from "./ThreadExportMenu";
import { useStorageQuota } from "./useStorageQuota";

interface StorageQuotaBannerProps {
  activeThread: Thread | null;
}

// Displays a gentle 85% warning banner or persistent 100% read-only banner across the main workspace canvas.
export function StorageQuotaBanner({ activeThread }: StorageQuotaBannerProps) {
  const { t } = useTranslation();
  const activeView = useShellStore((state) => state.activeView);
  const settingsSection = useShellStore((state) => state.settingsSection);
  const openArchiveSettings = useShellStore(
    (state) => state.openArchiveSettings,
  );
  const { status } = useStorageQuota();
  const [warningDismissed, setWarningDismissed] = useState(false);

  const level = status?.level ?? "normal";

  // Reset warning dismissal whenever usage drops back to normal or escalates to exceeded.
  useEffect(() => {
    if (level !== "warning") {
      setWarningDismissed(false);
    }
  }, [level]);

  // Avoid duplicating the full StorageQuotaCard already visible on Settings -> Archive Management.
  if (activeView === "settings" && settingsSection === "archive") {
    return null;
  }
  if (!status || level === "normal") {
    return null;
  }
  if (level === "warning" && warningDismissed) {
    return null;
  }

  const isExceeded = status.readOnly || level === "exceeded";
  const percent = computeStorageUsagePercent(status).toFixed(1);
  const used = formatStorageBytes(status.usedBytes);
  const limit = formatStorageBytes(status.limitBytes);

  return (
    <div
      data-testid="storage-quota-banner"
      data-quota-level={level}
      role={isExceeded ? "alert" : "status"}
      className="shrink-0 px-6 pt-2.5"
    >
      <div
        className={cn(
          "mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-2.5",
          isExceeded
            ? "border-destructive bg-destructive-surface text-destructive-surface-foreground"
            : "border-warning bg-warning-surface text-warning-surface-foreground",
        )}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          {isExceeded ? (
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
          ) : (
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          )}
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-ui-control font-semibold">
              {isExceeded
                ? t("storage.bannerExceededTitle")
                : t("storage.bannerWarningTitle", { percent })}
            </span>
            <span className="text-ui-sm">
              {isExceeded
                ? t("storage.bannerExceededDescription", { used, limit })
                : t("storage.bannerWarningDescription", { used, limit })}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {isExceeded && activeThread && (
            <ThreadExportMenu
              thread={activeThread}
              label={t("export.exportCurrentSession")}
              buttonVariant="outline"
              testId="quota-banner-export"
            />
          )}

          <Button
            type="button"
            data-testid="quota-banner-cleanup"
            size="sm"
            variant="secondary"
            onClick={openArchiveSettings}
            className="gap-1.5 text-ui-control"
          >
            <span>{t("storage.goToCleanupAction")}</span>
            <ArrowRight className="size-3.5" />
          </Button>

          {!isExceeded && (
            <Button
              type="button"
              data-testid="quota-banner-dismiss"
              variant="ghost"
              size="icon-xs"
              aria-label={t("errors.dismiss")}
              onClick={() => setWarningDismissed(true)}
              className="text-warning-surface-foreground hover:bg-surface-hover"
            >
              <X className="size-3.5" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
