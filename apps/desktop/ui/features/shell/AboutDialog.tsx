/**
 * Renders the compact About and Diagnostics dialog reachable from the title bar Help menu or macOS menu.
 * Follows DESIGN.md's registered rounded-2xl exception for top-level dialog shells.
 */
import { Bug, FileArchive, FolderOpen, Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import { type HostInfo, openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { useShellStore } from "@/features/shell/shellStore";
import { VersionCopyButton } from "@/features/shell/VersionCopyButton";
import { useUpdaterStore } from "@/features/updater";
import { buildBugReportUrl } from "@/lib/feedbackLinks";

// Pure dialog body shared between AboutDialog and static-markup tests.
export function AboutDialogBody({
  hostInfo,
  onOpenLogDir,
  onExportDiagnosticBundle,
  onReportBug,
  onGoToSettings,
}: {
  hostInfo: HostInfo;
  onOpenLogDir: () => void;
  onExportDiagnosticBundle: () => void;
  onReportBug?: () => void;
  onGoToSettings: () => void;
}) {
  const { t } = useTranslation();

  const handleReportBug = () => {
    if (onReportBug) {
      onReportBug();
      return;
    }
    const updateState = useUpdaterStore.getState().state;
    const href = buildBugReportUrl({
      version: updateState.currentVersion || hostInfo.version,
      platform: hostInfo.platform,
      packagingKind: updateState.packagingKind,
      area: "Desktop UI & Shell",
    });
    void openExternalUrl(href);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="font-serif text-ui-xl font-semibold text-foreground">
          {t("about.title")}
        </DialogTitle>
        <DialogDescription className="text-ui-sm text-muted-foreground">
          {t("about.description")}
        </DialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-3 py-1">
        <div className="flex items-center justify-between gap-4">
          <span className="text-ui-control text-muted-foreground">
            {t("settings.versionLabel")}
          </span>
          <VersionCopyButton
            version={hostInfo.version}
            testId="about-dialog-copy-version-button"
          />
        </div>

        <Separator />

        <div className="flex flex-col gap-1">
          <span className="text-ui-control text-muted-foreground">
            {t("settings.logDirLabel")}
          </span>
          <span
            title={hostInfo.logDir ?? undefined}
            className="truncate font-mono text-ui-sm text-foreground"
          >
            {hostInfo.logDir ?? t("settings.logDirUnavailable")}
          </span>
        </div>

        <Separator />

        <div className="flex items-center justify-between gap-4">
          <span className="text-ui-control text-muted-foreground">
            {t("settings.feedbackLabel")}
          </span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="about-dialog-report-bug-button"
            onClick={handleReportBug}
            className="text-ui-xs"
          >
            <Bug data-icon="inline-start" />
            {t("about.reportBugAction")}
          </Button>
        </div>
      </div>

      <DialogFooter className="gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={!hostInfo.logDir}
          onClick={onOpenLogDir}
          className="text-ui-control"
        >
          <FolderOpen data-icon="inline-start" />
          {t("settings.openLogDir")}
        </Button>
        <Button
          type="button"
          variant="outline"
          data-testid="about-dialog-export-diagnostic-bundle-button"
          onClick={onExportDiagnosticBundle}
          className="text-ui-control"
        >
          <FileArchive data-icon="inline-start" />
          {t("about.exportDiagnosticBundle")}
        </Button>
        <Button
          type="button"
          onClick={onGoToSettings}
          className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
        >
          <Settings data-icon="inline-start" />
          {t("about.goToSettings")}
        </Button>
      </DialogFooter>
    </>
  );
}

// Modal presenting version info, feedback access, and direct access to the local diagnostic log directory.
export function AboutDialog() {
  const open = useShellStore((state) => state.aboutOpen);
  const setAboutOpen = useShellStore((state) => state.setAboutOpen);
  const setDiagnosticBundleOpen = useShellStore(
    (state) => state.setDiagnosticBundleOpen,
  );
  const setActiveView = useShellStore((state) => state.setActiveView);
  const hostInfo = useShellStore((state) => state.hostInfo);
  const openLogDir = useShellStore((state) => state.openLogDir);
  const updateState = useUpdaterStore((state) => state.state);

  return (
    <Dialog open={open} onOpenChange={setAboutOpen}>
      <DialogContent className="rounded-2xl sm:max-w-md">
        <AboutDialogBody
          hostInfo={hostInfo}
          onOpenLogDir={() => void openLogDir()}
          onExportDiagnosticBundle={() => {
            setAboutOpen(false);
            setDiagnosticBundleOpen(true);
          }}
          onReportBug={() =>
            void openExternalUrl(
              buildBugReportUrl({
                version: updateState.currentVersion || hostInfo.version,
                platform: hostInfo.platform,
                packagingKind: updateState.packagingKind,
                area: "Desktop UI & Shell",
              }),
            )
          }
          onGoToSettings={() => {
            setAboutOpen(false);
            setActiveView("settings");
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
