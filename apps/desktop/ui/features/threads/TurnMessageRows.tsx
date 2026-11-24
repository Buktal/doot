/**
 * Renders individual user and assistant conversation rows, semantic-token search highlights, and CVA-styled turn lifecycle status badges.
 */
import { cva } from "class-variance-authority";
import { AlertCircle, Ban } from "lucide-react";
import { useTranslation } from "react-i18next";
import { isTurnStatusActive } from "@/agent/projection";
import type { TurnStatus } from "@/agent/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { splitTextByMatches, type TimelineSearchMatch } from "./timelineModel";

// Single CVA definition for non-completed turn status pills using DESIGN.md semantic tokens.
const turnStatusPillVariants = cva(
  "h-5 gap-1 rounded-md border px-1.5 text-ui-xs font-normal",
  {
    variants: {
      tone: {
        active:
          "border-border-subtle bg-info-surface text-info-surface-foreground",
        stopping:
          "border-border-subtle bg-warning-surface text-warning-surface-foreground",
        interrupted: "border-border-subtle bg-surface text-muted-foreground",
        failed:
          "border-destructive bg-destructive-surface text-destructive-surface-foreground",
      },
    },
  },
);

interface HighlightedTextProps {
  text: string;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
}

// Renders plain text with semantic-token search highlights for matched substrings.
function HighlightedText({
  text,
  matches,
  activeMatchIndex,
}: HighlightedTextProps) {
  const segments = splitTextByMatches(text, matches, activeMatchIndex);
  return (
    <>
      {segments.map((segment) =>
        segment.highlighted ? (
          <mark
            key={`m-${segment.start}`}
            className={cn(
              "rounded-sm px-0.5 text-foreground",
              segment.active
                ? "bg-find-highlight-active font-medium"
                : "bg-find-highlight",
            )}
          >
            {segment.text}
          </mark>
        ) : (
          <span key={`t-${segment.start}`}>{segment.text}</span>
        ),
      )}
    </>
  );
}

interface UserMessageRowProps {
  text: string;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
}

// Renders one right-aligned user prompt bubble styled with ZCode's calm neutral user-message surface.
export function UserMessageRow({
  text,
  matches,
  activeMatchIndex,
}: UserMessageRowProps) {
  return (
    <div className="flex justify-end">
      <div className="max-w-2xl rounded-2xl border border-border-subtle bg-message-user px-4 py-2.5 text-ui-reading whitespace-pre-wrap break-words text-message-user-foreground">
        <HighlightedText
          text={text}
          matches={matches}
          activeMatchIndex={activeMatchIndex}
        />
      </div>
    </div>
  );
}

interface AssistantMessageRowProps {
  providerLabel: string;
  text: string;
  status: TurnStatus;
  error: string | null;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
}

// Renders one assistant response row with live streaming state, plain-text body, and explicit terminal/error banners.
export function AssistantMessageRow({
  providerLabel,
  text,
  status,
  error,
  matches,
  activeMatchIndex,
}: AssistantMessageRowProps) {
  const { t } = useTranslation();
  const active = isTurnStatusActive(status);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="text-ui-xs font-medium text-muted-foreground">
          {providerLabel}
        </span>
        <TurnStatusPill status={status} />
      </div>

      {text.length > 0 ? (
        <div className="text-ui-reading whitespace-pre-wrap break-words text-foreground">
          <HighlightedText
            text={text}
            matches={matches}
            activeMatchIndex={activeMatchIndex}
          />
        </div>
      ) : active ? (
        <div className="flex items-center gap-2 text-ui-control text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>
            {status === "starting"
              ? t("thread.statusStartingHint")
              : t("thread.statusRunningHint")}
          </span>
        </div>
      ) : status === "completed" ? (
        <p className="text-ui-sm text-subtle-foreground">
          {t("thread.emptyResponse")}
        </p>
      ) : null}

      {status === "failed" && (
        <Alert
          variant="destructive"
          className="rounded-xl border-destructive bg-destructive-surface text-destructive-surface-foreground"
        >
          <AlertCircle className="size-4 shrink-0" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <AlertTitle className="text-ui-control font-semibold text-destructive-surface-foreground">
              {t("thread.turnFailedTitle")}
            </AlertTitle>
            <AlertDescription className="text-ui-sm whitespace-pre-wrap break-words text-destructive-surface-foreground">
              {error ?? t("thread.turnFailedFallback")}
            </AlertDescription>
          </div>
        </Alert>
      )}

      {status === "interrupted" && (
        <div className="inline-flex w-fit items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-2.5 py-1 text-ui-xs text-muted-foreground">
          <Ban className="size-3" />
          <span>{t("thread.turnInterruptedNotice")}</span>
        </div>
      )}
    </div>
  );
}

const TURN_STATUS_META: Record<
  Exclude<TurnStatus, "completed">,
  { tone: "active" | "stopping" | "interrupted" | "failed"; labelKey: string }
> = {
  starting: { tone: "active", labelKey: "thread.statusStarting" },
  running: { tone: "active", labelKey: "thread.statusRunning" },
  stopping: { tone: "stopping", labelKey: "thread.statusStopping" },
  interrupted: { tone: "interrupted", labelKey: "thread.statusInterrupted" },
  failed: { tone: "failed", labelKey: "thread.statusFailed" },
};

// Displays a compact CVA-styled semantic badge for active or non-completed turn lifecycle states.
function TurnStatusPill({ status }: { status: TurnStatus }) {
  const { t } = useTranslation();
  if (status === "completed") return null;

  const meta = TURN_STATUS_META[status];
  return (
    <Badge
      variant="secondary"
      className={turnStatusPillVariants({ tone: meta.tone })}
    >
      {isTurnStatusActive(status) && <Spinner className="size-2.5" />}
      <span>{t(meta.labelKey)}</span>
    </Badge>
  );
}
