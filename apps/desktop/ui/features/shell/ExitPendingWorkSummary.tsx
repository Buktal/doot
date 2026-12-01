/**
 * Shared active-turn, pending-interaction, and unsaved-file summary list rendered inside both
 * `ExitConfirmDialog` and `UpdateStatusDialog` before guarded shutdown or installer handoff.
 */

import type {
  ActiveTurnSummary,
  PendingInteractionSummary,
  TurnStatus,
  UnsavedFileBufferSummary,
} from "@pamu/contracts";
import { cva } from "class-variance-authority";
import { ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { UnsavedFileList } from "@/features/workspace-pane/files/UnsavedFileList";
import { providerDisplayLabel } from "@/features/workspaces/workspaceUtils";
import type { TranslationKey } from "@/lib/i18n";

const exitStatusPillVariants = cva(
  "h-5 shrink-0 rounded-md border px-1.5 text-ui-xs font-normal",
  {
    variants: {
      tone: {
        active:
          "border-border-subtle bg-info-surface text-info-surface-foreground",
        stopping:
          "border-border-subtle bg-warning-surface text-warning-surface-foreground",
        pending:
          "border-warning bg-warning-surface text-warning-surface-foreground",
        alert:
          "border-destructive bg-destructive-surface text-destructive-surface-foreground",
      },
    },
  },
);

// Maps active turn statuses to localized exit-confirmation badge keys.
function exitTurnStatusKey(status: TurnStatus): TranslationKey {
  if (status === "queued") return "thread.statusQueued";
  if (status === "starting") return "thread.statusStarting";
  if (status === "stopping") return "thread.statusStopping";
  return "thread.statusRunning";
}

// Renders active turns, pending approvals/questions, and unsaved files shared by quit and update-restart guards.
export function ExitPendingWorkSummary({
  activeTurns,
  pendingInteractions,
  unsavedFiles = [],
}: {
  activeTurns: readonly ActiveTurnSummary[];
  pendingInteractions: readonly PendingInteractionSummary[];
  unsavedFiles?: readonly UnsavedFileBufferSummary[];
}) {
  const { t } = useTranslation();
  const hasRuntimeWork =
    activeTurns.length > 0 || pendingInteractions.length > 0;

  return (
    <>
      {activeTurns.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-ui-xs font-medium text-muted-foreground">
              {t("exit.activeTurnsHeading", { count: activeTurns.length })}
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
                    tone: turn.status === "stopping" ? "stopping" : "active",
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

      {hasRuntimeWork && unsavedFiles.length > 0 && <Separator />}

      {unsavedFiles.length > 0 && (
        <UnsavedFileList
          files={unsavedFiles}
          headingText={t("exit.unsavedFilesHeading", {
            count: unsavedFiles.length,
          })}
          statusKeys={{
            modified: "exit.unsavedStatusModified",
            conflict: "exit.unsavedStatusConflict",
            missing: "exit.unsavedStatusMissing",
          }}
          sectionTestId="exit-unsaved-files-section"
          getItemTestId={(file) =>
            `exit-unsaved-file-${file.workspaceId}-${file.relativePath}`
          }
          fallbackWorkspaceId
          className="flex flex-col gap-1.5"
        />
      )}
    </>
  );
}
