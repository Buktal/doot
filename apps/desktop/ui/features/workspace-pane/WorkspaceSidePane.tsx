/**
 * ZCode-style right sibling sheet shell hosting the top-level Files and Changes workbench tabs.
 * Renders as a sibling `rounded-xl border border-border-subtle bg-background` sheet beside `<main>`,
 * owns Win/Linux window caption buttons while open, and exposes clean slots for Tickets #52 and #53.
 */

import type { Workspace } from "@pamu/contracts";
import {
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  PanelRightClose,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { WindowControls } from "@/features/shell/WindowControls";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { type SidePaneTab, useLayoutStore, useSettingsStore } from "@/state";

const TOGGLE_SIDE_PANE_SPEC = getShortcutSpec("toggle-side-pane");

export interface WorkspaceSidePaneProps {
  workspace: Workspace | null;
  filesSlot?: ReactNode;
  changesSlot?: ReactNode;
}

// Placeholder empty body rendered for Files / Changes tabs before Tickets #52 and #53 mount their views.
function SidePanePlaceholder({
  tab,
  workspace,
}: {
  tab: SidePaneTab;
  workspace: Workspace | null;
}) {
  const { t } = useTranslation();
  const Icon = tab === "files" ? FolderTree : GitCompareArrows;

  if (!workspace) {
    return (
      <div
        data-testid="side-pane-empty-workspace"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
      >
        <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-muted-foreground">
          <FolderOpen className="size-4" />
        </div>
        <p className="text-ui-control font-medium text-foreground">
          {t("sidePane.noWorkspaceTitle")}
        </p>
        <p className="max-w-64 text-ui-sm text-muted-foreground">
          {t("sidePane.noWorkspaceDescription")}
        </p>
      </div>
    );
  }

  return (
    <div
      data-testid={`side-pane-placeholder-${tab}`}
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center"
    >
      <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-muted-foreground">
        <Icon className="size-4" />
      </div>
      <p className="text-ui-control font-medium text-foreground">
        {tab === "files"
          ? t("sidePane.filesEmptyTitle")
          : t("sidePane.changesEmptyTitle")}
      </p>
      <p className="max-w-72 text-ui-sm text-muted-foreground">
        {tab === "files"
          ? t("sidePane.filesEmptyDescription", { name: workspace.name })
          : t("sidePane.changesEmptyDescription", { name: workspace.name })}
      </p>
      <Badge
        variant="secondary"
        title={workspace.path}
        className="mt-1 h-6 max-w-full gap-1.5 rounded-md border border-border-subtle bg-surface px-2 text-ui-xs font-normal text-muted-foreground"
      >
        <span className="truncate">{workspace.name}</span>
        {workspace.isGitRepo && workspace.gitBranch ? (
          <>
            <span className="text-subtle-foreground">/</span>
            <GitBranch className="size-3 shrink-0" />
            <span className="truncate font-mono">{workspace.gitBranch}</span>
          </>
        ) : (
          <>
            <span className="text-subtle-foreground">·</span>
            <span className="shrink-0">{t("sidePane.plainFolderHint")}</span>
          </>
        )}
      </Badge>
    </div>
  );
}

// Right sibling rounded workspace sheet hosting Files and Changes tabs plus top-right Win/Linux caption controls.
export function WorkspaceSidePane({
  workspace,
  filesSlot,
  changesSlot,
}: WorkspaceSidePaneProps) {
  const { t } = useTranslation();
  const sidePaneTab = useLayoutStore((state) => state.sidePaneTab);
  const setSidePaneTab = useLayoutStore((state) => state.setSidePaneTab);
  const setSidePaneOpen = useLayoutStore((state) => state.setSidePaneOpen);
  const platform = useSettingsStore((state) => state.hostInfo.platform);

  const shortcutLabel = formatShortcutKeys(
    TOGGLE_SIDE_PANE_SPEC,
    platform,
  ).join("+");

  // Handles Base UI ToggleGroup array value updates while ignoring empty deselection.
  const handleTabChange = (nextValues: string[]) => {
    const next = nextValues[0];
    if (next === "files" || next === "changes") {
      setSidePaneTab(next);
    }
  };

  return (
    <aside
      data-testid="workspace-side-pane"
      aria-label={t("titlebar.toggleSidePane")}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border-subtle bg-background text-foreground"
    >
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3 select-none">
        <ToggleGroup
          value={[sidePaneTab]}
          onValueChange={handleTabChange}
          spacing={1}
          className="rounded-lg border border-border-subtle bg-surface p-0.5"
        >
          <ToggleGroupItem
            value="files"
            data-testid="side-pane-tab-files"
            className={cn(
              "h-7 gap-1.5 rounded-md px-2.5 text-ui-control font-medium text-muted-foreground transition-colors hover:text-foreground",
              sidePaneTab === "files" && "bg-selected text-foreground",
            )}
          >
            <FolderTree className="size-3.5 shrink-0" />
            <span>{t("sidePane.tabFiles")}</span>
          </ToggleGroupItem>
          <ToggleGroupItem
            value="changes"
            data-testid="side-pane-tab-changes"
            className={cn(
              "h-7 gap-1.5 rounded-md px-2.5 text-ui-control font-medium text-muted-foreground transition-colors hover:text-foreground",
              sidePaneTab === "changes" && "bg-selected text-foreground",
            )}
          >
            <GitCompareArrows className="size-3.5 shrink-0" />
            <span>{t("sidePane.tabChanges")}</span>
          </ToggleGroupItem>
        </ToggleGroup>

        {/* Native Tauri drag region spans the right sibling sheet header gap. */}
        <div data-tauri-drag-region className="h-full min-w-4 flex-1" />

        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="side-pane-close"
                  aria-label={t("sidePane.close")}
                  onClick={() => setSidePaneOpen(false)}
                  className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                />
              }
            >
              <PanelRightClose />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">
                {t("sidePane.close")} ({shortcutLabel})
              </span>
            </TooltipContent>
          </Tooltip>

          <WindowControls />
        </div>
      </header>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {sidePaneTab === "files"
          ? (filesSlot ?? (
              <SidePanePlaceholder tab="files" workspace={workspace} />
            ))
          : (changesSlot ?? (
              <SidePanePlaceholder tab="changes" workspace={workspace} />
            ))}
      </div>
    </aside>
  );
}
