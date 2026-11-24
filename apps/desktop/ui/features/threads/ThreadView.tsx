/**
 * Renders the active thread workbench stage showing workspace context, provider/session bindings, missing-folder recovery, and the thread composer.
 * Preserves per-thread drafts in WebView memory (ADR 0003) and prepares cleanly for streaming turn execution.
 */
import {
  AlertTriangle,
  ArrowUp,
  Folder,
  FolderOpen,
  GitBranch,
  Link2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { Thread, Workspace } from "@/agent/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useShellStore } from "@/features/shell/shellStore";
import {
  providerDisplayLabel,
  truncatePathMiddle,
} from "@/features/workspaces/workspaceUtils";
import { isImeComposing } from "@/lib/shortcuts";

interface ThreadViewProps {
  thread: Thread;
  workspace: Workspace | null;
  onRelocateWorkspace: (workspaceId: string) => Promise<Workspace | null>;
}

// Displays one persisted thread's workspace, connection config, native session state, and in-memory draft composer.
export function ThreadView({
  thread,
  workspace,
  onRelocateWorkspace,
}: ThreadViewProps) {
  const { t } = useTranslation();
  const startNewTask = useShellStore((state) => state.startNewTask);
  const draft = useShellStore((state) => state.threadDrafts[thread.id] ?? "");
  const setThreadDraft = useShellStore((state) => state.setThreadDraft);
  const [sendNoticeVisible, setSendNoticeVisible] = useState(false);

  const providerLabel = providerDisplayLabel(thread.provider.provider);
  const workspaceName =
    workspace?.name ?? truncatePathMiddle(thread.workspace, 24);
  const workspaceMissing = workspace !== null && !workspace.available;
  const hasDraft = draft.trim().length > 0;

  // Surfaces a calm readiness notice until streaming turn execution lands in the next milestone.
  const handleAttemptSend = () => {
    if (!hasDraft) return;
    setSendNoticeVisible(true);
  };

  // Handles Enter submission while yielding cleanly to active CJK IME composition.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleAttemptSend();
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-6 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <h1 className="truncate text-ui-base font-semibold text-foreground">
            {thread.title ?? t("thread.untitled")}
          </h1>

          <Badge
            variant="secondary"
            className="h-5 gap-1 rounded-md border border-border-subtle bg-surface px-2 text-ui-xs font-normal text-muted-foreground"
          >
            <FolderOpen className="size-3 shrink-0" />
            <span className="max-w-44 truncate">{workspaceName}</span>
          </Badge>

          {workspace?.available &&
            workspace.isGitRepo &&
            workspace.gitBranch && (
              <Badge
                variant="secondary"
                className="h-5 gap-1 rounded-md border border-border-subtle bg-surface px-2 font-mono text-ui-xs font-normal text-muted-foreground"
              >
                <GitBranch className="size-3 shrink-0" />
                <span className="max-w-36 truncate">{workspace.gitBranch}</span>
              </Badge>
            )}

          {workspace?.available && !workspace.isGitRepo && (
            <Badge
              variant="secondary"
              className="h-5 gap-1 rounded-md border border-border-subtle bg-surface px-2 text-ui-xs font-normal text-muted-foreground"
            >
              <Folder className="size-3 shrink-0" />
              <span>{t("thread.repoTypePlain")}</span>
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Badge
            variant="secondary"
            className="h-5 rounded-md border border-border-subtle bg-surface px-2 text-ui-xs font-medium text-foreground"
          >
            {providerLabel}
          </Badge>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => startNewTask(workspace?.id ?? thread.workspaceId)}
            className="gap-1 text-ui-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          >
            <Plus className="size-3" />
            <span>{t("thread.backToHome")}</span>
          </Button>
        </div>
      </header>

      {workspaceMissing && workspace && (
        <div className="shrink-0 px-6 pt-4">
          <Alert className="flex items-start justify-between gap-3 rounded-xl border border-warning bg-warning-surface text-warning-surface-foreground">
            <div className="flex min-w-0 items-start gap-2.5">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
              <div className="flex min-w-0 flex-col gap-0.5">
                <AlertTitle className="text-ui-control font-semibold text-warning-surface-foreground">
                  {t("thread.workspaceMissingTitle")}
                </AlertTitle>
                <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                  {t("thread.workspaceMissingDescription", {
                    path: workspace.path,
                  })}
                </AlertDescription>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void onRelocateWorkspace(workspace.id)}
              className="shrink-0 gap-1.5 border-warning bg-card text-ui-sm text-foreground hover:bg-surface-hover"
            >
              <RefreshCw className="size-3.5" />
              <span>{t("thread.relocateAction")}</span>
            </Button>
          </Alert>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8">
        <div className="flex w-full max-w-2xl flex-col gap-4 rounded-2xl border border-border bg-panel p-5">
          <div className="flex flex-col gap-1">
            <h2 className="text-ui-lg font-semibold text-foreground">
              {t("thread.bindingHeading")}
            </h2>
            <p className="text-ui-sm text-muted-foreground">
              {t("thread.bindingSubtitle")}
            </p>
          </div>

          <div className="grid gap-3 rounded-xl border border-border-subtle bg-card p-4 text-ui-sm">
            <BindingRow
              icon={<FolderOpen className="size-3.5 text-muted-foreground" />}
              label={t("thread.workspaceLabel")}
              value={thread.workspace}
              mono
            />
            <BindingRow
              icon={<Terminal className="size-3.5 text-muted-foreground" />}
              label={t("thread.providerLabel")}
              value={providerLabel}
            />
            <BindingRow
              icon={<Terminal className="size-3.5 text-muted-foreground" />}
              label={t("thread.executableLabel")}
              value={
                thread.provider.executablePath ?? t("thread.executableAuto")
              }
              mono={thread.provider.executablePath !== null}
            />
            <BindingRow
              icon={<Link2 className="size-3.5 text-muted-foreground" />}
              label={t("thread.nativeSessionLabel")}
              value={thread.nativeSession ?? t("thread.nativeSessionPending")}
              mono={thread.nativeSession !== null}
            />
          </div>
        </div>
      </div>

      <div className="shrink-0 px-6 pb-5">
        <div className="mx-auto flex w-full max-w-2xl flex-col rounded-2xl border border-border bg-composer-tray p-1.5 shadow-composer-soft transition-colors focus-within:border-border-hover">
          {sendNoticeVisible && (
            <div className="px-3 pt-1 pb-1.5 text-ui-xs text-warning">
              {t("thread.turnSendingComingSoon")}
            </div>
          )}

          <div className="flex flex-col rounded-xl border border-border-subtle bg-card">
            <textarea
              rows={2}
              value={draft}
              onChange={(event) => {
                setThreadDraft(thread.id, event.target.value);
                if (sendNoticeVisible) setSendNoticeVisible(false);
              }}
              onKeyDown={handleKeyDown}
              placeholder={t("thread.composerPlaceholder", {
                provider: providerLabel,
              })}
              aria-label={t("home.composerLabel")}
              className="w-full resize-none bg-transparent px-3.5 pt-3 pb-2 text-ui-reading text-card-foreground placeholder:text-subtle-foreground focus:outline-none"
            />

            <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5">
              <div className="flex items-center gap-1.5 text-ui-sm text-warning">
                <ShieldCheck className="size-3.5" />
                <span>{t("home.permissionReadOnly")}</span>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-ui-xs text-muted-foreground">
                  {providerLabel}
                </span>
                <Button
                  type="button"
                  size="icon-sm"
                  aria-label={t("thread.sendDisabledLabel")}
                  disabled={!hasDraft || workspaceMissing}
                  onClick={handleAttemptSend}
                  className="size-7 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                >
                  <ArrowUp />
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

interface BindingRowProps {
  icon: React.ReactNode;
  label: string;
  value: string;
  mono?: boolean;
}

// Displays a single key-value row in the thread binding summary card.
function BindingRow({ icon, label, value, mono }: BindingRowProps) {
  return (
    <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <span className="inline-flex shrink-0 items-center gap-1.5 text-ui-sm text-muted-foreground">
        {icon}
        <span>{label}</span>
      </span>
      <span
        title={value}
        className={
          mono
            ? "truncate font-mono text-ui-sm text-card-foreground"
            : "truncate text-ui-sm font-medium text-card-foreground"
        }
      >
        {value}
      </span>
    </div>
  );
}
