/**
 * ZCode-style TitleBar Help dropdown menu aggregating documentation, GitHub feedback links,
 * offline diagnostics export, update checks, local log folder access, and the About dialog.
 */
import {
  BookOpen,
  Bug,
  FileArchive,
  FolderOpen,
  HelpCircle,
  Info,
  Lightbulb,
  RefreshCw,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import type { DesktopUpdateStatus } from "@/agent/types";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useShellStore } from "@/features/shell/shellStore";
import { useUpdaterStore } from "@/features/updater";
import {
  buildBugReportUrl,
  DOOT_DISCUSSIONS_IDEAS_URL,
  DOOT_INSTALL_GUIDE_URL,
} from "@/lib/feedbackLinks";

export type HelpMenuUpdateAction =
  | "open-update-dialog"
  | "check-and-open-about"
  | "open-about-only";

export interface TitleBarHelpMenuProps {
  hasLogDir: boolean;
  onOpenInstallGuide: () => void;
  onReportBug: () => void;
  onOpenFeatureIdeas: () => void;
  onExportDiagnosticBundle: () => void;
  onCheckForUpdates: () => void;
  onOpenLogDir: () => void;
  onOpenAbout: () => void;
}

// Determines how the Help menu's "Check for Updates" entry reacts to the current updater status.
export function resolveHelpMenuUpdateAction(
  status: DesktopUpdateStatus,
): HelpMenuUpdateAction {
  if (
    status === "available" ||
    status === "downloading" ||
    status === "downloaded" ||
    status === "preparing" ||
    status === "installing"
  ) {
    return "open-update-dialog";
  }
  if (status === "checking" || status === "disabled") {
    return "open-about-only";
  }
  return "check-and-open-about";
}

// Pure grouped dropdown menu items shared between TitleBarHelpMenuView and static-markup tests.
export function TitleBarHelpMenuItems({
  hasLogDir,
  onOpenInstallGuide,
  onReportBug,
  onOpenFeatureIdeas,
  onExportDiagnosticBundle,
  onCheckForUpdates,
  onOpenLogDir,
  onOpenAbout,
}: TitleBarHelpMenuProps) {
  const { t } = useTranslation();

  return (
    <>
      <DropdownMenuItem
        data-testid="help-menu-install-guide"
        onClick={onOpenInstallGuide}
        className="gap-2 rounded-md px-2 py-1.5 text-ui-control"
      >
        <BookOpen className="size-3.5 text-muted-foreground" />
        <span>{t("titlebar.helpMenuGuide")}</span>
      </DropdownMenuItem>
      <DropdownMenuItem
        data-testid="help-menu-report-bug"
        onClick={onReportBug}
        className="gap-2 rounded-md px-2 py-1.5 text-ui-control"
      >
        <Bug className="size-3.5 text-muted-foreground" />
        <span>{t("titlebar.helpMenuReportBug")}</span>
      </DropdownMenuItem>
      <DropdownMenuItem
        data-testid="help-menu-feature-ideas"
        onClick={onOpenFeatureIdeas}
        className="gap-2 rounded-md px-2 py-1.5 text-ui-control"
      >
        <Lightbulb className="size-3.5 text-muted-foreground" />
        <span>{t("titlebar.helpMenuFeatureIdeas")}</span>
      </DropdownMenuItem>

      <DropdownMenuSeparator />

      <DropdownMenuItem
        data-testid="help-menu-export-diagnostics"
        onClick={onExportDiagnosticBundle}
        className="gap-2 rounded-md px-2 py-1.5 text-ui-control"
      >
        <FileArchive className="size-3.5 text-muted-foreground" />
        <span>{t("titlebar.helpMenuExportDiagnostics")}</span>
      </DropdownMenuItem>
      <DropdownMenuItem
        data-testid="help-menu-check-updates"
        onClick={onCheckForUpdates}
        className="gap-2 rounded-md px-2 py-1.5 text-ui-control"
      >
        <RefreshCw className="size-3.5 text-muted-foreground" />
        <span>{t("titlebar.helpMenuCheckUpdates")}</span>
      </DropdownMenuItem>
      <DropdownMenuItem
        data-testid="help-menu-open-log-dir"
        disabled={!hasLogDir}
        onClick={onOpenLogDir}
        className="gap-2 rounded-md px-2 py-1.5 text-ui-control"
      >
        <FolderOpen className="size-3.5 text-muted-foreground" />
        <span>{t("titlebar.helpMenuOpenLogDir")}</span>
      </DropdownMenuItem>

      <DropdownMenuSeparator />

      <DropdownMenuItem
        data-testid="help-menu-about"
        onClick={onOpenAbout}
        className="gap-2 rounded-md px-2 py-1.5 text-ui-control"
      >
        <Info className="size-3.5 text-muted-foreground" />
        <span>{t("titlebar.helpMenuAbout")}</span>
      </DropdownMenuItem>
    </>
  );
}

// Pure presentational Help dropdown menu exported for SSR static-markup tests and TitleBarHelpMenu.
export function TitleBarHelpMenuView(props: TitleBarHelpMenuProps) {
  const { t } = useTranslation();

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  data-testid="titlebar-help-menu-trigger"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("titlebar.help")}
                  className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                />
              }
            />
          }
        >
          <HelpCircle />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span className="text-ui-sm">{t("titlebar.help")}</span>
        </TooltipContent>
      </Tooltip>

      <DropdownMenuContent
        align="end"
        side="bottom"
        sideOffset={4}
        className="min-w-52 w-max rounded-lg border border-border bg-popover p-1 text-popover-foreground"
      >
        <TitleBarHelpMenuItems {...props} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// Store-connected Help dropdown mounted in the TitleBar utility cluster.
export function TitleBarHelpMenu() {
  const hostInfo = useShellStore((state) => state.hostInfo);
  const setAboutOpen = useShellStore((state) => state.setAboutOpen);
  const setDiagnosticBundleOpen = useShellStore(
    (state) => state.setDiagnosticBundleOpen,
  );
  const setSettingsSection = useShellStore((state) => state.setSettingsSection);
  const openLogDir = useShellStore((state) => state.openLogDir);
  const updateState = useUpdaterStore((state) => state.state);
  const checkForUpdates = useUpdaterStore((state) => state.checkForUpdates);
  const setUpdateDialogOpen = useUpdaterStore((state) => state.setDialogOpen);

  const handleReportBug = () => {
    const href = buildBugReportUrl({
      version: updateState.currentVersion || hostInfo.version,
      platform: hostInfo.platform,
      packagingKind: updateState.packagingKind,
      area: "Desktop UI & Shell",
    });
    void openExternalUrl(href);
  };

  const handleCheckForUpdates = () => {
    const action = resolveHelpMenuUpdateAction(updateState.status);
    if (action === "open-update-dialog") {
      setUpdateDialogOpen(true);
      return;
    }
    setSettingsSection("about");
    if (action === "check-and-open-about") {
      void checkForUpdates();
    }
  };

  return (
    <TitleBarHelpMenuView
      hasLogDir={Boolean(hostInfo.logDir)}
      onOpenInstallGuide={() => void openExternalUrl(DOOT_INSTALL_GUIDE_URL)}
      onReportBug={handleReportBug}
      onOpenFeatureIdeas={() =>
        void openExternalUrl(DOOT_DISCUSSIONS_IDEAS_URL)
      }
      onExportDiagnosticBundle={() => setDiagnosticBundleOpen(true)}
      onCheckForUpdates={handleCheckForUpdates}
      onOpenLogDir={() => void openLogDir()}
      onOpenAbout={() => setAboutOpen(true)}
    />
  );
}
