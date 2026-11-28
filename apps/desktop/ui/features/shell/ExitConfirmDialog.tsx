/**
 * ZCode-styled desktop exit confirmation dialog showing active turns and pending approval/question requests.
 * Switches into a non-dismissible settling state once the user confirms bounded shutdown.
 */
import { AlertTriangle } from "lucide-react";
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
import { ExitPendingWorkSummary } from "@/features/shell/ExitPendingWorkSummary";
import { useLifecycleStore } from "@/features/shell/lifecycleStore";

// Modal guard presented before quitting while turns are streaming or waiting on user approval.
export function ExitConfirmDialog() {
  const { t } = useTranslation();
  const exitPrompt = useLifecycleStore((state) => state.exitPrompt);
  const exitSettling = useLifecycleStore((state) => state.exitSettling);
  const cancelExit = useLifecycleStore((state) => state.cancelExit);
  const confirmExit = useLifecycleStore((state) => state.confirmExit);

  const open = exitPrompt !== null;
  const activeTurns = exitPrompt?.activeTurns ?? [];
  const pendingInteractions = exitPrompt?.pendingInteractions ?? [];

  // Prevents dismissing the dialog while bounded shutdown is actively settling.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !exitSettling) {
      void cancelExit();
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={!exitSettling}
        className="rounded-2xl sm:max-w-lg"
      >
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-warning bg-warning-surface text-warning">
              {exitSettling ? (
                <Spinner className="size-4" />
              ) : (
                <AlertTriangle className="size-4" />
              )}
            </div>
            <DialogTitle className="text-ui-xl font-semibold text-foreground">
              {exitSettling ? t("exit.settlingTitle") : t("exit.confirmTitle")}
            </DialogTitle>
          </div>
          <DialogDescription className="text-ui-sm text-muted-foreground">
            {exitSettling
              ? t("exit.settlingDescription")
              : t("exit.confirmDescription")}
          </DialogDescription>
        </DialogHeader>

        {!exitSettling && (
          <div className="flex max-h-64 flex-col gap-3 overflow-y-auto py-1">
            <ExitPendingWorkSummary
              activeTurns={activeTurns}
              pendingInteractions={pendingInteractions}
            />
          </div>
        )}

        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={exitSettling}
            onClick={() => void cancelExit()}
            className="text-ui-control"
          >
            {t("exit.stayAction")}
          </Button>
          <Button
            type="button"
            disabled={exitSettling}
            onClick={() => void confirmExit()}
            className="bg-destructive text-ui-control text-destructive-foreground hover:bg-destructive-hover"
          >
            {exitSettling ? (
              <>
                <Spinner className="size-3.5" />
                <span>{t("exit.settlingButton")}</span>
              </>
            ) : (
              <span>{t("exit.confirmAction")}</span>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
