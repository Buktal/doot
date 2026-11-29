/**
 * Reusable single-thread export trigger menu offering Markdown (`.md`) and JSON (`.json`) formats.
 * Used across the thread title bar, archived banner, quota read-only dock, and archive management rows.
 */

import type { Thread } from "@doot/contracts";
import { Download, FileCode2, FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useThreadExport } from "./useStorageQuota";

interface ThreadExportMenuProps {
  thread: Thread;
  variant?: "button" | "icon";
  label?: string;
  buttonVariant?: "outline" | "secondary" | "ghost";
  align?: "start" | "end";
  disabled?: boolean;
  testId?: string;
}

// Renders a compact dropdown button that exports one thread's complete history as Markdown or JSON.
export function ThreadExportMenu({
  thread,
  variant = "button",
  label,
  buttonVariant = "outline",
  align = "end",
  disabled = false,
  testId = "thread-export-trigger",
}: ThreadExportMenuProps) {
  const { t } = useTranslation();
  const { exportingThreadId, runExport } = useThreadExport();
  const busy = exportingThreadId === thread.id;
  const triggerLabel = label ?? t("export.action");

  const triggerButton =
    variant === "icon" ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  data-testid={testId}
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled || busy}
                  aria-label={triggerLabel}
                  className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                />
              }
            />
          }
        >
          {busy ? <Spinner className="size-3.5" /> : <Download />}
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span className="text-ui-sm">{triggerLabel}</span>
        </TooltipContent>
      </Tooltip>
    ) : (
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            data-testid={testId}
            variant={buttonVariant}
            size="sm"
            disabled={disabled || busy}
            className={cn("gap-1.5 text-ui-control")}
          />
        }
      >
        {busy ? (
          <Spinner className="size-3.5" />
        ) : (
          <Download className="size-3.5" />
        )}
        <span>{busy ? t("export.exporting") : triggerLabel}</span>
      </DropdownMenuTrigger>
    );

  return (
    <DropdownMenu>
      {triggerButton}
      <DropdownMenuContent
        align={align}
        side="bottom"
        sideOffset={4}
        className="w-48 rounded-lg border border-border bg-popover p-1 text-popover-foreground"
      >
        <DropdownMenuItem
          data-testid="export-format-markdown"
          disabled={busy}
          onClick={() => void runExport(thread, "markdown")}
          className="gap-2 rounded-md px-2 py-1.5 text-ui-control"
        >
          <FileText className="size-3.5 text-muted-foreground" />
          <span>{t("export.markdownOption")}</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="export-format-json"
          disabled={busy}
          onClick={() => void runExport(thread, "json")}
          className="gap-2 rounded-md px-2 py-1.5 text-ui-control"
        >
          <FileCode2 className="size-3.5 text-muted-foreground" />
          <span>{t("export.jsonOption")}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
