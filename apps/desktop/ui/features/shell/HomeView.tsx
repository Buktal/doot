/**
 * Renders the centered ZCode-inspired home workbench canvas (modeled on zcode-home-dark.png).
 * Features a subtle brand watermark, time-of-day greeting, double-layered composer, and starter pills.
 */

import {
  ArrowUp,
  Bug,
  ChevronDown,
  FolderOpen,
  GitBranch,
  Layers,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { BrandWatermark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import { useShellStore } from "@/features/shell/shellStore";
import { isImeComposing } from "@/lib/shortcuts";

// Picks a natural time-of-day greeting translation key based on local wall-clock hour.
function greetingKeyForHour(hour: number): string {
  if (hour < 12) return "home.greetingMorning";
  if (hour < 18) return "home.greetingAfternoon";
  return "home.greetingEvening";
}

// Primary workspace home stage hosting the greeting, layered composer, and quick starter pills.
export function HomeView() {
  const { t } = useTranslation();
  const setActiveView = useShellStore((state) => state.setActiveView);
  const [draft, setDraft] = useState("");
  const [noticeVisible, setNoticeVisible] = useState(false);

  const hasDraft = draft.trim().length > 0;
  const greetingKey = greetingKeyForHour(new Date().getHours());

  // Surfaces a calm readiness notice until Provider onboarding and workspace binding land.
  const handleAttemptSend = () => {
    if (!hasDraft) return;
    setNoticeVisible(true);
  };

  // Handles Enter-to-send while yielding cleanly to active CJK IME composition.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleAttemptSend();
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 pb-14">
      <BrandWatermark className="absolute top-12 size-64" />

      <div className="relative z-10 flex w-full max-w-2xl flex-col items-center gap-7">
        <h1 className="text-center text-ui-xl font-semibold tracking-tight text-foreground">
          {t(greetingKey)}
        </h1>

        <div className="flex w-full flex-col rounded-2xl border border-border bg-composer-tray p-1.5 shadow-composer-soft transition-colors focus-within:border-border-hover">
          <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pt-1 pb-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setNoticeVisible(true)}
                className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-control text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <FolderOpen className="size-3.5 text-muted-foreground" />
                <span>{t("home.workspacePlaceholder")}</span>
                <ChevronDown className="size-3 text-subtle-foreground" />
              </button>
              <button
                type="button"
                onClick={() => setNoticeVisible(true)}
                className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-control text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <GitBranch className="size-3.5 text-subtle-foreground" />
                <span>{t("home.branchPlaceholder")}</span>
              </button>
            </div>

            {noticeVisible && (
              <span className="truncate text-ui-xs text-warning">
                {t("home.notReadyNotice")}
              </span>
            )}
          </div>

          <div className="flex flex-col rounded-xl border border-border-subtle bg-card">
            <textarea
              rows={3}
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                if (noticeVisible) setNoticeVisible(false);
              }}
              onKeyDown={handleKeyDown}
              placeholder={t("home.composerPlaceholder")}
              aria-label={t("home.composerLabel")}
              className="w-full resize-none bg-transparent px-3.5 pt-3 pb-2 text-ui-reading text-card-foreground placeholder:text-subtle-foreground focus:outline-none"
            />

            <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label={t("home.workspacePlaceholder")}
                  onClick={() => setNoticeVisible(true)}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Plus className="size-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setNoticeVisible(true)}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-sm text-warning transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ShieldCheck className="size-3.5" />
                  <span>{t("home.permissionReadOnly")}</span>
                  <ChevronDown className="size-3" />
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setNoticeVisible(true)}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Sparkles className="size-3.5 text-subtle-foreground" />
                  <span>{t("home.providerPlaceholder")}</span>
                  <ChevronDown className="size-3 text-subtle-foreground" />
                </button>

                <Button
                  type="button"
                  size="icon-sm"
                  aria-label={t("home.send")}
                  disabled={!hasDraft}
                  onClick={handleAttemptSend}
                  className="size-7 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                >
                  <ArrowUp />
                </Button>
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => {
              setDraft(t("home.pillFixBugPrompt"));
              setNoticeVisible(false);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Bug className="size-3.5" />
            <span>{t("home.pillFixBug")}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setDraft(t("home.pillReviewPrompt"));
              setNoticeVisible(false);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Sparkles className="size-3.5" />
            <span>{t("home.pillReview")}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setDraft(t("home.pillArchPrompt"));
              setNoticeVisible(false);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Layers className="size-3.5" />
            <span>{t("home.pillArch")}</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveView("settings")}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-ui-control text-muted-foreground transition-colors hover:border-border-hover hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <SlidersHorizontal className="size-3.5" />
            <span>{t("home.pillSettings")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
