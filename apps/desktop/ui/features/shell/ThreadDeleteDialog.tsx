/**
 * Confirmation modal presenting deletion impact before permanently removing a local thread.
 * Shows local turn counts, active-turn/pending-interaction stop warnings, and the Pamu local vs Provider native boundary.
 */

import type { Thread, ThreadDeletePreview } from "@pamu/contracts";
import { AlertTriangle, Info, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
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
import { providerDisplayLabel } from "@/features/workspaces/workspaceUtils";
import { extractErrorMessage } from "@/lib/utils";
import { useModalScope } from "@/state";

interface ThreadDeleteDialogProps {
  thread: Thread | null;
  onInspectImpact: (threadId: string) => Promise<ThreadDeletePreview>;
  onConfirmDelete: (thread: Thread) => Promise<boolean>;
  onClose: () => void;
}

// Renders the impact confirmation modal before permanently deleting a local session.
export function ThreadDeleteDialog({
  thread,
  onInspectImpact,
  onConfirmDelete,
  onClose,
}: ThreadDeleteDialogProps) {
  const { t } = useTranslation();
  useModalScope("thread-delete-dialog", thread !== null);
  const [preview, setPreview] = useState<ThreadDeletePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!thread) {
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

    void onInspectImpact(thread.id)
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
  }, [onInspectImpact, t, thread]);

  // Blocks closing the modal while hard deletion and subprocess reclamation are actively running.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !deleting) {
      onClose();
    }
  };

  // Executes confirmed deletion and closes the dialog once complete.
  const handleConfirm = async () => {
    if (!thread || deleting || loadingPreview) return;
    setDeleting(true);
    const ok = await onConfirmDelete(thread);
    setDeleting(false);
    if (ok) {
      onClose();
    }
  };

  const providerLabel = thread
    ? providerDisplayLabel(thread.provider.provider)
    : "";
  const sessionTitle =
    preview?.threadTitle ??
    thread?.title ??
    t("sidebar.newThreadFallbackTitle", { provider: providerLabel });

  const hasLiveWork =
    preview !== null &&
    (preview.hasActiveTurn || preview.pendingInteractionCount > 0);

  return (
    <Dialog open={thread !== null} onOpenChange={handleOpenChange}>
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
              {t("deleteThreadDialog.title")}
            </DialogTitle>
          </div>
          <DialogDescription className="text-ui-sm text-muted-foreground">
            {t("deleteThreadDialog.description")}
          </DialogDescription>
        </DialogHeader>

        {thread && (
          <div className="flex flex-col gap-3 py-1">
            <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-card px-3 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate text-ui-control font-medium text-card-foreground">
                  {sessionTitle}
                </span>
                <Badge
                  variant="secondary"
                  className="h-5 shrink-0 rounded-md px-1.5 text-ui-xs font-normal"
                >
                  {providerLabel}
                </Badge>
              </div>

              {loadingPreview ? (
                <div className="flex items-center gap-2 text-ui-sm text-muted-foreground">
                  <Spinner className="size-3.5" />
                  <span>{t("deleteThreadDialog.loading")}</span>
                </div>
              ) : previewError ? (
                <p className="text-ui-sm text-destructive">{previewError}</p>
              ) : preview ? (
                <p className="text-ui-sm text-muted-foreground">
                  {preview.localTurnCount > 0
                    ? t("deleteThreadDialog.localTurnsCount", {
                        count: preview.localTurnCount,
                      })
                    : t("deleteThreadDialog.localTurnsZero")}
                </p>
              ) : null}
            </div>

            {hasLiveWork && preview && (
              <div className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface px-3 py-2.5 text-warning-surface-foreground">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-ui-control font-medium">
                    {t("deleteThreadDialog.activeTurnTitle")}
                  </span>
                  <span className="text-ui-sm">
                    {t("deleteThreadDialog.activeTurnDescription")}
                  </span>
                  {preview.pendingInteractionCount > 0 && (
                    <span className="text-ui-sm">
                      {t("deleteThreadDialog.pendingInteractionsDescription", {
                        count: preview.pendingInteractionCount,
                      })}
                    </span>
                  )}
                </div>
              </div>
            )}

            <div className="flex items-start gap-2.5 rounded-xl border border-border-subtle bg-surface px-3 py-2.5 text-muted-foreground">
              <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-ui-control font-medium text-foreground">
                  {t("deleteThreadDialog.nativeBoundaryTitle")}
                </span>
                <span className="text-ui-sm">
                  {preview?.hasNativeSession
                    ? t("deleteThreadDialog.nativePreservedDescription", {
                        provider: providerLabel,
                      })
                    : t("deleteThreadDialog.localOnlyDescription")}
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
            disabled={deleting || loadingPreview || previewError !== null}
            onClick={() => void handleConfirm()}
            className="bg-destructive text-ui-control text-destructive-foreground hover:bg-destructive-hover"
          >
            {deleting ? (
              <>
                <Spinner className="size-3.5" />
                <span>{t("deleteThreadDialog.deleting")}</span>
              </>
            ) : (
              <span>{t("deleteThreadDialog.confirm")}</span>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
