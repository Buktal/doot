/**
 * Desktop app root shell implementing ZCode's framed floating-canvas layout.
 * Switches the left rail between workspace mode and settings mode while floating the main sheet.
 */
import "./App.css";
import { AlertCircle, X } from "lucide-react";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { subscribeMenuActions } from "@/agent/shell";
import { notifyMainWindowReady } from "@/agent/startup";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SettingsSidebar } from "@/features/settings/SettingsSidebar";
import { SettingsView } from "@/features/settings/SettingsView";
import { AboutDialog } from "@/features/shell/AboutDialog";
import { HomeView } from "@/features/shell/HomeView";
import { Sidebar } from "@/features/shell/Sidebar";
import { useShellStore } from "@/features/shell/shellStore";
import { TitleBar } from "@/features/shell/TitleBar";
import { matchAppShortcut } from "@/lib/shortcuts";
import { watchSystemTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

// Root desktop shell mounting the full-height sidebar and inset rounded work canvas.
function App() {
  const { t } = useTranslation();
  const activeView = useShellStore((state) => state.activeView);
  const sidebarOpen = useShellStore((state) => state.sidebarOpen);
  const theme = useShellStore((state) => state.settings.theme);
  const platform = useShellStore((state) => state.hostInfo.platform);
  const errorKey = useShellStore((state) => state.errorKey);
  const bootstrap = useShellStore((state) => state.bootstrap);
  const dismissError = useShellStore((state) => state.dismissError);

  useEffect(() => {
    notifyMainWindowReady();
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => watchSystemTheme(theme, () => {}), [theme]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeMenuActions((action) => {
      if (!active) return;
      const store = useShellStore.getState();
      if (action === "open-settings") store.setActiveView("settings");
      if (action === "open-about") store.setAboutOpen(true);
      if (action === "toggle-sidebar") store.toggleSidebar();
    }).then((dispose) => {
      if (active) {
        unlisten = dispose;
      } else {
        dispose();
      }
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const matched = matchAppShortcut(event, platform);
      if (!matched) return;
      const store = useShellStore.getState();
      if (matched === "toggle-sidebar") {
        event.preventDefault();
        store.toggleSidebar();
      } else if (matched === "open-settings") {
        event.preventDefault();
        store.setActiveView("settings");
      } else if (
        matched === "close-view" &&
        !store.aboutOpen &&
        store.activeView === "settings"
      ) {
        event.preventDefault();
        store.setActiveView("home");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [platform]);

  return (
    <TooltipProvider delay={300}>
      <div className="flex h-screen w-screen overflow-hidden bg-sidebar text-foreground">
        {sidebarOpen &&
          (activeView === "settings" ? <SettingsSidebar /> : <Sidebar />)}

        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 p-1.5",
            sidebarOpen && "pl-0",
          )}
        >
          <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border-subtle bg-background text-foreground">
            <TitleBar />

            {errorKey && (
              <div className="shrink-0 px-8 pt-2">
                <Alert
                  variant="destructive"
                  className="flex items-start justify-between gap-3 rounded-lg border-destructive bg-destructive-surface text-destructive-surface-foreground"
                >
                  <div className="flex min-w-0 items-start gap-2.5">
                    <AlertCircle className="mt-0.5 size-4 shrink-0" />
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <AlertTitle className="text-ui-control font-semibold">
                        {t("errors.title")}
                      </AlertTitle>
                      <AlertDescription className="text-ui-sm text-destructive-surface-foreground">
                        {t(errorKey)}
                      </AlertDescription>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("errors.dismiss")}
                    onClick={dismissError}
                    className="shrink-0 text-destructive-surface-foreground hover:bg-surface-hover"
                  >
                    <X />
                  </Button>
                </Alert>
              </div>
            )}

            {activeView === "settings" ? <SettingsView /> : <HomeView />}
          </main>
        </div>

        <AboutDialog />
      </div>
    </TooltipProvider>
  );
}

export default App;
