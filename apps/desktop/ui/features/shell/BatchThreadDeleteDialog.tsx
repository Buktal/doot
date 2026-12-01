/**
 * Confirmation modal presenting aggregated impact before permanently deleting a batch of archived threads.
 * Displays session counts, total local turn counts, and the Pamu local vs Provider native session boundary.
 */

import type { BatchThreadDeletePreview } from "@pamu/contracts";
import { Info, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { extractErrorMessage } from "@/lib/utils";
import { useModalScope } from "@/state";

export interface BatchDeleteTarget {
  title: string;
  threadIds: string[];
}

interface BatchThreadDeleteDialogProps {
  target: BatchDeleteTarget | null;
  onInspectImpact: (threadIds: string[]) => Promise<BatchThreadDeletePreview>;
  onConfirmDelete: (threadIds: string[]) => Promise<boolean>;
  onClose: () => void;
}

// Renders the aggregated impact confirmation dialog before permanently deleting multiple archived sessions.
export function BatchThreadDeleteDialog({
  target,
  onInspectImpact,
  onConfirmDelete,
  onClose,
}: BatchThreadDeleteDialogProps) {
  const { t } = useTranslation();
  useModalScope("batch-thread-delete-dialog", target !== null);
  const [preview, setPreview] = useState<BatchThreadDeletePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!target || target.threadIds.length === 0) {
      setPreview(null);
      setLoadingPreview(false);
      setPreviewError(null);
      setDeleting(false);
      return;
    }

    let cancelled = false;
    setLoadingPreview(true);
    setPreviewError(null);
    setPreview(null);

    void onInspectImpact(target.threadIds)
      .then((result) => {
        if (!cancelled) {
          setPreview(result);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setPreviewError(
            extractErrorMessage(error) ?? t("errors.previewDeleteFailed"),
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingPreview(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [onInspectImpact, t, target]);

  // Blocks closing the modal while batch hard deletion and space reclamation are running.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !deleting) {
      onClose();
    }
  };

  // Executes confirmed batch deletion and closes the dialog once complete.
  const handleConfirm = async () => {
    if (!target || deleting || loadingPreview) return;
    setDeleting(true);
    const ok = await onConfirmDelete(target.threadIds);
    setDeleting(false);
    if (ok) {
      onClose();
    }
  };

  const sessionCount = preview?.threadCount ?? target?.threadIds.length ?? 0;

  return (
    <Dialog open={target !== null} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={!deleting}
        className="rounded-2xl sm:max-w-md"
      >
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-destructive bg-destructive-surface text-destructive">
              <Trash2 className="size-4" />
            </div>
            <DialogTitle className="text-ui-xl font-semibold text-foreground">
              {t("batchDeleteDialog.title")}
            </DialogTitle>
          </div>
          <DialogDescription className="text-ui-sm text-muted-foreground">
            {t("batchDeleteDialog.description")}
          </DialogDescription>
        </DialogHeader>

        {target && (
          <div className="flex flex-col gap-3 py-1">
            <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-card px-3 py-2.5">
              <span className="text-ui-control font-medium text-card-foreground">
                {target.title}
              </span>

              {loadingPreview ? (
                <div className="flex items-center gap-2 text-ui-sm text-muted-foreground">
                  <Spinner className="size-3.5" />
                  <span>{t("deleteThreadDialog.loading")}</span>
                </div>
              ) : previewError ? (
                <p className="text-ui-sm text-destructive">{previewError}</p>
              ) : preview ? (
                <div className="flex flex-col gap-0.5 text-ui-sm text-muted-foreground">
                  <span>
                    {t("batchDeleteDialog.summaryCounts", {
                      threads: sessionCount,
                      turns: preview.totalLocalTurnCount,
                    })}
                  </span>
                </div>
              ) : null}
            </div>

            <div className="flex items-start gap-2.5 rounded-xl border border-border-subtle bg-surface px-3 py-2.5 text-muted-foreground">
              <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-ui-control font-medium text-foreground">
                  {t("deleteThreadDialog.nativeBoundaryTitle")}
                </span>
                <span className="text-ui-sm">
                  {t("deleteThreadDialog.localOnlyDescription")}
                </span>
              </div>
            </div>
          </div>
        )}

        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={deleting}
            onClick={onClose}
            className="text-ui-control"
          >
            {t("deleteThreadDialog.cancel")}
          </Button>
          <Button
            type="button"
            disabled={
              deleting ||
              loadingPreview ||
              previewError !== null ||
              sessionCount === 0
            }
            onClick={() => void handleConfirm()}
            className="bg-destructive text-ui-control text-destructive-foreground hover:bg-destructive-hover"
          >
            {deleting ? (
              <>
                <Spinner className="size-3.5" />
                <span>{t("deleteThreadDialog.deleting")}</span>
              </>
            ) : (
              <span>
                {t("batchDeleteDialog.confirm", { count: sessionCount })}
              </span>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
