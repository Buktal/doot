/**
 * High-risk confirmation dialog required before switching any session into `full_access` permission mode.
 * Focuses Cancel by default, blocks Enter-to-confirm, and requires an explicit risk checkbox acknowledgement.
 */
import { Checkbox } from "@base-ui/react/checkbox";
import { Check, ShieldAlert } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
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
import { useModalScope } from "@/state";

export interface FullAccessConfirmDialogProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

// Renders the Full Access risk confirmation dialog with Cancel focused, Enter disabled, and explicit checkbox gate.
export function FullAccessConfirmDialog({
  open,
  onCancel,
  onConfirm,
}: FullAccessConfirmDialogProps) {
  const { t } = useTranslation();
  useModalScope("permission-full-access", open);
  const checkboxId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);

  // Reset risk acknowledgement and move focus explicitly to Cancel whenever open toggles.
  useEffect(() => {
    setAcknowledged(false);
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      cancelButtonRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  // Blocks Enter from directly confirming Full Access; only Cancel may activate via Enter.
  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter") return;
    if (document.activeElement === cancelButtonRef.current) return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        initialFocus={cancelButtonRef}
        onKeyDown={handleDialogKeyDown}
        data-testid="full-access-confirm-dialog"
        className="sm:max-w-md border border-border bg-popover p-5 text-popover-foreground"
      >
        <DialogHeader className="gap-2.5">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-destructive-surface text-destructive">
              <ShieldAlert className="size-5" />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <DialogTitle className="text-ui-lg font-semibold text-foreground">
                {t("permission.fullAccessDialogTitle")}
              </DialogTitle>
              <DialogDescription className="text-ui-sm leading-relaxed text-muted-foreground">
                {t("permission.fullAccessDialogDescription")}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <ul className="space-y-1.5 rounded-xl border border-destructive bg-destructive-surface px-3.5 py-3 text-ui-sm text-destructive-surface-foreground">
          <li>• {t("permission.fullAccessRiskWrites")}</li>
          <li>• {t("permission.fullAccessRiskCommands")}</li>
          <li>• {t("permission.fullAccessRiskScope")}</li>
        </ul>

        <label
          htmlFor={checkboxId}
          className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border-subtle bg-surface px-3 py-2.5 text-ui-sm text-foreground select-none hover:bg-surface-hover"
        >
          <Checkbox.Root
            id={checkboxId}
            checked={acknowledged}
            onCheckedChange={(checked) => setAcknowledged(Boolean(checked))}
            data-testid="full-access-risk-checkbox"
            className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border border-input-border bg-input text-destructive-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-checked:border-destructive data-checked:bg-destructive"
          >
            <Checkbox.Indicator className="flex items-center justify-center">
              <Check className="size-3 stroke-[2.5]" />
            </Checkbox.Indicator>
          </Checkbox.Root>
          <span className="leading-snug">
            {t("permission.fullAccessAckCheckbox")}
          </span>
        </label>

        <DialogFooter className="-mx-5 -mb-5 mt-1 border-t border-border-subtle bg-panel px-5 py-3.5">
          <Button
            ref={cancelButtonRef}
            type="button"
            variant="outline"
            data-testid="full-access-cancel-button"
            onClick={onCancel}
            className="text-ui-control"
          >
            {t("permission.fullAccessCancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={!acknowledged}
            data-testid="full-access-confirm-button"
            onClick={() => {
              if (!acknowledged) return;
              onConfirm();
            }}
            className="text-ui-control"
          >
            {t("permission.fullAccessConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
