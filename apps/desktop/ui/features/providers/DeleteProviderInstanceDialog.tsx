/**
 * Confirmation modal shown before deleting a custom Provider Instance.
 * Clearly communicates that stored secrets are removed while bound conversation history remains readable.
 */

import type { ProviderInstanceConfig } from "@pamu/contracts";
import { AlertTriangle } from "lucide-react";
import { useState } from "react";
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
import { useModalScope } from "@/state";

export interface DeleteProviderInstanceDialogProps {
  instance: ProviderInstanceConfig | null;
  onClose: () => void;
  onConfirm: (instanceId: string) => Promise<boolean>;
}

// Pure confirmation body for deleting one custom Provider Instance (exported for deterministic SSR testing).
export function DeleteProviderInstanceDialogBody({
  instance,
  deleting,
  onClose,
  onConfirm,
}: {
  instance: ProviderInstanceConfig;
  deleting: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="delete-provider-instance-body"
      className="flex flex-col gap-4"
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2 text-ui-lg font-semibold text-foreground">
          <AlertTriangle className="size-4 shrink-0 text-destructive" />
          <span>{t("provider.deleteInstanceTitle")}</span>
        </div>
        <p className="text-ui-sm text-muted-foreground">
          {t("provider.deleteInstanceDescription", {
            name: instance.displayName,
          })}
        </p>
      </div>

      <div className="rounded-lg border border-border-subtle bg-panel px-3.5 py-2.5 text-ui-xs text-muted-foreground">
        {t("provider.deleteInstanceHistoryPreserved")}
      </div>

      <DialogFooter className="mt-2 bg-surface">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={deleting}
          onClick={onClose}
          className="text-ui-control"
        >
          {t("deleteThreadDialog.cancel")}
        </Button>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          data-testid="delete-instance-confirm-button"
          disabled={deleting}
          onClick={onConfirm}
          className="text-ui-control"
        >
          {deleting && <Spinner data-icon="inline-start" />}
          {t("provider.deleteInstanceConfirm")}
        </Button>
      </DialogFooter>
    </div>
  );
}

// Renders a calm destructive confirmation dialog for removing one custom Provider Instance.
export function DeleteProviderInstanceDialog({
  instance,
  onClose,
  onConfirm,
}: DeleteProviderInstanceDialogProps) {
  const { t } = useTranslation();
  useModalScope("delete-provider-instance", instance !== null);
  const [deleting, setDeleting] = useState(false);

  const handleConfirm = async () => {
    if (!instance || deleting) return;
    setDeleting(true);
    try {
      const ok = await onConfirm(instance.id);
      if (ok) onClose();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Dialog
      open={instance !== null}
      onOpenChange={(open) => !open && onClose()}
    >
      <DialogContent
        data-testid="delete-provider-instance-dialog"
        className="rounded-2xl border border-border bg-popover p-5 text-popover-foreground sm:max-w-md"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{t("provider.deleteInstanceTitle")}</DialogTitle>
          <DialogDescription>
            {instance
              ? t("provider.deleteInstanceDescription", {
                  name: instance.displayName,
                })
              : ""}
          </DialogDescription>
        </DialogHeader>
        {instance && (
          <DeleteProviderInstanceDialogBody
            instance={instance}
            deleting={deleting}
            onClose={onClose}
            onConfirm={() => void handleConfirm()}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
