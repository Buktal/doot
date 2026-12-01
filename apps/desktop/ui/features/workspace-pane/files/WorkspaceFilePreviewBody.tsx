/**
 * Body router for `WorkspaceFilePreviewPane`.
 * Displays loading, error, binary/oversized-image cards, raster images with live dimensions,
 * >8 MiB truncation banners, rendered Markdown, safe sandboxed SVG `<img>`, and `<CodeView>`.
 */
import {
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  FileX2,
  FolderOpen,
  RefreshCw,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { CodeView } from "@/components/code-view";
import { MarkdownContent } from "@/components/markdown/MarkdownContent";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { WorkspaceFileIcon } from "@/components/WorkspaceFileIcon";
import type { FileTabPathChangeState } from "./fileEditorModel";
import {
  type ClassifiedFilePreview,
  formatFileByteSize,
  type PreviewViewMode,
} from "./filePreviewModel";
import { WorkspaceFileOverEditLimitBanner } from "./WorkspaceFileEditorBanners";

export interface WorkspaceFilePreviewBodyProps {
  fileName: string;
  loading: boolean;
  error: string | null;
  missingOnDisk?: FileTabPathChangeState | null;
  overEditLimitReadOnly?: boolean;
  classified: ClassifiedFilePreview | null;
  viewMode: PreviewViewMode;
  wrapLines: boolean;
  imageDimensions: { width: number; height: number } | null;
  onImageDimensionsChange: (dims: { width: number; height: number }) => void;
  onRevealInFileManager: () => void;
  onOpenExternal: () => void;
  onRetryMissing?: () => void;
  onCloseTab?: () => void;
}

// Routes classified file preview states to the appropriate read-only viewer or fallback card.
export function WorkspaceFilePreviewBody({
  fileName,
  loading,
  error,
  missingOnDisk,
  overEditLimitReadOnly = false,
  classified,
  viewMode,
  wrapLines,
  imageDimensions,
  onImageDimensionsChange,
  onRevealInFileManager,
  onOpenExternal,
  onRetryMissing,
  onCloseTab,
}: WorkspaceFilePreviewBodyProps) {
  const { t } = useTranslation();

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-ui-sm text-muted-foreground">
        <Spinner className="size-4" />
        <span>{t("files.loadingPreview")}</span>
      </div>
    );
  }

  if (missingOnDisk) {
    const isDir = missingOnDisk.reason === "replaced_by_directory";
    return (
      <div
        data-testid="workspace-file-preview-missing"
        className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
      >
        <div className="flex w-full max-w-sm flex-col items-center gap-3 rounded-xl border border-border-subtle bg-panel p-6 text-center">
          <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-warning">
            <FileX2 className="size-4" />
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-ui-control font-medium text-foreground">
              {isDir
                ? t("files.pathChangedCleanDirectoryTitle")
                : t("files.pathChangedCleanDeletedTitle")}
            </p>
            <p className="text-ui-sm text-muted-foreground">
              {isDir
                ? t("files.pathChangedCleanDirectoryDescription")
                : t("files.pathChangedCleanDeletedDescription")}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            {onCloseTab && (
              <Button
                type="button"
                size="sm"
                data-testid="workspace-file-missing-close-tab"
                onClick={onCloseTab}
                className="gap-1.5"
              >
                <X className="size-3.5" />
                <span>{t("files.pathChangedCloseTab")}</span>
              </Button>
            )}
            {onRetryMissing && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="workspace-file-missing-retry"
                onClick={onRetryMissing}
                className="gap-1.5"
              >
                <RefreshCw className="size-3.5" />
                <span>{t("files.retry")}</span>
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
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
            onClick={onRevealInFileManager}
          >
            <FolderOpen className="size-3.5" />
            <span>{t("files.revealInFileManager")}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenExternal}
          >
            <ExternalLink className="size-3.5" />
            <span>{t("files.openExternal")}</span>
          </Button>
        </div>
      </div>
    );
  }

  if (!classified) {
    return null;
  }

  if (classified.kind === "binary" || classified.kind === "too_large_image") {
    return (
      <div
        data-testid={`workspace-file-preview-${classified.kind}`}
        className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
      >
        <div className="flex w-full max-w-sm flex-col items-center gap-3 rounded-xl border border-border-subtle bg-panel p-6 text-center">
          <WorkspaceFileIcon name={fileName} kind="file" className="size-8" />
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
              onClick={onOpenExternal}
              className="gap-1.5"
            >
              <ExternalLink className="size-3.5" />
              <span>{t("files.openExternal")}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onRevealInFileManager}
              className="gap-1.5"
            >
              <FolderOpen className="size-3.5" />
              <span>{t("files.revealInFileManager")}</span>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (classified.kind === "image") {
    return (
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
                onImageDimensionsChange({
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
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {classified.truncated ? (
        <div className="shrink-0 border-b border-border-subtle px-3 py-2">
          <Alert className="flex items-center justify-between gap-3 rounded-lg border border-warning bg-warning-surface py-2 text-warning-surface-foreground">
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
              <div className="flex min-w-0 flex-col gap-0.5">
                <AlertTitle className="text-ui-sm font-medium text-warning-surface-foreground">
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
              onClick={onOpenExternal}
              className="shrink-0 gap-1 border-warning bg-card text-ui-xs text-foreground hover:bg-surface-hover"
            >
              <ExternalLink className="size-3" />
              <span>{t("files.openExternal")}</span>
            </Button>
          </Alert>
        </div>
      ) : overEditLimitReadOnly ? (
        <WorkspaceFileOverEditLimitBanner
          byteLength={classified.byteLength}
          onOpenExternal={onOpenExternal}
        />
      ) : null}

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
  );
}
