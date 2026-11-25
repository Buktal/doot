/**
 * Renders individual user and assistant conversation rows, semantic-token search highlights, and CVA-styled turn lifecycle status badges.
 */
import { AlertCircle, Ban } from "lucide-react";
import { useTranslation } from "react-i18next";
import { isTurnStatusActive } from "@/agent/projection";
import type { TurnStatus } from "@/agent/types";
import { MarkdownContent } from "@/components/markdown/MarkdownContent";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { interruptedReasonKey } from "./recoveryModel";
import { splitTextByMatches, type TimelineSearchMatch } from "./timelineModel";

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

// Renders one right-aligned user prompt bubble styled with ZCode's calm borderless neutral surface.
export function UserMessageRow({
  text,
  matches,
  activeMatchIndex,
}: UserMessageRowProps) {
  return (
    <div className="flex justify-end">
      <div className="max-w-2xl rounded-2xl bg-message-user px-4 py-2.5 text-ui-reading whitespace-pre-wrap break-words text-message-user-foreground">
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
  text: string;
  status: TurnStatus;
  error: string | null;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
}

// Renders one assistant response row with quiet ZCode prose, subtle inline working indicator, and terminal banners.
export function AssistantMessageRow({
  text,
  status,
  error,
  matches,
  activeMatchIndex,
}: AssistantMessageRowProps) {
  const { t } = useTranslation();
  const active = isTurnStatusActive(status);
  const reasonKey = interruptedReasonKey(error);
  const interruptedNotice = reasonKey
    ? t(reasonKey)
    : (error ?? t("thread.turnInterruptedNotice"));
  const activeHint =
    status === "stopping"
      ? t("thread.stoppingTurnNotice")
      : status === "starting"
        ? t("thread.statusStartingHint")
        : t("thread.statusRunningHint");

  const hasActiveMatch = matches.some(
    (match) => match.matchIndex === activeMatchIndex,
  );
  const hasAnyMatch = matches.length > 0;

  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-lg transition-colors",
        hasActiveMatch
          ? "ring-1 ring-ring"
          : hasAnyMatch && "ring-1 ring-border-hover",
      )}
    >
      {text.length > 0 ? (
        <MarkdownContent content={text} streaming={active} />
      ) : status === "completed" ? (
        <p className="text-ui-sm text-subtle-foreground">
          {t("thread.emptyResponse")}
        </p>
      ) : null}

      {active && (
        <div className="flex items-center gap-2 text-ui-sm text-muted-foreground">
          <Spinner className="size-3.5 shrink-0" />
          <span>{activeHint}</span>
        </div>
      )}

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
          <Ban className="size-3 shrink-0" />
          <span>{interruptedNotice}</span>
        </div>
      )}
    </div>
  );
}
