/**
 * Renders the top workspace selector, branch/folder status indicator, and setup/notice CTA
 * inside the outer composer tray of `HomeView`.
 */

import type { Workspace } from "@pamu/contracts";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  RefreshCw,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  GitBranchSwitcher,
  isGitWorkflowAvailable,
  useWorkspaceGitStore,
} from "@/features/git";
import type { ProviderInstanceState } from "@/features/providers/useProviderInstances";
import { truncatePathMiddle } from "@/features/workspaces/workspaceUtils";

export interface HomeHeaderControlsProps {
  workspaces: readonly Workspace[];
  activeWorkspace: Workspace | null;
  workspaceMissing: boolean;
  hostActionsAvailable: boolean;
  activeInstance: ProviderInstanceState;
  activeShortName: string;
  needsSetup: boolean;
  noticeVisible: boolean;
  noticeText: string;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenWorkspacePicker: () => void;
  onRelocateWorkspace: (workspaceId: string) => void;
  onOpenProviderSettings: (instanceId: string) => void;
}

// Renders the workspace dropdown, branch/missing chip, and setup or notice indicator for HomeView.
export function HomeHeaderControls({
  workspaces,
  activeWorkspace,
  workspaceMissing,
  hostActionsAvailable,
  activeInstance,
  activeShortName,
  needsSetup,
  noticeVisible,
  noticeText,
  onSelectWorkspace,
  onOpenWorkspacePicker,
  onRelocateWorkspace,
  onOpenProviderSettings,
}: HomeHeaderControlsProps) {
  const { t } = useTranslation();
  const gitWorkspaceId = useWorkspaceGitStore((state) => state.workspaceId);
  const gitStatus = useWorkspaceGitStore((state) => state.status);
  const liveWriteLeaseBusy = useWorkspaceGitStore(
    (state) => state.writeLeaseBusy,
  );
  const showInteractiveBranchSwitcher =
    activeWorkspace !== null &&
    gitWorkspaceId === activeWorkspace.id &&
    isGitWorkflowAvailable(gitStatus);
  const gitWriteLeaseBusy = Boolean(
    liveWriteLeaseBusy || gitStatus?.summary.writeLeaseBusy,
  );

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pt-1 pb-2">
      <div className="flex min-w-0 items-center gap-1">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                className="inline-flex h-7 max-w-52 items-center gap-1.5 rounded-md px-2 text-ui-control text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            }
          >
            {workspaceMissing ? (
              <AlertTriangle className="size-3.5 shrink-0 text-warning" />
            ) : (
              <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate">
              {activeWorkspace
                ? activeWorkspace.name
                : t("home.workspacePlaceholder")}
            </span>
            <ChevronDown className="size-3 shrink-0 text-subtle-foreground" />
          </DropdownMenuTrigger>

          <DropdownMenuContent
            align="start"
            side="bottom"
            sideOffset={6}
            className="w-72 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground"
          >
            {workspaces.length > 0 && (
              <div className="px-2.5 py-1 text-ui-xs font-medium text-subtle-foreground">
                {t("home.recentWorkspacesLabel")}
              </div>
            )}

            {workspaces.map((ws) => {
              const isSelected = activeWorkspace?.id === ws.id;
              return (
                <DropdownMenuItem
                  key={ws.id}
                  onClick={() => onSelectWorkspace(ws.id)}
                  className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-ui-control"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {ws.available ? (
                      <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <AlertTriangle className="size-3.5 shrink-0 text-warning" />
                    )}
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-medium text-foreground">
                        {ws.name}
                      </span>
                      <span className="truncate font-mono text-ui-xs text-muted-foreground">
                        {ws.available
                          ? truncatePathMiddle(ws.path, 34)
                          : t("sidebar.workspaceMissing")}
                      </span>
                    </div>
                  </div>
                  {isSelected && (
                    <Check className="size-3.5 shrink-0 text-foreground" />
                  )}
                </DropdownMenuItem>
              );
            })}

            {workspaces.length > 0 && (
              <DropdownMenuSeparator className="my-1 bg-border-subtle" />
            )}

            <DropdownMenuItem
              disabled={!hostActionsAvailable}
              onClick={onOpenWorkspacePicker}
              className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-ui-control text-foreground"
            >
              <FolderPlus className="size-3.5 text-muted-foreground" />
              <span>{t("home.openWorkspaceMenuAction")}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        {workspaceMissing && activeWorkspace ? (
          <button
            type="button"
            disabled={!hostActionsAvailable}
            onClick={() => onRelocateWorkspace(activeWorkspace.id)}
            className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-xs font-medium text-warning transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <RefreshCw className="size-3" />
            <span>{t("home.workspaceMissingChip")}</span>
          </button>
        ) : activeWorkspace ? (
          showInteractiveBranchSwitcher ? (
            <GitBranchSwitcher
              variant="home"
              writeLeaseBusy={gitWriteLeaseBusy}
            />
          ) : activeWorkspace.isGitRepo && activeWorkspace.gitBranch ? (
            <span
              title={activeWorkspace.path}
              className="inline-flex h-7 max-w-44 items-center gap-1.5 rounded-md px-2 font-mono text-ui-control text-muted-foreground"
            >
              <GitBranch className="size-3.5 shrink-0 text-subtle-foreground" />
              <span className="truncate">{activeWorkspace.gitBranch}</span>
            </span>
          ) : (
            <span
              title={activeWorkspace.path}
              className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-control text-muted-foreground"
            >
              <Folder className="size-3.5 shrink-0 text-subtle-foreground" />
              <span>{t("home.plainFolderLabel")}</span>
            </span>
          )
        ) : (
          <button
            type="button"
            disabled={!hostActionsAvailable}
            onClick={onOpenWorkspacePicker}
            className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-control text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <FolderPlus className="size-3.5 text-subtle-foreground" />
            <span>{t("sidebar.openWorkspace")}</span>
          </button>
        )}
      </div>

      {needsSetup ? (
        <button
          type="button"
          onClick={() => onOpenProviderSettings(activeInstance.instance.id)}
          className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-ui-xs font-medium text-warning transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span>
            {activeInstance.readiness.kind === "unauthenticated"
              ? t("home.configureLoginCta", { name: activeShortName })
              : t("home.configureProviderCta", { name: activeShortName })}
          </span>
          <ArrowRight className="size-3" />
        </button>
      ) : (
        noticeVisible && (
          <span className="truncate text-ui-xs text-warning">{noticeText}</span>
        )
      )}
    </div>
  );
}
