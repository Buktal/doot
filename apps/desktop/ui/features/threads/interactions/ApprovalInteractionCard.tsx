/**
 * ZCode-inspired docked tool approval card displaying parsed target/impact details,
 * raw payload inspection, keyboard-accessible option rows, and verbatim option ID submission.
 */

import type {
  InteractionOption,
  InteractionReply,
  InteractionRequest,
} from "@pamu/contracts";
import { cva } from "class-variance-authority";
import {
  ChevronDown,
  ChevronRight,
  FilePenLine,
  Globe,
  Search,
  ShieldAlert,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import type { TranslationKey } from "@/lib/i18n";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import {
  type ApprovalImpactKind,
  classifyApprovalOptionTone,
  summarizeApprovalRequest,
} from "./interactionModel";

type ApprovalRequest = Extract<InteractionRequest, { kind: "approval" }>;

interface ApprovalInteractionCardProps {
  request: ApprovalRequest;
  queueCount: number;
  submitting: boolean;
  errorMessage: string | null;
  onRespond: (reply: InteractionReply) => void;
}

const impactBadgeVariants = cva(
  "h-5 gap-1 rounded-md border px-2 text-ui-xs font-medium",
  {
    variants: {
      impact: {
        command:
          "border-warning bg-warning-surface text-warning-surface-foreground",
        write:
          "border-warning bg-warning-surface text-warning-surface-foreground",
        network: "border-info bg-info-surface text-info-surface-foreground",
        read: "border-border-subtle bg-surface text-muted-foreground",
        tool: "border-border-subtle bg-surface text-muted-foreground",
      },
    },
    defaultVariants: {
      impact: "tool",
    },
  },
);

const optionRowVariants = cva(
  "flex w-full items-center gap-3 rounded-xl border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      tone: {
        approve:
          "border-border-subtle bg-card text-foreground hover:border-border-hover hover:bg-selected",
        deny: "border-border-subtle bg-card text-foreground hover:border-destructive hover:bg-destructive-surface hover:text-destructive-surface-foreground",
        neutral:
          "border-border-subtle bg-card text-foreground hover:border-border-hover hover:bg-surface-hover",
      },
      highlighted: {
        true: "border-border-hover bg-selected",
        false: "",
      },
    },
    defaultVariants: {
      tone: "neutral",
      highlighted: false,
    },
  },
);

const IMPACT_META: Record<
  ApprovalImpactKind,
  { labelKey: TranslationKey; icon: typeof Wrench }
> = {
  command: { labelKey: "thread.approvalImpactCommand", icon: Terminal },
  write: { labelKey: "thread.approvalImpactWrite", icon: FilePenLine },
  read: { labelKey: "thread.approvalImpactRead", icon: Search },
  network: { labelKey: "thread.approvalImpactNetwork", icon: Globe },
  tool: { labelKey: "thread.approvalImpactTool", icon: Wrench },
};

// Renders one pending approval request docked above the thread composer.
export function ApprovalInteractionCard({
  request,
  queueCount,
  submitting,
  errorMessage,
  onRespond,
}: ApprovalInteractionCardProps) {
  const { t } = useTranslation();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [showRawDetail, setShowRawDetail] = useState(false);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const summary = summarizeApprovalRequest(request.title, request.detail);
  const impactMeta = IMPACT_META[summary.impactKind];
  const ImpactIcon = impactMeta.icon;
  const boundedSelectedIndex =
    request.options.length === 0
      ? -1
      : Math.min(selectedIndex, request.options.length - 1);

  // Moves highlight and DOM focus together so pressing Enter always activates the highlighted option.
  const focusOptionAt = (nextIndex: number) => {
    setSelectedIndex(nextIndex);
    optionRefs.current[nextIndex]?.focus();
  };

  // Dispatches the exact provider option ID verbatim without rewriting or inferring values.
  const submitOption = (option: InteractionOption) => {
    if (submitting) return;
    onRespond({ type: "choose", optionId: option.id });
  };

  // Supports ArrowUp/ArrowDown/Escape navigation with synchronized DOM focus while yielding to IME composition.
  const handleCardKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event.nativeEvent) || submitting) return;
    if (event.key === "ArrowDown" && request.options.length > 0) {
      event.preventDefault();
      focusOptionAt((boundedSelectedIndex + 1) % request.options.length);
    } else if (event.key === "ArrowUp" && request.options.length > 0) {
      event.preventDefault();
      focusOptionAt(
        (boundedSelectedIndex - 1 + request.options.length) %
          request.options.length,
      );
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onRespond({ type: "dismiss" });
    }
  };

  return (
    <section
      aria-label={t("thread.approvalCardTitle")}
      onKeyDown={handleCardKeyDown}
      className="flex flex-col gap-3 rounded-2xl border border-border bg-panel p-3.5 shadow-composer-soft"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ShieldAlert className="size-4 shrink-0 text-warning" />
          <span className="text-ui-control font-semibold text-foreground">
            {t("thread.approvalCardTitle")}
          </span>
          <Badge
            variant="secondary"
            className="h-5 rounded-md border border-border-subtle bg-surface px-2 font-mono text-ui-xs font-medium text-foreground"
          >
            {summary.toolName}
          </Badge>
          <Badge
            variant="secondary"
            className={cn(impactBadgeVariants({ impact: summary.impactKind }))}
          >
            <ImpactIcon className="size-3 shrink-0" />
            <span>{t(impactMeta.labelKey)}</span>
          </Badge>
          {queueCount > 1 && (
            <Badge
              variant="secondary"
              className="h-5 rounded-md border border-border-subtle bg-surface px-2 text-ui-xs font-normal text-muted-foreground"
            >
              {t("thread.interactionQueueBadge", {
                current: 1,
                total: queueCount,
              })}
            </Badge>
          )}
        </div>

        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={submitting}
          onClick={() => onRespond({ type: "dismiss" })}
          className="gap-1 text-ui-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
        >
          <X className="size-3.5" />
          <span>{t("thread.approvalDismissAction")}</span>
        </Button>
      </div>

      {(summary.reason || summary.targetSummary || summary.rawDetail) && (
        <div className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-surface p-2.5">
          {summary.reason && (
            <div className="flex flex-col gap-0.5">
              <span className="text-ui-xs font-medium text-muted-foreground">
                {t("thread.approvalReasonLabel")}
              </span>
              <p className="text-ui-sm leading-relaxed text-foreground">
                {summary.reason}
              </p>
            </div>
          )}

          {summary.targetSummary && (
            <div className="flex flex-col gap-0.5">
              <span className="text-ui-xs font-medium text-muted-foreground">
                {t("thread.approvalTargetLabel")}
              </span>
              <code className="block overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-border-subtle bg-card px-2.5 py-1.5 font-mono text-ui-xs text-foreground">
                {summary.targetSummary}
              </code>
            </div>
          )}

          {summary.rawDetail && (
            <div className="flex flex-col gap-1.5">
              <button
                type="button"
                onClick={() => setShowRawDetail((value) => !value)}
                aria-expanded={showRawDetail}
                className="inline-flex w-fit items-center gap-1 text-ui-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                {showRawDetail ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5" />
                )}
                <span>
                  {showRawDetail
                    ? t("thread.approvalDetailsHide")
                    : t("thread.approvalDetailsShow")}
                </span>
              </button>
              {showRawDetail && (
                <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border-subtle bg-card p-2.5 font-mono text-ui-xs text-muted-foreground">
                  {summary.rawDetail}
                </pre>
              )}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        {request.options.map((option, index) => {
          const tone = classifyApprovalOptionTone(option);
          const highlighted = index === boundedSelectedIndex;
          return (
            <button
              key={option.id}
              ref={(node) => {
                optionRefs.current[index] = node;
              }}
              type="button"
              disabled={submitting}
              onFocus={() => setSelectedIndex(index)}
              onClick={() => submitOption(option)}
              className={cn(optionRowVariants({ tone, highlighted }))}
            >
              <span className="w-5 shrink-0 font-mono text-ui-xs font-medium text-muted-foreground">
                {index + 1}.
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-ui-control font-medium">
                  {option.label}
                </span>
                {option.description && (
                  <span className="text-ui-xs text-muted-foreground">
                    {option.description}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      {errorMessage && (
        <p
          role="alert"
          className="rounded-lg border border-destructive bg-destructive-surface px-2.5 py-1.5 text-ui-xs text-destructive-surface-foreground"
        >
          {errorMessage}
        </p>
      )}

      <div className="flex items-center justify-between gap-2 text-ui-xs text-muted-foreground">
        {submitting ? (
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <Spinner className="size-3" />
            <span>{t("thread.interactionSubmitting")}</span>
          </span>
        ) : (
          <span>{t("thread.approvalKeyboardHint")}</span>
        )}
      </div>
    </section>
  );
}
