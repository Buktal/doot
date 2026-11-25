/**
 * ZCode-aligned local history storage quota card rendered at the top of Settings -> Archive Management.
 * Visualizes current SQLite usage against the 1 GiB budget, status badge, progress bar, and cleanup guidance.
 */
import { AlertTriangle, HardDrive, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { computeStorageUsagePercent, formatStorageBytes } from "./storageUtils";
import { useStorageQuota } from "./useStorageQuota";

// Displays real-time local SQLite history storage consumption and 1 GiB quota status inside Settings.
export function StorageQuotaCard() {
  const { t } = useTranslation();
  const { status, isLoading, isFetching, isError, refreshQuota } =
    useStorageQuota();

  const percent = status ? computeStorageUsagePercent(status) : 0;
  const level = status?.level ?? "normal";

  const statusBadgeClass =
    level === "exceeded"
      ? "border border-destructive bg-destructive-surface text-destructive-surface-foreground"
      : level === "warning"
        ? "border border-warning bg-warning-surface text-warning-surface-foreground"
        : "border border-border-subtle bg-surface text-muted-foreground";

  const statusLabel =
    level === "exceeded"
      ? t("storage.statusExceeded")
      : level === "warning"
        ? t("storage.statusWarning")
        : t("storage.statusNormal");

  const barFillClass =
    level === "exceeded"
      ? "bg-destructive"
      : level === "warning"
        ? "bg-warning"
        : "bg-primary";

  const guidanceText =
    level === "exceeded"
      ? t("storage.cardExceededHint")
      : level === "warning"
        ? t("storage.cardWarningHint")
        : t("storage.cardNormalHint");

  return (
    <section
      data-testid="storage-quota-card"
      data-quota-level={level}
      className="flex flex-col gap-3.5 rounded-xl border border-border-subtle bg-panel p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-lg",
              level === "exceeded"
                ? "bg-destructive-surface text-destructive-surface-foreground"
                : level === "warning"
                  ? "bg-warning-surface text-warning-surface-foreground"
                  : "bg-surface text-muted-foreground",
            )}
          >
            {level === "normal" ? (
              <HardDrive className="size-4" />
            ) : (
              <AlertTriangle className="size-4" />
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-ui-base font-medium text-foreground">
                {t("storage.cardTitle")}
              </h2>
              {status && (
                <Badge
                  data-testid="storage-quota-badge"
                  variant="secondary"
                  className={cn(
                    "h-5 rounded-md px-1.5 text-ui-xs font-medium",
                    statusBadgeClass,
                  )}
                >
                  {statusLabel}
                </Badge>
              )}
            </div>
            <p className="text-ui-sm text-muted-foreground">{guidanceText}</p>
          </div>
        </div>

        <Button
          type="button"
          data-testid="storage-quota-refresh"
          variant="ghost"
          size="icon-sm"
          disabled={isFetching}
          aria-label={t("storage.refreshAction")}
          onClick={() => void refreshQuota()}
          className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
        >
          {isFetching ? (
            <Spinner className="size-3.5" />
          ) : (
            <RefreshCw className="size-3.5" />
          )}
        </Button>
      </div>

      {isError ? (
        <div className="text-ui-sm text-destructive">
          {t("storage.loadFailed")}
        </div>
      ) : isLoading || !status ? (
        <div className="flex items-center gap-2 text-ui-sm text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>{t("storage.loading")}</span>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span
              data-testid="storage-quota-usage"
              className="font-mono text-ui-control tabular-nums text-foreground"
            >
              {t("storage.usageSummary", {
                used: formatStorageBytes(status.usedBytes),
                limit: formatStorageBytes(status.limitBytes),
              })}
            </span>
            <span className="font-mono text-ui-xs tabular-nums text-muted-foreground">
              {percent.toFixed(1)}%
            </span>
          </div>

          <div
            role="progressbar"
            data-testid="storage-quota-bar"
            aria-label={t("storage.cardTitle")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(percent)}
            className="h-2 w-full overflow-hidden rounded-full bg-surface"
          >
            <div
              className={cn("h-full rounded-full transition-all", barFillClass)}
              style={{
                width: `${Math.max(percent, status.usedBytes > 0 ? 2 : 0)}%`,
              }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs text-subtle-foreground">
            <span>
              {t("storage.warningThresholdMeta", {
                threshold: formatStorageBytes(status.warningBytes),
              })}
            </span>
            {status.reclaimableBytes > 0 && (
              <span className="font-mono tabular-nums">
                {t("storage.reclaimableMeta", {
                  amount: formatStorageBytes(status.reclaimableBytes),
                })}
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
