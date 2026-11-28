/**
 * Semantic conflict banner rendered above the editor when a dirty workspace file diverges from disk
 * (either via external/Agent watcher recheck or explicit CAS save rejection).
 * Surfaces inline Diff toggle, Adopt Disk Version, and explicit Force Overwrite actions.
 */
import {
  AlertTriangle,
  Download,
  GitCompareArrows,
  Upload,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { FileTabConflictState } from "./fileEditorModel";
import { formatFileByteSize } from "./filePreviewModel";

export interface WorkspaceFileConflictBannerProps {
  conflict: FileTabConflictState;
  saving: boolean;
  onToggleDiff: () => void;
  onAdoptDisk: () => void;
  onOverwriteDisk: () => void;
}

// Renders the semantic conflict resolution banner preserving both disk and unsaved local edits.
export function WorkspaceFileConflictBanner({
  conflict,
  saving,
  onToggleDiff,
  onAdoptDisk,
  onOverwriteDisk,
}: WorkspaceFileConflictBannerProps) {
  const { t } = useTranslation();
  const detailHint =
    conflict.diskContent.kind === "binary"
      ? t("files.conflictBinaryHint")
      : conflict.diskContent.kind === "too_large"
        ? t("files.conflictTooLargeHint", {
            limit: formatFileByteSize(conflict.diskContent.limitBytes),
          })
        : null;

  return (
    <div
      data-testid="workspace-file-conflict-banner"
      className="shrink-0 border-b border-border-subtle px-3 py-2"
    >
      <Alert className="flex flex-wrap items-start justify-between gap-2.5 rounded-lg border border-warning bg-warning-surface py-2 text-warning-surface-foreground">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <AlertTitle className="text-ui-sm font-semibold text-warning-surface-foreground">
              {t("files.conflictTitle")}
            </AlertTitle>
            <AlertDescription className="text-ui-xs text-warning-surface-foreground">
              {t("files.conflictDescription")}
            </AlertDescription>
            {detailHint && (
              <span className="text-ui-xs font-medium text-warning-surface-foreground">
                {detailHint}
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="workspace-file-conflict-toggle-diff"
            aria-pressed={conflict.showingDiff}
            disabled={saving}
            onClick={onToggleDiff}
            className="gap-1 border-warning bg-card text-ui-xs text-foreground hover:bg-surface-hover"
          >
            <GitCompareArrows className="size-3" />
            <span>
              {conflict.showingDiff
                ? t("files.conflictHideDiff")
                : t("files.conflictViewDiff")}
            </span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="workspace-file-conflict-adopt-disk"
            disabled={saving}
            onClick={onAdoptDisk}
            className="gap-1 border-warning bg-card text-ui-xs text-foreground hover:bg-surface-hover"
          >
            <Download className="size-3" />
            <span>{t("files.conflictAdoptDisk")}</span>
          </Button>
          <Button
            type="button"
            variant="default"
            size="xs"
            data-testid="workspace-file-conflict-overwrite"
            disabled={saving}
            onClick={onOverwriteDisk}
            className="gap-1 text-ui-xs"
          >
            <Upload className="size-3" />
            <span>{t("files.conflictOverwriteDisk")}</span>
          </Button>
        </div>
      </Alert>
    </div>
  );
}
