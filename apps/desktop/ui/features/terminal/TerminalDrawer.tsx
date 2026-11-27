/**
 * ZCode-style bottom integrated terminal drawer hosting per-workspace stable tabs, live status strip,
 * inline concurrency-limit notices, empty-workspace / start-failure states, and `TerminalViewport`.
 */
import type { TFunction } from "i18next";
import {
  AlertCircle,
  ChevronDown,
  Eraser,
  FolderOpen,
  Plus,
  RotateCw,
  Square,
  SquareTerminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import {
  MAX_ACTIVE_TERMINALS_GLOBAL,
  MAX_TERMINALS_PER_WORKSPACE,
} from "@/agent/client";
import type { TerminalSessionInfo, Workspace } from "@/agent/types";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useShellStore } from "@/features/shell/shellStore";
import { cn } from "@/lib/utils";
import { TerminalViewport } from "./TerminalViewport";
import {
  formatShellDisplayName,
  getWorkspaceTerminalState,
  type TerminalInlineNotice,
  type TerminalStoreState,
  useTerminalStore,
} from "./terminalStore";
import type { TerminalConnectionState } from "./terminalViewportController";

export interface TerminalDrawerProps {
  workspace: Workspace | null;
  isResizing?: boolean;
  terminalStore?: UseBoundStore<StoreApi<TerminalStoreState>>;
}

// Resolves a semantic indicator dot class for a terminal session's lifecycle state.
function getStatusDotClass(
  session: TerminalSessionInfo,
  isReconnecting: boolean,
): string {
  if (isReconnecting || session.status === "starting") return "bg-info";
  if (session.status === "running") return "bg-success";
  if (session.status === "error") return "bg-destructive";
  if (session.exitCode !== null && session.exitCode !== 0) {
    return "bg-destructive";
  }
  if (session.exitSignal) return "bg-destructive";
  return "bg-muted-foreground";
}

// Formats the localized inline notice message for workspace limits, global limits, or action errors.
function formatNoticeText(notice: TerminalInlineNotice, t: TFunction): string {
  if (notice.kind === "workspaceLimit") {
    return t("terminal.workspaceLimitNotice", {
      limit: MAX_TERMINALS_PER_WORKSPACE,
    });
  }
  if (notice.kind === "globalLimit") {
    return t("terminal.globalLimitNotice", {
      limit: MAX_ACTIVE_TERMINALS_GLOBAL,
    });
  }
  return t("terminal.actionFailedNotice", { message: notice.message });
}

// Formats the compact real-time session status label rendered in the terminal header strip.
function formatSessionStatusLabel(
  session: TerminalSessionInfo,
  connectionState: TerminalConnectionState,
  t: TFunction,
): string {
  if (connectionState === "reconnecting") {
    return t("terminal.statusReconnecting");
  }
  if (session.status === "starting" || connectionState === "connecting") {
    return t("terminal.statusStarting");
  }
  if (session.status === "running") {
    return t("terminal.statusRunning");
  }
  if (session.status === "error") {
    return t("terminal.statusError");
  }
  if (session.exitCode !== null) {
    return t("terminal.statusExitedCode", { code: session.exitCode });
  }
  if (session.exitSignal) {
    return t("terminal.statusExitedSignal", { signal: session.exitSignal });
  }
  return t("terminal.statusExited");
}

// Formats the exited footer banner preserving exact exit code or termination signal.
function formatExitedBannerText(
  session: TerminalSessionInfo,
  t: TFunction,
): string {
  if (session.exitCode !== null) {
    return t("terminal.exitedBannerCode", { code: session.exitCode });
  }
  if (session.exitSignal) {
    return t("terminal.exitedBannerSignal", { signal: session.exitSignal });
  }
  return t("terminal.exitedBannerGeneric");
}

// Bottom integrated terminal drawer scoped to the active workspace without overlapping the right side pane.
export function TerminalDrawer({
  workspace,
  isResizing = false,
  terminalStore = useTerminalStore,
}: TerminalDrawerProps) {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const byWorkspace = terminalStore((state) => state.byWorkspace);
  const setDrawerOpen = terminalStore((state) => state.setDrawerOpen);
  const syncWorkspaceTerminals = terminalStore(
    (state) => state.syncWorkspaceTerminals,
  );
  const createTab = terminalStore((state) => state.createTab);
  const selectTab = terminalStore((state) => state.selectTab);
  const closeTab = terminalStore((state) => state.closeTab);
  const stopSession = terminalStore((state) => state.stopSession);
  const restartSession = terminalStore((state) => state.restartSession);
  const clearSession = terminalStore((state) => state.clearSession);
  const applySessionUpdate = terminalStore((state) => state.applySessionUpdate);
  const handleSessionClosed = terminalStore(
    (state) => state.handleSessionClosed,
  );
  const dismissNotice = terminalStore((state) => state.dismissNotice);

  const [connectionState, setConnectionState] =
    useState<TerminalConnectionState>("idle");
  const [attachError, setAttachError] = useState<string | null>(null);

  const workspaceId = workspace?.id ?? null;
  const slice = getWorkspaceTerminalState(byWorkspace, workspaceId);
  const activeSession =
    slice.tabs.find((tab) => tab.terminalId === slice.activeTerminalId) ??
    slice.tabs[0] ??
    null;

  // Read-only sync when switching workspaces while the drawer is open; never auto-spawns a PTY.
  useEffect(() => {
    if (!workspaceId) return;
    void syncWorkspaceTerminals(workspaceId);
  }, [syncWorkspaceTerminals, workspaceId]);

  const activeTerminalId = activeSession?.terminalId ?? null;

  // Reset per-viewport transient connection state only when switching to a different terminal tab.
  useEffect(() => {
    setConnectionState(activeTerminalId ? "connecting" : "idle");
    setAttachError(null);
  }, [activeTerminalId]);

  const handleConnectionStateChange = useCallback(
    (
      nextState: TerminalConnectionState,
      detail?: { droppedBytes?: number; errorMessage?: string },
    ) => {
      setConnectionState(nextState);
      setAttachError(
        nextState === "error" ? (detail?.errorMessage ?? null) : null,
      );
    },
    [],
  );

  const handleClosed = useCallback(
    (closedTerminalId: string) => {
      if (!workspaceId) return;
      handleSessionClosed(workspaceId, closedTerminalId);
    },
    [handleSessionClosed, workspaceId],
  );

  const handleClearActive = useCallback(() => {
    if (!workspaceId || !activeSession) return;
    void clearSession(workspaceId, activeSession.terminalId);
  }, [activeSession, clearSession, workspaceId]);

  const handleStopActive = useCallback(() => {
    if (!workspaceId || !activeSession) return;
    void stopSession(workspaceId, activeSession.terminalId);
  }, [activeSession, stopSession, workspaceId]);

  const handleRestartActive = useCallback(() => {
    if (!workspaceId || !activeSession) return;
    void restartSession(workspaceId, activeSession.terminalId);
  }, [activeSession, restartSession, workspaceId]);

  const handleCloseActive = useCallback(() => {
    if (!workspaceId || !activeSession) return;
    void closeTab(workspaceId, activeSession.terminalId);
  }, [activeSession, closeTab, workspaceId]);

  const isRunning =
    activeSession !== null &&
    (activeSession.status === "running" || activeSession.status === "starting");
  const isReconnecting = connectionState === "reconnecting";
  const isExited = activeSession?.status === "exited";
  const sessionError =
    activeSession?.status === "error"
      ? (activeSession.error ?? attachError)
      : attachError;

  return (
    <section
      data-testid="terminal-drawer"
      aria-label={t("terminal.drawerLabel")}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-border-subtle bg-terminal-background text-foreground"
    >
      <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-panel px-2.5 select-none">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          <div
            role="tablist"
            aria-label={t("terminal.tabListLabel")}
            className="flex min-w-0 items-center gap-1"
          >
            {slice.tabs.map((tab) => {
              const selected = activeSession?.terminalId === tab.terminalId;
              return (
                <div
                  key={tab.terminalId}
                  role="tab"
                  tabIndex={selected ? 0 : -1}
                  aria-selected={selected}
                  data-testid={`terminal-tab-${tab.terminalId}`}
                  onClick={() => {
                    if (workspaceId) selectTab(workspaceId, tab.terminalId);
                  }}
                  onKeyDown={(event) => {
                    if (
                      workspaceId &&
                      (event.key === "Enter" || event.key === " ")
                    ) {
                      event.preventDefault();
                      selectTab(workspaceId, tab.terminalId);
                    }
                  }}
                  className={cn(
                    "group flex h-7 max-w-44 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-ui-sm transition-colors",
                    selected
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      getStatusDotClass(tab, selected && isReconnecting),
                    )}
                  />
                  <span className="truncate">{tab.label}</span>
                  <button
                    type="button"
                    data-testid={`terminal-tab-close-${tab.terminalId}`}
                    aria-label={t("terminal.closeTab", { label: tab.label })}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (workspaceId) {
                        void closeTab(workspaceId, tab.terminalId);
                      }
                    }}
                    className="ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-subtle-foreground hover:bg-surface-hover hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              );
            })}
          </div>

          {workspace && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid="terminal-new-tab"
                    aria-label={t("terminal.newTab")}
                    disabled={slice.creating}
                    onClick={() => void createTab(workspace)}
                    className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  />
                }
              >
                {slice.creating ? (
                  <Spinner className="size-3" />
                ) : (
                  <Plus className="size-3.5" />
                )}
              </TooltipTrigger>
              <TooltipContent side="top">
                <span className="text-ui-sm">{t("terminal.newTab")}</span>
              </TooltipContent>
            </Tooltip>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {activeSession && (
            <>
              <span
                title={activeSession.shell}
                data-testid="terminal-shell-name"
                className="hidden max-w-28 truncate font-mono text-ui-xs text-muted-foreground sm:inline"
              >
                {formatShellDisplayName(activeSession.shell)}
              </span>

              <span
                data-testid="terminal-status-label"
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-ui-xs font-medium",
                  isReconnecting &&
                    "bg-info-surface text-info-surface-foreground",
                  !isReconnecting &&
                    activeSession.status === "running" &&
                    "bg-success-surface text-success-surface-foreground",
                  !isReconnecting &&
                    activeSession.status === "starting" &&
                    "bg-surface text-muted-foreground",
                  !isReconnecting &&
                    activeSession.status === "error" &&
                    "bg-destructive-surface text-destructive-surface-foreground",
                  !isReconnecting &&
                    activeSession.status === "exited" &&
                    (activeSession.exitCode === 0 && !activeSession.exitSignal
                      ? "bg-surface text-muted-foreground"
                      : "bg-destructive-surface text-destructive-surface-foreground"),
                )}
              >
                {(isReconnecting ||
                  activeSession.status === "starting" ||
                  connectionState === "connecting") && (
                  <Spinner className="size-3" />
                )}
                <span>
                  {formatSessionStatusLabel(activeSession, connectionState, t)}
                </span>
              </span>

              {isRunning ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        data-testid="terminal-stop-button"
                        onClick={handleStopActive}
                        className="gap-1 text-ui-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                      />
                    }
                  >
                    <Square className="size-3" />
                    <span>{t("terminal.stop")}</span>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    <span className="text-ui-sm">{t("terminal.stop")}</span>
                  </TooltipContent>
                </Tooltip>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="terminal-restart-button"
                  onClick={handleRestartActive}
                  className="gap-1 text-ui-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                >
                  <RotateCw className="size-3" />
                  <span>{t("terminal.restart")}</span>
                </Button>
              )}

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      data-testid="terminal-clear-button"
                      aria-label={t("terminal.clear")}
                      onClick={handleClearActive}
                      className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                    />
                  }
                >
                  <Eraser className="size-3.5" />
                </TooltipTrigger>
                <TooltipContent side="top">
                  <span className="text-ui-sm">{t("terminal.clear")}</span>
                </TooltipContent>
              </Tooltip>
            </>
          )}

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="terminal-collapse-drawer"
                  aria-label={t("terminal.collapseDrawer")}
                  onClick={() => setDrawerOpen(false)}
                  className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                />
              }
            >
              <ChevronDown className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent side="top">
              <span className="text-ui-sm">{t("terminal.collapseDrawer")}</span>
            </TooltipContent>
          </Tooltip>
        </div>
      </header>

      {slice.notice && workspaceId && (
        <div
          data-testid="terminal-inline-notice"
          role="status"
          className={cn(
            "flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3 py-1.5 text-ui-sm",
            slice.notice.kind === "error"
              ? "bg-destructive-surface text-destructive-surface-foreground"
              : "bg-warning-surface text-warning-surface-foreground",
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="truncate">
              {formatNoticeText(slice.notice, t)}
            </span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("terminal.dismissNotice")}
            onClick={() => dismissNotice(workspaceId)}
            className="shrink-0 hover:bg-surface-hover"
          >
            <X className="size-3" />
          </Button>
        </div>
      )}

      {isReconnecting && (
        <div
          data-testid="terminal-reconnecting-banner"
          role="status"
          className="flex shrink-0 items-center gap-2 border-b border-border-subtle bg-info-surface px-3 py-1.5 text-ui-sm text-info-surface-foreground"
        >
          <Spinner className="size-3" />
          <span>{t("terminal.reconnectingBanner")}</span>
        </div>
      )}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {!workspace ? (
          <div
            data-testid="terminal-empty-workspace"
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
          >
            <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-muted-foreground">
              <FolderOpen className="size-4" />
            </div>
            <p className="text-ui-control font-medium text-foreground">
              {t("terminal.noWorkspaceTitle")}
            </p>
            <p className="max-w-80 text-ui-sm text-muted-foreground">
              {t("terminal.noWorkspaceDescription")}
            </p>
          </div>
        ) : slice.tabs.length === 0 ? (
          slice.creating ? (
            <div
              data-testid="terminal-creating-state"
              className="flex min-h-0 flex-1 items-center justify-center gap-2 text-ui-control text-muted-foreground"
            >
              <Spinner className="size-4" />
              <span>{t("terminal.creatingSession")}</span>
            </div>
          ) : slice.creationError ? (
            <div
              data-testid="terminal-creation-error"
              className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center"
            >
              <div className="flex size-9 items-center justify-center rounded-lg border border-destructive bg-destructive-surface text-destructive-surface-foreground">
                <AlertCircle className="size-4" />
              </div>
              <p className="text-ui-control font-medium text-foreground">
                {t("terminal.startFailedTitle")}
              </p>
              <p className="max-w-96 text-ui-sm text-muted-foreground">
                {slice.creationError}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="terminal-retry-start"
                onClick={() => void createTab(workspace)}
                className="mt-1 gap-1.5"
              >
                <RotateCw className="size-3.5" />
                <span>{t("terminal.retryStart")}</span>
              </Button>
            </div>
          ) : (
            <div
              data-testid="terminal-workspace-no-tabs"
              className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center"
            >
              <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-muted-foreground">
                <SquareTerminal className="size-4" />
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="terminal-launch-first"
                onClick={() => void createTab(workspace)}
                className="gap-1.5"
              >
                <Plus className="size-3.5" />
                <span>{t("terminal.newTab")}</span>
              </Button>
            </div>
          )
        ) : activeSession ? (
          <>
            <TerminalViewport
              terminalId={activeSession.terminalId}
              session={activeSession}
              platform={platform}
              isResizing={isResizing}
              onSessionChange={applySessionUpdate}
              onConnectionStateChange={handleConnectionStateChange}
              onClosed={handleClosed}
              onClear={handleClearActive}
              onStop={handleStopActive}
              onRestart={handleRestartActive}
            />

            {isExited && (
              <div
                data-testid="terminal-exited-banner"
                className="flex shrink-0 items-center justify-between gap-3 border-t border-border-subtle bg-panel px-3 py-1.5 text-ui-sm"
              >
                <span className="min-w-0 truncate text-muted-foreground">
                  {formatExitedBannerText(activeSession, t)}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid="terminal-exited-restart"
                    onClick={handleRestartActive}
                    className="gap-1"
                  >
                    <RotateCw className="size-3" />
                    <span>{t("terminal.restart")}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="terminal-exited-clear"
                    onClick={handleClearActive}
                  >
                    {t("terminal.clear")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="terminal-exited-close"
                    onClick={handleCloseActive}
                  >
                    {t("terminal.close")}
                  </Button>
                </div>
              </div>
            )}

            {sessionError && (
              <div
                data-testid="terminal-session-error-banner"
                className="flex shrink-0 items-center justify-between gap-3 border-t border-border-subtle bg-destructive-surface px-3 py-1.5 text-ui-sm text-destructive-surface-foreground"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <AlertCircle className="size-3.5 shrink-0" />
                  <span className="truncate">{sessionError}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid="terminal-error-retry"
                    onClick={handleRestartActive}
                    className="gap-1"
                  >
                    <RotateCw className="size-3" />
                    <span>{t("terminal.retryStart")}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="terminal-error-close"
                    onClick={handleCloseActive}
                  >
                    {t("terminal.close")}
                  </Button>
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
    </section>
  );
}
