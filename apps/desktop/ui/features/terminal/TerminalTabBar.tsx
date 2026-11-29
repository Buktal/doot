/**
 * Header strip for the integrated terminal drawer hosting accessible per-workspace tabs
 * (non-nested tab-select and shadcn close buttons), active shell/status indicators, and actions.
 */

import type { TerminalSessionInfo, Workspace } from "@doot/contracts";
import { ChevronDown, Eraser, Plus, RotateCw, Square, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  formatSessionStatusLabel,
  getTerminalStatusTokens,
} from "./terminalStatusStyle";
import { formatShellDisplayName } from "./terminalStore";
import type { TerminalConnectionState } from "./terminalViewportController";

export interface TerminalTabBarProps {
  workspace: Workspace | null;
  tabs: TerminalSessionInfo[];
  activeSession: TerminalSessionInfo | null;
  creating: boolean;
  connectionState: TerminalConnectionState;
  onSelectTab: (terminalId: string) => void;
  onCloseTab: (terminalId: string) => void;
  onCreateTab: () => void;
  onStopActive: () => void;
  onRestartActive: () => void;
  onClearActive: () => void;
  onCollapseDrawer: () => void;
}

// Renders one terminal tab item with sibling select (`role="tab"`) and shadcn close `<Button>` controls.
function TerminalTabItem({
  tab,
  selected,
  isReconnecting,
  onSelect,
  onClose,
}: {
  tab: TerminalSessionInfo;
  selected: boolean;
  isReconnecting: boolean;
  onSelect: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { dotClass } = getTerminalStatusTokens(tab, selected && isReconnecting);

  return (
    <div
      className={cn(
        "group flex h-7 max-w-44 shrink-0 items-center rounded-md pr-1 text-ui-sm transition-colors",
        selected
          ? "bg-selected font-medium text-foreground"
          : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
      )}
    >
      <button
        type="button"
        role="tab"
        tabIndex={selected ? 0 : -1}
        aria-selected={selected}
        data-testid={`terminal-tab-${tab.terminalId}`}
        onClick={onSelect}
        className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-l-md pl-2 pr-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
        <span className="truncate">{tab.label}</span>
      </button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid={`terminal-tab-close-${tab.terminalId}`}
        aria-label={t("terminal.closeTab", { label: tab.label })}
        onClick={onClose}
        className="size-4 shrink-0 rounded-sm text-subtle-foreground hover:bg-surface-hover hover:text-foreground"
      >
        <X className="size-3" />
      </Button>
    </div>
  );
}

// Renders shell basename, live status pill, and stop/restart/clear controls for the active terminal session.
function ActiveSessionControls({
  session,
  connectionState,
  onStop,
  onRestart,
  onClear,
}: {
  session: TerminalSessionInfo;
  connectionState: TerminalConnectionState;
  onStop: () => void;
  onRestart: () => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const isReconnecting = connectionState === "reconnecting";
  const isRunning =
    session.status === "running" || session.status === "starting";
  const showSpinner =
    isReconnecting ||
    session.status === "starting" ||
    connectionState === "connecting";
  const { badgeClass } = getTerminalStatusTokens(session, isReconnecting);

  return (
    <>
      <span
        title={session.shell}
        data-testid="terminal-shell-name"
        className="hidden max-w-28 truncate font-mono text-ui-xs text-muted-foreground sm:inline"
      >
        {formatShellDisplayName(session.shell)}
      </span>

      <span
        data-testid="terminal-status-label"
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-ui-xs font-medium",
          badgeClass,
        )}
      >
        {showSpinner && <Spinner className="size-3" />}
        <span>{formatSessionStatusLabel(session, connectionState, t)}</span>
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
                onClick={onStop}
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
          onClick={onRestart}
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
              onClick={onClear}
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
  );
}

// Top header strip of the bottom terminal drawer combining tablist, create button, session actions, and collapse.
export function TerminalTabBar({
  workspace,
  tabs,
  activeSession,
  creating,
  connectionState,
  onSelectTab,
  onCloseTab,
  onCreateTab,
  onStopActive,
  onRestartActive,
  onClearActive,
  onCollapseDrawer,
}: TerminalTabBarProps) {
  const { t } = useTranslation();
  const isReconnecting = connectionState === "reconnecting";

  return (
    <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-panel px-2.5 select-none">
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        <div
          role="tablist"
          aria-label={t("terminal.tabListLabel")}
          className="flex min-w-0 items-center gap-1"
        >
          {tabs.map((tab) => (
            <TerminalTabItem
              key={tab.terminalId}
              tab={tab}
              selected={activeSession?.terminalId === tab.terminalId}
              isReconnecting={isReconnecting}
              onSelect={() => onSelectTab(tab.terminalId)}
              onClose={() => onCloseTab(tab.terminalId)}
            />
          ))}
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
                  disabled={creating}
                  onClick={onCreateTab}
                  className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                />
              }
            >
              {creating ? (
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
          <ActiveSessionControls
            session={activeSession}
            connectionState={connectionState}
            onStop={onStopActive}
            onRestart={onRestartActive}
            onClear={onClearActive}
          />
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
                onClick={onCollapseDrawer}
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
  );
}
