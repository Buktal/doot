/**
 * Multi-type read-only file preview pane for the right workspace sheet.
 * Renders breadcrumb path header + actions and routes code/high-line text, Markdown (rendered/source),
 * safe base64 SVG (`<img>` / source), static raster images, >8 MiB truncated text with 256 KiB prefix,
 * oversized images, and binary files cleanly.
 */
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileCode2,
  FolderOpen,
  WrapText,
  X,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { readWorkspaceFilePreview } from "@/agent/client";
import { openWorkspacePath, revealWorkspacePath } from "@/agent/shell";
import type { Workspace, WorkspaceFilePreview } from "@/agent/types";
import { CodeView } from "@/components/code-view";
import { MarkdownContent } from "@/components/markdown/MarkdownContent";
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
import { cn } from "@/lib/utils";
import {
  classifyWorkspaceFilePreview,
  formatFileByteSize,
  type PreviewViewMode,
  sanitizePreviewErrorMessage,
  splitBreadcrumbSegments,
} from "./filePreviewModel";
import { WorkspaceFileIcon } from "./WorkspaceFileIcon";

export interface WorkspaceFilePreviewPaneProps {
  workspace: Workspace;
  relativePath: string | null;
  refreshNonce: number;
  onClosePreview?: () => void;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

// Renders the read-only preview pane for the currently selected workspace file.
export function WorkspaceFilePreviewPane({
  workspace,
  relativePath,
  refreshNonce,
  onClosePreview,
  onNotice,
  onError,
}: WorkspaceFilePreviewPaneProps) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<WorkspaceFilePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wrapLines, setWrapLines] = useState(false);
  const [viewMode, setViewMode] = useState<PreviewViewMode>("rendered");
  const [copied, setCopied] = useState(false);
  const [imageDimensions, setImageDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);

  // Loads the 8 MiB hard-bounded file preview whenever workspace, path, or refreshNonce changes.
  useEffect(() => {
    void refreshNonce;
    if (!relativePath) {
      setPreview(null);
      setError(null);
      setLoading(false);
      setImageDimensions(null);
      return;
    }

    let active = true;
    setLoading(true);
    setError(null);
    setImageDimensions(null);

    void readWorkspaceFilePreview({
      workspaceId: workspace.id,
      relativePath,
    })
      .then((result) => {
        if (!active) return;
        setPreview(result);
        setLoading(false);
        const nextClassified = classifyWorkspaceFilePreview(result);
        if (
          nextClassified.kind === "markdown" ||
          nextClassified.kind === "svg"
        ) {
          setViewMode(nextClassified.defaultMode);
        }
      })
      .catch((err) => {
        if (!active) return;
        setPreview(null);
        setError(sanitizePreviewErrorMessage(err, workspace.path));
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [refreshNonce, relativePath, workspace.id, workspace.path]);

  const classified = useMemo(
    () => (preview ? classifyWorkspaceFilePreview(preview) : null),
    [preview],
  );
  const segments = useMemo(
    () => (relativePath ? splitBreadcrumbSegments(relativePath) : []),
    [relativePath],
  );
  const fileName = segments[segments.length - 1] ?? "";

  // Copies text/code preview content to the clipboard with brief visual confirmation.
  const handleCopyContent = useCallback(async () => {
    if (!classified) return;
    if (
      classified.kind !== "code" &&
      classified.kind !== "markdown" &&
      classified.kind !== "svg"
    ) {
      return;
    }
    try {
      await navigator.clipboard.writeText(classified.content);
      setCopied(true);
      onNotice?.(t("files.copiedContent"));
      window.setTimeout(() => setCopied(false), 1_500);
    } catch {
      onError?.(t("files.copyFailed"));
    }
  }, [classified, onError, onNotice, t]);

  // Opens the current file in the OS default external application through the host path boundary.
  const handleOpenExternal = useCallback(() => {
    if (!relativePath) return;
    void openWorkspacePath({
      workspaceId: workspace.id,
      relativePath,
    }).catch((err) => {
      onError?.(sanitizePreviewErrorMessage(err, workspace.path));
    });
  }, [onError, relativePath, workspace.id, workspace.path]);

  // Reveals the current file in the OS file manager through the host path boundary.
  const handleRevealInFileManager = useCallback(() => {
    if (!relativePath) return;
    void revealWorkspacePath({
      workspaceId: workspace.id,
      relativePath,
    }).catch((err) => {
      onError?.(sanitizePreviewErrorMessage(err, workspace.path));
    });
  }, [onError, relativePath, workspace.id, workspace.path]);

  if (!relativePath) {
    return (
      <div
        data-testid="workspace-file-preview-empty"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
      >
        <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-muted-foreground">
          <FileCode2 className="size-4" />
        </div>
        <p className="text-ui-control font-medium text-foreground">
          {t("files.previewEmptyTitle")}
        </p>
        <p className="max-w-64 text-ui-sm text-muted-foreground">
          {t("files.previewEmptyDescription")}
        </p>
      </div>
    );
  }

  const supportsModeToggle =
    classified?.kind === "markdown" ||
    (classified?.kind === "svg" && classified.safeDataUrl !== null);
  const showingCodeView =
    classified?.kind === "code" ||
    ((classified?.kind === "markdown" || classified?.kind === "svg") &&
      viewMode === "source");
  const canCopyContent =
    classified?.kind === "code" ||
    classified?.kind === "markdown" ||
    classified?.kind === "svg";

  return (
    <section
      data-testid="workspace-file-preview"
      aria-label={t("files.previewAriaLabel", { path: relativePath })}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {/* Breadcrumb path header and read-only preview action toolbar */}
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
          {classified?.kind === "code" && classified.highLineMode && (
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
                  setViewMode(chosen);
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
                    onClick={() => setWrapLines((prev) => !prev)}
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
                    onClick={() => void handleCopyContent()}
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
                  onClick={handleRevealInFileManager}
                  className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                />
              }
            >
              <FolderOpen className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">
                {t("files.revealInFileManager")}
              </span>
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
                  onClick={handleOpenExternal}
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

      {/* Body router */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {loading ? (
          <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-ui-sm text-muted-foreground">
            <Spinner className="size-4" />
            <span>{t("files.loadingPreview")}</span>
          </div>
        ) : error ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center">
            <AlertCircle className="size-5 text-destructive" />
            <p className="text-ui-control font-medium text-foreground">
              {t("files.previewErrorTitle")}
            </p>
            <p className="max-w-md text-ui-sm text-muted-foreground">{error}</p>
            <div className="mt-1 flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleRevealInFileManager}
              >
                <FolderOpen className="size-3.5" />
                <span>{t("files.revealInFileManager")}</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleOpenExternal}
              >
                <ExternalLink className="size-3.5" />
                <span>{t("files.openExternal")}</span>
              </Button>
            </div>
          </div>
        ) : !classified ? null : classified.kind === "binary" ||
          classified.kind === "too_large_image" ? (
          <div
            data-testid={`workspace-file-preview-${classified.kind}`}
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
                  {classified.kind === "too_large_image"
                    ? t("files.tooLargeImageDescription", {
                        size: formatFileByteSize(classified.byteLength),
                        limit: formatFileByteSize(classified.limitBytes),
                      })
                    : t("files.binaryFileDescription", {
                        size: formatFileByteSize(classified.byteLength),
                        type:
                          classified.mimeType ??
                          classified.extension?.toUpperCase() ??
                          t("files.binaryUnknownType"),
                      })}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  onClick={handleOpenExternal}
                  className="gap-1.5"
                >
                  <ExternalLink className="size-3.5" />
                  <span>{t("files.openExternal")}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleRevealInFileManager}
                  className="gap-1.5"
                >
                  <FolderOpen className="size-3.5" />
                  <span>{t("files.revealInFileManager")}</span>
                </Button>
              </div>
            </div>
          </div>
        ) : classified.kind === "image" ? (
          <div
            data-testid="workspace-file-preview-image"
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-panel p-6">
              <img
                src={classified.dataUrl}
                alt={fileName}
                onLoad={(event) => {
                  const img = event.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setImageDimensions({
                      width: img.naturalWidth,
                      height: img.naturalHeight,
                    });
                  }
                }}
                className="max-h-full max-w-full rounded-lg border border-border-subtle object-contain"
              />
            </div>
            <footer className="flex h-8 shrink-0 items-center justify-between border-t border-border-subtle px-3 font-mono text-ui-xs text-muted-foreground">
              <span>{classified.mimeType}</span>
              <div className="flex items-center gap-3">
                {imageDimensions && (
                  <span>
                    {imageDimensions.width} × {imageDimensions.height}
                  </span>
                )}
                <span>{formatFileByteSize(classified.byteLength)}</span>
              </div>
            </footer>
          </div>
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {classified.truncated && (
              <div className="shrink-0 border-b border-border-subtle px-3 py-2">
                <Alert className="flex items-center justify-between gap-3 rounded-lg border border-warning bg-warning-surface py-2 text-warning-surface-foreground">
                  <div className="flex min-w-0 items-start gap-2">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <AlertTitle className="text-ui-sm font-semibold text-warning-surface-foreground">
                        {t("files.truncatedBannerTitle")}
                      </AlertTitle>
                      <AlertDescription className="text-ui-xs text-warning-surface-foreground">
                        {t("files.truncatedBannerDescription", {
                          size: formatFileByteSize(classified.byteLength),
                          limit: formatFileByteSize(classified.limitBytes),
                        })}
                      </AlertDescription>
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={handleOpenExternal}
                    className="shrink-0 gap-1 border-warning bg-card text-ui-xs text-foreground hover:bg-surface-hover"
                  >
                    <ExternalLink className="size-3" />
                    <span>{t("files.openExternal")}</span>
                  </Button>
                </Alert>
              </div>
            )}

            {classified.kind === "markdown" && viewMode === "rendered" ? (
              <div
                data-testid="workspace-file-preview-markdown"
                className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
              >
                <MarkdownContent content={classified.content} />
              </div>
            ) : classified.kind === "svg" &&
              viewMode === "rendered" &&
              classified.safeDataUrl ? (
              <div
                data-testid="workspace-file-preview-svg"
                className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-panel p-6"
              >
                {/* Security: always render SVG via sandboxed <img> base64 data URI, never inline DOM/HTML. */}
                <img
                  src={classified.safeDataUrl}
                  alt={fileName}
                  className="max-h-full max-w-full rounded-lg border border-border-subtle bg-card p-4 object-contain"
                />
              </div>
            ) : (
              <CodeView
                type="file"
                path={classified.relativePath}
                content={classified.content}
                lineCount={classified.lineCount}
                wrapLines={wrapLines}
                showFileHeader={false}
              />
            )}
          </div>
        )}
      </div>
    </section>
  );
}
