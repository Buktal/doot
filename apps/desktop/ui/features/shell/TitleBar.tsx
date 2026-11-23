/**
 * Renders the top window chrome strip integrated into the floating main canvas (ZCode style).
 * Hosts the drag region, sidebar toggle when collapsed, help trigger, and Windows/Linux window buttons.
 */

import { Copy, HelpCircle, Minus, PanelLeft, Square, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  closeWindow,
  isDesktopHost,
  minimizeWindow,
  subscribeWindowMaximized,
  toggleMaximizeWindow,
} from "@/agent/shell";
import { BrandBadge } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useShellStore } from "@/features/shell/shellStore";
import { APP_SHORTCUTS, formatShortcutKeys } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

const TOGGLE_SIDEBAR_SPEC = APP_SHORTCUTS[0];

// Canvas-integrated top bar providing window dragging, utility triggers, and native-feel controls.
export function TitleBar() {
  const { t } = useTranslation();
  const sidebarOpen = useShellStore((state) => state.sidebarOpen);
  const toggleSidebar = useShellStore((state) => state.toggleSidebar);
  const setAboutOpen = useShellStore((state) => state.setAboutOpen);
  const platform = useShellStore((state) => state.hostInfo.platform);
  const [maximized, setMaximized] = useState(false);

  const isMac = platform === "macos";
  const showWindowControls = isDesktopHost() && !isMac;
  const shortcutLabel = formatShortcutKeys(TOGGLE_SIDEBAR_SPEC, platform).join(
    "+",
  );

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeWindowMaximized((next) => {
      if (active) setMaximized(next);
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

  return (
    <header className="flex h-11 shrink-0 items-center justify-between px-3 select-none">
      <div
        className={cn(
          "flex items-center gap-2",
          !sidebarOpen && isMac && "pl-18",
        )}
      >
        {!sidebarOpen && (
          <>
            <BrandBadge />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("titlebar.toggleSidebar")}
                    onClick={toggleSidebar}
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
          </>
        )}
      </div>

      {/* Native Tauri drag region covers the top empty strip of the floating canvas. */}
      <div data-tauri-drag-region className="h-full min-w-0 flex-1" />

      <div className="flex items-center gap-0.5">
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

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("titlebar.toggleSidebar")}
                aria-pressed={sidebarOpen}
                onClick={toggleSidebar}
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

        {showWindowControls && (
          <div className="ml-1 flex items-center gap-0.5">
            <button
              type="button"
              aria-label={t("titlebar.minimize")}
              onClick={() => void minimizeWindow()}
              className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Minus className="size-3.5" />
            </button>
            <button
              type="button"
              aria-label={
                maximized ? t("titlebar.restore") : t("titlebar.maximize")
              }
              onClick={() => void toggleMaximizeWindow().then(setMaximized)}
              className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {maximized ? (
                <Copy className="size-3" />
              ) : (
                <Square className="size-3" />
              )}
            </button>
            <button
              type="button"
              aria-label={t("titlebar.close")}
              onClick={() => void closeWindow()}
              className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive hover:text-destructive-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
