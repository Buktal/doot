/**
 * Single-file Git diff viewer pane powered by the unified `@pierre/diffs` `<CodeView>`.
 * Renders header controls (unified/split toggle, line-wrap toggle, stage/unstage, external open),
 * full-context and patch diffs, automatic high-line plain-text fallback, unparseable raw fallback,
 * >8 MiB truncation banners with safe 256 KiB plain-text preview, and binary diff cards.
 */
import {
  AlertCircle,
  AlertTriangle,
  Columns2,
  ExternalLink,
  FileDiff,
  FolderOpen,
  Minus,
  Plus,
  RefreshCw,
  Rows3,
  WrapText,
  X,
} from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type {
  GitChangeEntry,
  GitDiffResult,
  GitDiffScope,
} from "@/agent/types";
import { CodeView } from "@/components/code-view";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  classifyGitDiffView,
  type GitDiffViewStyle,
  getGitChangeBadgeMeta,
  splitChangePath,
} from "@/features/git";
import { formatFileByteSize } from "@/features/workspace-pane/files/filePreviewModel";
import { WorkspaceFileIcon } from "@/features/workspace-pane/files/WorkspaceFileIcon";
import { cn } from "@/lib/utils";

export interface GitDiffViewerPaneProps {
  entry: GitChangeEntry | null;
  scope: GitDiffScope;
  diff: GitDiffResult | null;
  loading: boolean;
  error: string | null;
  diffStyle: GitDiffViewStyle;
  wrapLines: boolean;
  writeLeaseBusy: boolean;
  mutating: boolean;
  onDiffStyleChange: (style: GitDiffViewStyle) => void;
  onToggleWrapLines: () => void;
  onToggleStageEntry: (entry: GitChangeEntry) => void;
  onOpenExternal: (entry: GitChangeEntry) => void;
  onRevealInFileManager: (entry: GitChangeEntry) => void;
  onRetryDiff: () => void;
  onCloseDiff?: () => void;
}

// Displays the selected file's Git diff inside the Changes workbench using the shared `<CodeView>`.
export function GitDiffViewerPane({
  entry,
  scope,
  diff,
  loading,
  error,
  diffStyle,
  wrapLines,
  writeLeaseBusy,
  mutating,
  onDiffStyleChange,
  onToggleWrapLines,
  onToggleStageEntry,
  onOpenExternal,
  onRevealInFileManager,
  onRetryDiff,
  onCloseDiff,
}: GitDiffViewerPaneProps) {
  const { t } = useTranslation();

  const classified = useMemo(
    () => (diff ? classifyGitDiffView(diff) : null),
    [diff],
  );

  if (!entry) {
    return (
      <div
        data-testid="git-diff-empty-selection"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
      >
        <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-muted-foreground">
          <FileDiff className="size-4" />
        </div>
        <p className="text-ui-control font-medium text-foreground">
          {t("git.diffSelectFileTitle")}
        </p>
        <p className="max-w-64 text-ui-sm text-muted-foreground">
          {t("git.diffSelectFileDescription")}
        </p>
      </div>
    );
  }

  const displayPath = entry.workspaceRelativePath ?? entry.path;
  const { fileName, parentDir } = splitChangePath(displayPath);
  const badge = getGitChangeBadgeMeta(entry.kind);
  const isStagedScope = scope === "staged";
  const stageDisabled = writeLeaseBusy || mutating;
  const canOpenWorkspaceFile =
    entry.workspaceRelativePath !== null && entry.kind !== "deleted";
  const stageLabel = isStagedScope ? t("git.unstageFile") : t("git.stageFile");
  const stageTooltip = writeLeaseBusy
    ? t("git.writeLeaseBlockedTooltip")
    : stageLabel;
  const showDiffLayoutControls = classified?.kind === "code_diff";
  const showWrapControl =
    classified?.kind === "code_diff" ||
    classified?.kind === "raw_fallback" ||
    classified?.kind === "truncated";

  return (
    <section
      data-testid="git-diff-viewer-pane"
      aria-label={t("git.diffViewerAriaLabel", { path: displayPath })}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {/* Diff header toolbar: file metadata, status stats, unified/split, wrap, stage, and external open */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <WorkspaceFileIcon
            name={fileName}
            kind="file"
            className="size-3.5 shrink-0"
          />
          <div
            title={displayPath}
            className="flex min-w-0 items-baseline gap-1.5 overflow-hidden"
          >
            <span className="shrink-0 truncate font-mono text-ui-sm font-medium text-foreground">
              {fileName}
            </span>
            {parentDir && (
              <span className="min-w-0 truncate font-mono text-ui-xs text-muted-foreground">
                {parentDir}
              </span>
            )}
          </div>

          <span
            className={cn(
              "shrink-0 font-mono text-ui-xs font-semibold",
              badge.colorClass,
            )}
          >
            {badge.letter}
          </span>

          {!entry.isBinary && (entry.additions > 0 || entry.deletions > 0) && (
            <span className="flex shrink-0 items-center gap-1 font-mono text-ui-xs tabular-nums">
              {entry.additions > 0 && (
                <span className="text-git-added">+{entry.additions}</span>
              )}
              {entry.deletions > 0 && (
                <span className="text-git-deleted">-{entry.deletions}</span>
              )}
            </span>
          )}

          {classified?.kind === "code_diff" && classified.highLineMode && (
            <Badge
              variant="secondary"
              className="h-5 shrink-0 rounded-sm border border-border-subtle bg-surface px-1.5 text-ui-xs font-normal text-muted-foreground"
            >
              {t("files.plainTextHighLineBadge")}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {showDiffLayoutControls && (
            <ToggleGroup
              value={[diffStyle]}
              onValueChange={(next) => {
                const chosen = next[0];
                if (chosen === "unified" || chosen === "split") {
                  onDiffStyleChange(chosen);
                }
              }}
              spacing={0}
              className="rounded-md border border-border-subtle bg-surface p-0.5"
            >
              <ToggleGroupItem
                value="unified"
                data-testid="git-diff-style-unified"
                aria-label={t("git.diffStyleUnified")}
                className={cn(
                  "h-6 gap-1 rounded-sm px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
                  diffStyle === "unified" && "bg-selected text-foreground",
                )}
              >
                <Rows3 className="size-3" />
                <span>{t("git.diffStyleUnified")}</span>
              </ToggleGroupItem>
              <ToggleGroupItem
                value="split"
                data-testid="git-diff-style-split"
                aria-label={t("git.diffStyleSplit")}
                className={cn(
                  "h-6 gap-1 rounded-sm px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
                  diffStyle === "split" && "bg-selected text-foreground",
                )}
              >
                <Columns2 className="size-3" />
                <span>{t("git.diffStyleSplit")}</span>
              </ToggleGroupItem>
            </ToggleGroup>
          )}

          {showWrapControl && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid="git-diff-toggle-wrap"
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

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="git-diff-stage-button"
                  disabled={stageDisabled}
                  onClick={() => onToggleStageEntry(entry)}
                  className="gap-1 px-2 text-ui-xs"
                />
              }
            >
              {isStagedScope ? (
                <Minus className="size-3" />
              ) : (
                <Plus className="size-3" />
              )}
              <span>{stageLabel}</span>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">{stageTooltip}</span>
            </TooltipContent>
          </Tooltip>

          {canOpenWorkspaceFile && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("files.openExternal")}
                    onClick={() => onOpenExternal(entry)}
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
          )}

          {onCloseDiff && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("git.closeDiff")}
                    onClick={onCloseDiff}
                    className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  />
                }
              >
                <X className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <span className="text-ui-sm">{t("git.closeDiff")}</span>
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      </header>

      {/* Diff body router */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {loading ? (
          <div
            data-testid="git-diff-loading"
            className="flex min-h-0 flex-1 items-center justify-center gap-2 text-ui-sm text-muted-foreground"
          >
            <Spinner className="size-4" />
            <span>{t("git.loadingDiff")}</span>
          </div>
        ) : error ? (
          <div
            data-testid="git-diff-error"
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center"
          >
            <AlertCircle className="size-5 text-destructive" />
            <p className="text-ui-control font-medium text-foreground">
              {t("git.diffErrorTitle")}
            </p>
            <p className="max-w-md text-ui-sm text-muted-foreground">{error}</p>
            <div className="mt-1 flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRetryDiff}
                className="gap-1.5"
              >
                <RefreshCw className="size-3.5" />
                <span>{t("files.retry")}</span>
              </Button>
              {canOpenWorkspaceFile && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenExternal(entry)}
                  className="gap-1.5"
                >
                  <ExternalLink className="size-3.5" />
                  <span>{t("files.openExternal")}</span>
                </Button>
              )}
            </div>
          </div>
        ) : !classified ? null : classified.kind === "binary" ? (
          <div
            data-testid="git-diff-binary"
            className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
          >
            <div className="flex w-full max-w-sm flex-col items-center gap-3 rounded-xl border border-border-subtle bg-panel p-6 text-center">
              <WorkspaceFileIcon
                name={fileName}
                kind="file"
                className="size-8"
              />
              <div className="flex flex-col gap-1">
                <p className="break-all text-ui-base font-medium text-foreground">
                  {fileName}
                </p>
                <p className="text-ui-sm text-muted-foreground">
                  {t("git.binaryDiffDescription")}
                </p>
              </div>
              {canOpenWorkspaceFile && (
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => onOpenExternal(entry)}
                    className="gap-1.5"
                  >
                    <ExternalLink className="size-3.5" />
                    <span>{t("files.openExternal")}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onRevealInFileManager(entry)}
                    className="gap-1.5"
                  >
                    <FolderOpen className="size-3.5" />
                    <span>{t("files.revealInFileManager")}</span>
                  </Button>
                </div>
              )}
            </div>
          </div>
        ) : classified.kind === "truncated" ? (
          <div
            data-testid="git-diff-truncated"
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <div className="shrink-0 border-b border-border-subtle px-3 py-2">
              <Alert className="flex items-center justify-between gap-3 rounded-lg border border-warning bg-warning-surface py-2 text-warning-surface-foreground">
                <div className="flex min-w-0 items-start gap-2">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <AlertTitle className="text-ui-sm font-semibold text-warning-surface-foreground">
                      {t("git.truncatedDiffTitle")}
                    </AlertTitle>
                    <AlertDescription className="text-ui-xs text-warning-surface-foreground">
                      {t("git.truncatedDiffDescription", {
                        size: formatFileByteSize(classified.byteLength),
                        limit: formatFileByteSize(classified.limitBytes),
                      })}
                    </AlertDescription>
                  </div>
                </div>
                {canOpenWorkspaceFile && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onOpenExternal(entry)}
                    className="shrink-0 gap-1 border-warning bg-card text-ui-xs text-foreground hover:bg-surface-hover"
                  >
                    <ExternalLink className="size-3" />
                    <span>{t("files.openExternal")}</span>
                  </Button>
                )}
              </Alert>
            </div>
            <div className="doot-code-body min-h-0 flex-1 overflow-auto bg-background px-3.5 py-2.5 font-mono text-foreground">
              <pre
                data-testid="git-diff-truncated-preview"
                className={cn(
                  "m-0 font-mono",
                  wrapLines
                    ? "whitespace-pre-wrap break-words"
                    : "whitespace-pre",
                )}
              >
                {classified.previewText}
              </pre>
            </div>
          </div>
        ) : classified.kind === "empty" ? (
          <div
            data-testid="git-diff-empty-content"
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center"
          >
            <p className="text-ui-control font-medium text-foreground">
              {t("git.emptyDiffTitle")}
            </p>
            <p className="max-w-72 text-ui-sm text-muted-foreground">
              {t("git.emptyDiffDescription")}
            </p>
          </div>
        ) : classified.kind === "raw_fallback" ? (
          <CodeView
            type="diff"
            patch={classified.text}
            wrapLines={wrapLines}
            showFileHeader={false}
          />
        ) : (
          <CodeView
            type="diff"
            fileDiffs={classified.fileDiffs}
            patch={classified.rawPatch}
            diffStyle={diffStyle}
            wrapLines={wrapLines}
            showFileHeader={false}
          />
        )}
      </div>
    </section>
  );
}
