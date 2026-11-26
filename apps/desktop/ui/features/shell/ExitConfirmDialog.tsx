/**
 * ZCode-styled desktop exit confirmation dialog showing active turns and pending approval/question requests.
 * Switches into a non-dismissible settling state once the user confirms bounded shutdown.
 */
import { cva } from "class-variance-authority";
import { AlertTriangle, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TurnStatus } from "@/agent/types";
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
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { useLifecycleStore } from "@/features/shell/lifecycleStore";
import { providerDisplayLabel } from "@/features/workspaces/workspaceUtils";

const exitStatusPillVariants = cva(
  "h-5 rounded-md border px-1.5 text-ui-xs font-normal",
  {
    variants: {
      tone: {
        active:
          "border-border-subtle bg-info-surface text-info-surface-foreground",
        stopping:
          "border-border-subtle bg-warning-surface text-warning-surface-foreground",
        pending:
          "border-warning bg-warning-surface text-warning-surface-foreground",
      },
    },
  },
);

// Maps active turn statuses to localized exit dialog labels.
function exitTurnStatusKey(status: TurnStatus): string {
  if (status === "queued") return "thread.statusQueued";
  if (status === "starting") return "thread.statusStarting";
  if (status === "stopping") return "thread.statusStopping";
  return "thread.statusRunning";
}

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
            {activeTurns.length > 0 && (
              <section className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-ui-xs font-medium text-muted-foreground">
                    {t("exit.activeTurnsHeading", {
                      count: activeTurns.length,
                    })}
                  </span>
                </div>
                <div className="flex flex-col gap-1.5">
                  {activeTurns.map((turn) => (
                    <div
                      key={turn.turnId}
                      className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
                    >
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="truncate text-ui-control font-medium text-card-foreground">
                          {turn.threadTitle ?? t("thread.untitled")}
                        </span>
                        <span className="text-ui-xs text-muted-foreground">
                          {providerDisplayLabel(turn.provider)}
                        </span>
                      </div>
                      <Badge
                        variant="secondary"
                        className={exitStatusPillVariants({
                          tone:
                            turn.status === "stopping" ? "stopping" : "active",
                        })}
                      >
                        {t(exitTurnStatusKey(turn.status))}
                      </Badge>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {activeTurns.length > 0 && pendingInteractions.length > 0 && (
              <Separator />
            )}

            {pendingInteractions.length > 0 && (
              <section className="flex flex-col gap-1.5">
                <div className="flex items-center gap-1.5">
                  <ShieldAlert className="size-3.5 text-warning" />
                  <span className="text-ui-xs font-medium text-muted-foreground">
                    {t("exit.pendingInteractionsHeading", {
                      count: pendingInteractions.length,
                    })}
                  </span>
                </div>
                <div className="flex flex-col gap-1.5">
                  {pendingInteractions.map((item) => (
                    <div
                      key={item.requestId}
                      className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
                    >
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="truncate text-ui-control font-medium text-card-foreground">
                          {item.summary || t("exit.pendingInteractionFallback")}
                        </span>
                        <span className="truncate text-ui-xs text-muted-foreground">
                          {item.threadTitle ?? t("thread.untitled")}
                        </span>
                      </div>
                      <Badge
                        variant="secondary"
                        className={exitStatusPillVariants({ tone: "pending" })}
                      >
                        {item.kind === "question"
                          ? t("exit.kindQuestion")
                          : t("exit.kindApproval")}
                      </Badge>
                    </div>
                  ))}
                </div>
              </section>
            )}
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
