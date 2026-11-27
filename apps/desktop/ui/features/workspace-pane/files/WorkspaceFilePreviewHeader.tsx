/**
 * Breadcrumb header and read-only action toolbar for `WorkspaceFilePreviewPane`.
 * Renders path breadcrumbs, high-line badge, rendered/source mode toggle, wrap toggle,
 * copy content, reveal in OS file manager, open external, and close preview controls.
 */
import {
  Check,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FolderOpen,
  WrapText,
  X,
} from "lucide-react";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { PreviewViewMode } from "./filePreviewModel";
import { WorkspaceFileIcon } from "./WorkspaceFileIcon";

export interface WorkspaceFilePreviewHeaderProps {
  fileName: string;
  segments: readonly string[];
  highLineMode: boolean;
  supportsModeToggle: boolean;
  viewMode: PreviewViewMode;
  showingCodeView: boolean;
  wrapLines: boolean;
  canCopyContent: boolean;
  copied: boolean;
  onViewModeChange: (mode: PreviewViewMode) => void;
  onToggleWrapLines: () => void;
  onCopyContent: () => void;
  onRevealInFileManager: () => void;
  onOpenExternal: () => void;
  onClosePreview?: () => void;
}

// Renders the preview pane header bar with path breadcrumbs and read-only file actions.
export function WorkspaceFilePreviewHeader({
  fileName,
  segments,
  highLineMode,
  supportsModeToggle,
  viewMode,
  showingCodeView,
  wrapLines,
  canCopyContent,
  copied,
  onViewModeChange,
  onToggleWrapLines,
  onCopyContent,
  onRevealInFileManager,
  onOpenExternal,
  onClosePreview,
}: WorkspaceFilePreviewHeaderProps) {
  const { t } = useTranslation();

  return (
    <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1">
        <WorkspaceFileIcon
          name={fileName}
          kind="file"
          className="size-3.5 shrink-0"
        />
        <nav
          aria-label={t("files.breadcrumbLabel")}
          className="flex min-w-0 items-center gap-1 whitespace-nowrap"
        >
          {segments.map((segment, index) => {
            const isLeaf = index === segments.length - 1;
            const cumulativeKey = segments.slice(0, index + 1).join("/");
            return (
              <Fragment key={cumulativeKey}>
                {index > 0 && (
                  <ChevronRight className="size-3 shrink-0 text-subtle-foreground" />
                )}
                <span
                  className={cn(
                    "font-mono text-ui-sm",
                    isLeaf
                      ? "font-medium text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {segment}
                </span>
              </Fragment>
            );
          })}
        </nav>
        {highLineMode && (
          <Badge
            variant="secondary"
            className="ml-1.5 h-5 shrink-0 rounded-sm border border-border-subtle bg-surface px-1.5 text-ui-xs font-normal text-muted-foreground"
          >
            {t("files.plainTextHighLineBadge")}
          </Badge>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {supportsModeToggle && (
          <ToggleGroup
            value={[viewMode]}
            onValueChange={(next) => {
              const chosen = next[0];
              if (chosen === "rendered" || chosen === "source") {
                onViewModeChange(chosen);
              }
            }}
            spacing={0}
            className="rounded-md border border-border-subtle bg-surface p-0.5"
          >
            <ToggleGroupItem
              value="rendered"
              aria-label={t("files.modeRendered")}
              className={cn(
                "h-6 gap-1 rounded-sm px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
                viewMode === "rendered" && "bg-selected text-foreground",
              )}
            >
              <Eye className="size-3" />
              <span>{t("files.modeRendered")}</span>
            </ToggleGroupItem>
            <ToggleGroupItem
              value="source"
              aria-label={t("files.modeSource")}
              className={cn(
                "h-6 gap-1 rounded-sm px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
                viewMode === "source" && "bg-selected text-foreground",
              )}
            >
              <Code2 className="size-3" />
              <span>{t("files.modeSource")}</span>
            </ToggleGroupItem>
          </ToggleGroup>
        )}

        {showingCodeView && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("files.toggleWrap")}
                  aria-pressed={wrapLines}
                  onClick={onToggleWrapLines}
                  className={cn(
                    "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    wrapLines && "bg-selected text-foreground",
                  )}
                />
              }
            >
              <WrapText className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">{t("files.toggleWrap")}</span>
            </TooltipContent>
          </Tooltip>
        )}

        {canCopyContent && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("files.copyContent")}
                  onClick={onCopyContent}
                  className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                />
              }
            >
              {copied ? (
                <Check className="size-3.5 text-success" />
              ) : (
                <Copy className="size-3.5" />
              )}
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">{t("files.copyContent")}</span>
            </TooltipContent>
          </Tooltip>
        )}

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("files.revealInFileManager")}
                onClick={onRevealInFileManager}
                className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              />
            }
          >
            <FolderOpen className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span className="text-ui-sm">{t("files.revealInFileManager")}</span>
          </TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("files.openExternal")}
                onClick={onOpenExternal}
                className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              />
            }
          >
            <ExternalLink className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span className="text-ui-sm">{t("files.openExternal")}</span>
          </TooltipContent>
        </Tooltip>

        {onClosePreview && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("files.closePreview")}
                  onClick={onClosePreview}
                  className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                />
              }
            >
              <X className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">{t("files.closePreview")}</span>
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </header>
  );
}
