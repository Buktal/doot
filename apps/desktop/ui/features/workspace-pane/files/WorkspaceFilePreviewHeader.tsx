/**
 * Calm 40px breadcrumb header and preview/edit action toolbar for `WorkspaceFilePreviewPane`.
 * Hosts the one-click file-tree collapse/expand button, path breadcrumbs, read-only preview actions
 * (Rendered/Source toggle, Edit entry gate, wrap, copy, reveal, open external), and explicit edit
 * actions (Save, Discard, Exit Edit, wrap, reveal, open external).
 */
import {
  Check,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FolderOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  RotateCcw,
  Save,
  WrapText,
} from "lucide-react";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import type { HostPlatform } from "@/agent/shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import type { FileTabMode } from "./fileEditorModel";
import type { PreviewViewMode } from "./filePreviewModel";
import { WorkspaceFileIcon } from "./WorkspaceFileIcon";

const SAVE_FILE_SHORTCUT = getShortcutSpec("save-file");

export interface WorkspaceFilePreviewHeaderProps {
  fileName: string;
  segments: readonly string[];
  fileTreeCollapsed: boolean;
  onToggleFileTree: () => void;
  mode: FileTabMode;
  canEdit: boolean;
  overEditLimitReadOnly: boolean;
  dirty: boolean;
  saving: boolean;
  highLineMode: boolean;
  supportsModeToggle: boolean;
  viewMode: PreviewViewMode;
  showingCodeView: boolean;
  wrapLines: boolean;
  canCopyContent: boolean;
  copied: boolean;
  platform: HostPlatform;
  onViewModeChange: (mode: PreviewViewMode) => void;
  onEnterEdit: () => void;
  onSave: () => void;
  onDiscard: () => void;
  onExitEdit: () => void;
  onToggleWrapLines: () => void;
  onCopyContent: () => void;
  onRevealInFileManager: () => void;
  onOpenExternal: () => void;
}

// Renders the calm 40px preview/editor header bar with tree toggle, breadcrumbs, and mode-aware actions.
export function WorkspaceFilePreviewHeader({
  fileName,
  segments,
  fileTreeCollapsed,
  onToggleFileTree,
  mode,
  canEdit,
  overEditLimitReadOnly,
  dirty,
  saving,
  highLineMode,
  supportsModeToggle,
  viewMode,
  showingCodeView,
  wrapLines,
  canCopyContent,
  copied,
  platform,
  onViewModeChange,
  onEnterEdit,
  onSave,
  onDiscard,
  onExitEdit,
  onToggleWrapLines,
  onCopyContent,
  onRevealInFileManager,
  onOpenExternal,
}: WorkspaceFilePreviewHeaderProps) {
  const { t } = useTranslation();
  const isEditing = mode === "edit";
  const saveShortcutLabel = formatShortcutKeys(
    SAVE_FILE_SHORTCUT,
    platform,
  ).join("+");

  return (
    <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-2.5">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid="workspace-files-toggle-tree"
                aria-label={
                  fileTreeCollapsed
                    ? t("files.expandFileTree")
                    : t("files.collapseFileTree")
                }
                aria-pressed={fileTreeCollapsed}
                onClick={onToggleFileTree}
                className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              />
            }
          >
            {fileTreeCollapsed ? (
              <PanelLeftOpen className="size-3.5" />
            ) : (
              <PanelLeftClose className="size-3.5" />
            )}
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span className="text-ui-sm">
              {fileTreeCollapsed
                ? t("files.expandFileTree")
                : t("files.collapseFileTree")}
            </span>
          </TooltipContent>
        </Tooltip>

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

        {highLineMode && !isEditing && (
          <Badge
            variant="secondary"
            className="ml-1.5 h-5 shrink-0 rounded-sm border border-border-subtle bg-surface px-1.5 text-ui-xs font-normal text-muted-foreground"
          >
            {t("files.plainTextHighLineBadge")}
          </Badge>
        )}

        {overEditLimitReadOnly && !isEditing && (
          <Badge
            variant="secondary"
            data-testid="workspace-file-over-edit-limit-badge"
            className="ml-1.5 h-5 shrink-0 rounded-sm border border-border-subtle bg-surface px-1.5 text-ui-xs font-normal text-muted-foreground"
          >
            {t("files.readOnlyOverEditLimitBadge")}
          </Badge>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {isEditing ? (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant={dirty ? "default" : "outline"}
                    size="xs"
                    data-testid="workspace-file-save-button"
                    disabled={!dirty || saving}
                    onClick={onSave}
                    className="gap-1 px-2 text-ui-xs"
                  />
                }
              >
                {saving ? (
                  <Spinner className="size-3" />
                ) : (
                  <Save className="size-3" />
                )}
                <span>
                  {saving ? t("files.savingAction") : t("files.saveAction")}
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <span className="text-ui-sm">
                  {t("files.saveAction")} ({saveShortcutLabel})
                </span>
              </TooltipContent>
            </Tooltip>

            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="workspace-file-discard-button"
              disabled={!dirty || saving}
              onClick={onDiscard}
              className="gap-1 px-2 text-ui-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <RotateCcw className="size-3" />
              <span>{t("files.discardAction")}</span>
            </Button>

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="workspace-file-exit-edit-button"
                    disabled={dirty || saving}
                    onClick={onExitEdit}
                    className="gap-1 px-2 text-ui-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  />
                }
              >
                <Eye className="size-3" />
                <span>{t("files.exitEditAction")}</span>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <span className="text-ui-sm">
                  {dirty
                    ? t("files.exitEditDirtyHint")
                    : t("files.exitEditAction")}
                </span>
              </TooltipContent>
            </Tooltip>
          </>
        ) : (
          <>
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

            {canEdit && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="workspace-file-edit-button"
                onClick={onEnterEdit}
                className="gap-1 px-2 text-ui-xs text-foreground hover:bg-surface-hover"
              >
                <Pencil className="size-3" />
                <span>{t("files.editAction")}</span>
              </Button>
            )}
          </>
        )}

        {(isEditing || showingCodeView) && (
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

        {!isEditing && canCopyContent && (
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
      </div>
    </header>
  );
}
