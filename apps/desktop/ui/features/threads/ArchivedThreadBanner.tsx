/**
 * Read-only top banner displayed when viewing an archived thread directly in ThreadView.
 * Provides quick Restore and Delete actions plus an optional export slot for Step 11 #31.
 */

import type { Thread } from "@pamu/contracts";
import { Archive, RotateCcw, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { formatArchiveTimestamp } from "@/features/settings/archiveUtils";

interface ArchivedThreadBannerProps {
  thread: Thread;
  locale: string;
  restoring: boolean;
  onRestore: () => void;
  onRequestDelete: () => void;
  /** Optional slot for additional actions (reserved for single-thread export in #31). */
  extraActions?: ReactNode;
}

// Displays the archived read-only notice bar with restore, optional export, and permanent delete triggers.
export function ArchivedThreadBanner({
  thread,
  locale,
  restoring,
  onRestore,
  onRequestDelete,
  extraActions,
}: ArchivedThreadBannerProps) {
  const { t } = useTranslation();

  return (
    <div data-testid="archived-thread-banner" className="shrink-0 px-6 pt-3">
      <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-panel px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-muted-foreground">
            <Archive className="size-3.5" />
          </div>
          <div className="flex min-w-0 flex-col">
            <span className="text-ui-control font-medium text-foreground">
              {t("archive.readOnlyBannerTitle")}
            </span>
            <span className="truncate text-ui-xs text-muted-foreground">
              {thread.archivedAt !== null
                ? t("archive.readOnlyBannerArchivedAt", {
                    time: formatArchiveTimestamp(thread.archivedAt, locale),
                  })
                : t("archive.readOnlyBannerSubtitle")}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            data-testid="archived-banner-restore"
            size="sm"
            variant="secondary"
            disabled={restoring}
            onClick={onRestore}
            className="gap-1.5 text-ui-control"
          >
            {restoring ? (
              <Spinner className="size-3.5" />
            ) : (
              <RotateCcw className="size-3.5" />
            )}
            <span>{t("archive.restoreAction")}</span>
          </Button>

          {extraActions}

          <Button
            type="button"
            data-testid="archived-banner-delete"
            size="sm"
            variant="ghost"
            disabled={restoring}
            onClick={onRequestDelete}
            className="gap-1.5 text-ui-control text-destructive hover:bg-destructive-surface hover:text-destructive-surface-foreground"
          >
            <Trash2 className="size-3.5" />
            <span>{t("sidebar.deleteThread")}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
