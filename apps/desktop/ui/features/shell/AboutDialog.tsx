/**
 * Renders the compact About and Diagnostics dialog reachable from the title bar Help trigger or macOS menu.
 * Follows DESIGN.md's registered rounded-2xl exception for top-level dialog shells.
 */
import { FileArchive, FolderOpen, Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { HostInfo } from "@/agent/shell";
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

// Pure dialog body shared between AboutDialog and static-markup tests.
export function AboutDialogBody({
  hostInfo,
  onOpenLogDir,
  onExportDiagnosticBundle,
  onGoToSettings,
}: {
  hostInfo: HostInfo;
  onOpenLogDir: () => void;
  onExportDiagnosticBundle: () => void;
  onGoToSettings: () => void;
}) {
  const { t } = useTranslation();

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
          <span className="font-mono text-ui-sm tabular-nums text-foreground">
            v{hostInfo.version}
          </span>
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

// Modal presenting version info and direct access to the local diagnostic log directory.
export function AboutDialog() {
  const open = useShellStore((state) => state.aboutOpen);
  const setAboutOpen = useShellStore((state) => state.setAboutOpen);
  const setDiagnosticBundleOpen = useShellStore(
    (state) => state.setDiagnosticBundleOpen,
  );
  const setActiveView = useShellStore((state) => state.setActiveView);
  const hostInfo = useShellStore((state) => state.hostInfo);
  const openLogDir = useShellStore((state) => state.openLogDir);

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
          onGoToSettings={() => {
            setAboutOpen(false);
            setActiveView("settings");
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
