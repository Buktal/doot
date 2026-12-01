/**
 * ZCode-styled desktop exit confirmation dialog showing active turns, pending approval/question
 * requests, and unsaved workspace file buffers. Offers Save all & quit / Discard & quit / Return to editing
 * whenever unsaved buffers exist (including with zero active turns), and switches into a non-dismissible
 * settling state once bounded shutdown begins.
 */

import type { RuntimeExitSummary } from "@pamu/contracts";
import { AlertTriangle, Save } from "lucide-react";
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
import type { TranslationKey } from "@/lib/i18n";

export interface ExitConfirmDialogBodyProps {
  exitPrompt: RuntimeExitSummary | null;
  exitSettling: boolean;
  exitSaving: boolean;
  onCancelExit: () => void;
  onConfirmExit: () => void;
  onSaveAllAndExit: () => void;
  onDiscardUnsavedAndExit: () => void;
}

// Resolves localized title and description keys across active-work-only, unsaved-only, and combined exit prompts.
function resolveExitDialogCopyKeys(params: {
  exitSettling: boolean;
  hasActiveWork: boolean;
  hasUnsavedFiles: boolean;
}): { titleKey: TranslationKey; descriptionKey: TranslationKey } {
  if (params.exitSettling) {
    return {
      titleKey: "exit.settlingTitle",
      descriptionKey: "exit.settlingDescription",
    };
  }
  if (params.hasUnsavedFiles && !params.hasActiveWork) {
    return {
      titleKey: "exit.unsavedOnlyTitle",
      descriptionKey: "exit.unsavedOnlyDescription",
    };
  }
  if (params.hasUnsavedFiles && params.hasActiveWork) {
    return {
      titleKey: "exit.unsavedWithWorkTitle",
      descriptionKey: "exit.unsavedWithWorkDescription",
    };
  }
  return {
    titleKey: "exit.confirmTitle",
    descriptionKey: "exit.confirmDescription",
  };
}

// Pure dialog content tree shared between the mounted portal modal and static-markup tests.
export function ExitConfirmDialogBody({
  exitPrompt,
  exitSettling,
  exitSaving,
  onCancelExit,
  onConfirmExit,
  onSaveAllAndExit,
  onDiscardUnsavedAndExit,
}: ExitConfirmDialogBodyProps) {
  const { t } = useTranslation();
  const activeTurns = exitPrompt?.activeTurns ?? [];
  const pendingInteractions = exitPrompt?.pendingInteractions ?? [];
  const unsavedFiles = exitPrompt?.unsavedFiles ?? [];
  const hasActiveWork =
    activeTurns.length > 0 || pendingInteractions.length > 0;
  const hasUnsavedFiles = unsavedFiles.length > 0;
  const busy = exitSettling || exitSaving;

  const { titleKey, descriptionKey } = resolveExitDialogCopyKeys({
    exitSettling,
    hasActiveWork,
    hasUnsavedFiles,
  });

  return (
    <>
      <DialogHeader>
        <div className="flex items-center gap-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-warning bg-warning-surface text-warning">
            {busy ? (
              <Spinner className="size-4" />
            ) : (
              <AlertTriangle className="size-4" />
            )}
          </div>
          <DialogTitle className="text-ui-xl font-semibold text-foreground">
            {t(titleKey)}
          </DialogTitle>
        </div>
        <DialogDescription className="text-ui-sm text-muted-foreground">
          {t(descriptionKey)}
        </DialogDescription>
      </DialogHeader>

      {!exitSettling && (
        <div className="flex max-h-64 flex-col gap-3 overflow-y-auto py-1">
          <ExitPendingWorkSummary
            activeTurns={activeTurns}
            pendingInteractions={pendingInteractions}
            unsavedFiles={unsavedFiles}
          />
        </div>
      )}

      <DialogFooter className="flex-wrap gap-2">
        {hasUnsavedFiles ? (
          <>
            <Button
              type="button"
              variant="outline"
              data-testid="exit-unsaved-return-button"
              disabled={busy}
              onClick={onCancelExit}
              className="text-ui-control"
            >
              {t("exit.unsavedReturnAction")}
            </Button>
            <Button
              type="button"
              variant="outline"
              data-testid="exit-unsaved-discard-button"
              disabled={busy}
              onClick={onDiscardUnsavedAndExit}
              className="border-destructive bg-destructive-surface text-ui-control text-destructive-surface-foreground hover:bg-surface-hover"
            >
              {t("exit.unsavedDiscardAndExitAction")}
            </Button>
            <Button
              type="button"
              data-testid="exit-unsaved-save-button"
              disabled={busy}
              onClick={onSaveAllAndExit}
              className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
            >
              {exitSettling ? (
                <>
                  <Spinner className="size-3.5" />
                  <span>{t("exit.settlingButton")}</span>
                </>
              ) : exitSaving ? (
                <>
                  <Spinner className="size-3.5" />
                  <span>{t("exit.unsavedSavingButton")}</span>
                </>
              ) : (
                <>
                  <Save data-icon="inline-start" />
                  <span>{t("exit.unsavedSaveAndExitAction")}</span>
                </>
              )}
            </Button>
          </>
        ) : (
          <>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onCancelExit}
              className="text-ui-control"
            >
              {t("exit.stayAction")}
            </Button>
            <Button
              type="button"
              disabled={busy}
              onClick={onConfirmExit}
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
          </>
        )}
      </DialogFooter>
    </>
  );
}

// Modal guard presented before quitting while turns, approvals, or unsaved editor buffers remain open.
export function ExitConfirmDialog() {
  const exitPrompt = useLifecycleStore((state) => state.exitPrompt);
  const exitSettling = useLifecycleStore((state) => state.exitSettling);
  const exitSaving = useLifecycleStore((state) => state.exitSaving);
  const cancelExit = useLifecycleStore((state) => state.cancelExit);
  const confirmExit = useLifecycleStore((state) => state.confirmExit);
  const saveAllAndExit = useLifecycleStore((state) => state.saveAllAndExit);
  const discardUnsavedAndExit = useLifecycleStore(
    (state) => state.discardUnsavedAndExit,
  );

  const open = exitPrompt !== null;
  const locked = exitSettling || exitSaving;

  // Prevents dismissing the dialog while sequential file saving or bounded shutdown is actively running.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !locked) {
      void cancelExit();
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={!locked}
        className="rounded-2xl sm:max-w-lg"
      >
        <ExitConfirmDialogBody
          exitPrompt={exitPrompt}
          exitSettling={exitSettling}
          exitSaving={exitSaving}
          onCancelExit={() => void cancelExit()}
          onConfirmExit={() => void confirmExit()}
          onSaveAllAndExit={() => void saveAllAndExit()}
          onDiscardUnsavedAndExit={() => void discardUnsavedAndExit()}
        />
      </DialogContent>
    </Dialog>
  );
}
