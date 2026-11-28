/**
 * Renders the single unified top window strip integrated into the floating main canvas (ZCode style).
 * Hosts thread title and workspace context when viewing a thread, drag region, utility triggers,
 * side-pane toggle, and Win/Linux window buttons (when the main sheet is the rightmost sheet).
 */
import {
  FolderOpen,
  GitBranch,
  HelpCircle,
  PanelLeft,
  PanelRight,
  PlusCircle,
  Search,
  SquareTerminal,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BrandBadge } from "@/components/BrandMark";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useShellStore } from "@/features/shell/shellStore";
import { WindowControls } from "@/features/shell/WindowControls";
import { UpdateStatusButton } from "@/features/updater";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

const TOGGLE_SIDEBAR_SPEC = getShortcutSpec("toggle-sidebar");
const TOGGLE_SIDE_PANE_SPEC = getShortcutSpec("toggle-side-pane");
const TOGGLE_TERMINAL_SPEC = getShortcutSpec("toggle-terminal");

export interface TitleBarThreadChrome {
  title: string;
  workspaceName: string;
  workspacePath: string;
  gitBranch: string | null;
  gitBranchSlot?: ReactNode;
  isArchived?: boolean;
  isRecovering: boolean;
  searchOpen: boolean;
  onToggleSearch: () => void;
  extraActions?: ReactNode;
}

interface TitleBarProps {
  threadChrome?: TitleBarThreadChrome | null;
  showSidePaneToggle?: boolean;
  showTerminalToggle?: boolean;
  terminalOpen?: boolean;
  onToggleTerminal?: () => void;
  hideWindowControls?: boolean;
}

// Reusable tooltip-wrapped sidebar visibility toggle used in both collapsed and expanded header states.
function SidebarToggleButton({
  sidebarOpen,
  shortcutLabel,
  onToggle,
}: {
  sidebarOpen: boolean;
  shortcutLabel: string;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("titlebar.toggleSidebar")}
            aria-pressed={sidebarOpen}
            onClick={onToggle}
            className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          />
        }
      >
        <PanelLeft />
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <span className="text-ui-sm">
          {t("titlebar.toggleSidebar")} ({shortcutLabel})
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

// Single canvas-integrated h-11 top bar unifying window dragging, thread header, utilities, and native-feel controls.
export function TitleBar({
  threadChrome = null,
  showSidePaneToggle = false,
  showTerminalToggle = false,
  terminalOpen = false,
  onToggleTerminal,
  hideWindowControls = false,
}: TitleBarProps) {
  const { t } = useTranslation();
  const sidebarOpen = useShellStore((state) => state.sidebarOpen);
  const toggleSidebar = useShellStore((state) => state.toggleSidebar);
  const sidePaneOpen = useShellStore((state) => state.sidePaneOpen);
  const toggleSidePane = useShellStore((state) => state.toggleSidePane);
  const startNewTask = useShellStore((state) => state.startNewTask);
  const setAboutOpen = useShellStore((state) => state.setAboutOpen);
  const platform = useShellStore((state) => state.hostInfo.platform);

  const isMac = platform === "macos";
  const sidebarShortcutLabel = formatShortcutKeys(
    TOGGLE_SIDEBAR_SPEC,
    platform,
  ).join("+");
  const sidePaneShortcutLabel = formatShortcutKeys(
    TOGGLE_SIDE_PANE_SPEC,
    platform,
  ).join("+");
  const terminalShortcutLabel = formatShortcutKeys(
    TOGGLE_TERMINAL_SPEC,
    platform,
  ).join("+");

  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-2 px-3 select-none">
      <div
        className={cn(
          "flex min-w-0 items-center gap-2",
          !sidebarOpen && isMac && "pl-18",
        )}
      >
        {!sidebarOpen && (
          <div className="flex shrink-0 items-center gap-1">
            <BrandBadge />
            <SidebarToggleButton
              sidebarOpen={sidebarOpen}
              shortcutLabel={sidebarShortcutLabel}
              onToggle={toggleSidebar}
            />

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("sidebar.newTask")}
                    onClick={() => startNewTask()}
                    className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  />
                }
              >
                <PlusCircle />
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <span className="text-ui-sm">{t("sidebar.newTask")}</span>
              </TooltipContent>
            </Tooltip>
          </div>
        )}

        {threadChrome && (
          <div className="flex min-w-0 items-center gap-2 pl-1">
            <FolderOpen className="size-3.5 shrink-0 text-subtle-foreground" />
            <h1 className="truncate text-ui-control font-medium text-foreground">
              {threadChrome.title}
            </h1>
            {threadChrome.isArchived && (
              <Badge
                variant="secondary"
                className="h-5 shrink-0 rounded-md px-1.5 text-ui-xs font-normal text-muted-foreground"
              >
                {t("archive.archivedBadge")}
              </Badge>
            )}
            {threadChrome.isRecovering && (
              <span className="inline-flex shrink-0 items-center gap-1 text-ui-xs text-info-surface-foreground">
                <Spinner className="size-3" />
                <span>{t("thread.recoveringStream")}</span>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Native Tauri drag region covers the top empty strip of the floating canvas. */}
      <div data-tauri-drag-region className="h-full min-w-6 flex-1" />

      <div className="flex shrink-0 items-center gap-0.5">
        {threadChrome && (
          <div className="mr-1.5 flex items-center gap-1.5">
            <Badge
              variant="secondary"
              title={threadChrome.workspacePath}
              className="hidden h-6 gap-1.5 rounded-md border border-border-subtle bg-surface px-2 text-ui-xs font-normal text-muted-foreground sm:inline-flex"
            >
              <span className="max-w-32 truncate">
                {threadChrome.workspaceName}
              </span>
              {!threadChrome.gitBranchSlot && threadChrome.gitBranch && (
                <>
                  <span className="text-subtle-foreground">/</span>
                  <GitBranch className="size-3 shrink-0" />
                  <span className="max-w-28 truncate font-mono">
                    {threadChrome.gitBranch}
                  </span>
                </>
              )}
            </Badge>

            {threadChrome.gitBranchSlot}

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("thread.searchToggle")}
                    aria-expanded={threadChrome.searchOpen}
                    onClick={threadChrome.onToggleSearch}
                    className={cn(
                      "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                      threadChrome.searchOpen && "bg-selected text-foreground",
                    )}
                  />
                }
              >
                <Search />
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <span className="text-ui-sm">{t("thread.searchToggle")}</span>
              </TooltipContent>
            </Tooltip>

            {threadChrome.extraActions}
          </div>
        )}

        <UpdateStatusButton />

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("titlebar.help")}
                onClick={() => setAboutOpen(true)}
                className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              />
            }
          >
            <HelpCircle />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span className="text-ui-sm">{t("titlebar.help")}</span>
          </TooltipContent>
        </Tooltip>

        {sidebarOpen && (
          <SidebarToggleButton
            sidebarOpen={sidebarOpen}
            shortcutLabel={sidebarShortcutLabel}
            onToggle={toggleSidebar}
          />
        )}

        {showTerminalToggle && onToggleTerminal && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="titlebar-toggle-terminal"
                  aria-label={t("titlebar.toggleTerminal")}
                  aria-pressed={terminalOpen}
                  onClick={onToggleTerminal}
                  className={cn(
                    "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    terminalOpen && "bg-selected text-foreground",
                  )}
                />
              }
            >
              <SquareTerminal />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">
                {t("titlebar.toggleTerminal")} ({terminalShortcutLabel})
              </span>
            </TooltipContent>
          </Tooltip>
        )}

        {showSidePaneToggle && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="titlebar-toggle-side-pane"
                  aria-label={t("titlebar.toggleSidePane")}
                  aria-pressed={sidePaneOpen}
                  onClick={toggleSidePane}
                  className={cn(
                    "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    sidePaneOpen && "bg-selected text-foreground",
                  )}
                />
              }
            >
              <PanelRight />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">
                {t("titlebar.toggleSidePane")} ({sidePaneShortcutLabel})
              </span>
            </TooltipContent>
          </Tooltip>
        )}

        {!hideWindowControls && <WindowControls />}
      </div>
    </header>
  );
}
