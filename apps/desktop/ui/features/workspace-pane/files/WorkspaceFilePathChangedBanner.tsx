/**
 * Semantic path-changed banner rendered above the editor when a dirty file's disk target was
 * externally deleted, moved/renamed, or replaced by a directory. Preserves the in-memory edit
 * buffer and offers "Save again to original path" (only for deleted files) plus "Discard edits".
 */
import { AlertCircle, AlertTriangle, RotateCcw, Save } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { FileTabPathChangeState } from "./fileEditorModel";

export interface WorkspaceFilePathChangedBannerProps {
  pathChange: FileTabPathChangeState;
  saving: boolean;
  onSaveToOriginalPath: () => void;
  onDiscard: () => void;
}

// Renders the external deletion or directory-replacement recovery banner for a dirty editor buffer.
export function WorkspaceFilePathChangedBanner({
  pathChange,
  saving,
  onSaveToOriginalPath,
  onDiscard,
}: WorkspaceFilePathChangedBannerProps) {
  const { t } = useTranslation();
  const isReplacedByDir = pathChange.reason === "replaced_by_directory";

  return (
    <div
      data-testid="workspace-file-path-changed-banner"
      className="shrink-0 border-b border-border-subtle px-3 py-2"
    >
      <Alert
        variant={isReplacedByDir ? "destructive" : "default"}
        className={cn(
          "flex flex-wrap items-start justify-between gap-2.5 rounded-lg border py-2",
          isReplacedByDir
            ? "border-destructive bg-destructive-surface text-destructive-surface-foreground"
            : "border-warning bg-warning-surface text-warning-surface-foreground",
        )}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2">
          {isReplacedByDir ? (
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
          ) : (
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          )}
          <div className="flex min-w-0 flex-col gap-0.5">
            <AlertTitle
              className={cn(
                "text-ui-sm font-semibold",
                isReplacedByDir
                  ? "text-destructive-surface-foreground"
                  : "text-warning-surface-foreground",
              )}
            >
              {isReplacedByDir
                ? t("files.pathChangedDirectoryTitle")
                : t("files.pathChangedDeletedTitle")}
            </AlertTitle>
            <AlertDescription
              className={cn(
                "text-ui-xs",
                isReplacedByDir
                  ? "text-destructive-surface-foreground"
                  : "text-warning-surface-foreground",
              )}
            >
              {isReplacedByDir
                ? t("files.pathChangedDirectoryDescription")
                : t("files.pathChangedDeletedDescription")}
            </AlertDescription>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {!isReplacedByDir && (
            <Button
              type="button"
              variant="default"
              size="xs"
              data-testid="workspace-file-path-changed-recreate"
              disabled={saving}
              onClick={onSaveToOriginalPath}
              className="gap-1 text-ui-xs"
            >
              <Save className="size-3" />
              <span>{t("files.pathChangedSaveOriginal")}</span>
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="workspace-file-path-changed-discard"
            disabled={saving}
            onClick={onDiscard}
            className={cn(
              "gap-1 bg-card text-ui-xs text-foreground hover:bg-surface-hover",
              isReplacedByDir ? "border-destructive" : "border-warning",
            )}
          >
            <RotateCcw className="size-3" />
            <span>{t("files.pathChangedDiscard")}</span>
          </Button>
        </div>
      </Alert>
    </div>
  );
}
