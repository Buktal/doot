/**
 * Inline conflict Diff view mounted inside `WorkspaceFilePreviewPane` when the user toggles
 * "View Diff" on a conflicted file tab. Reuses the unified `@pierre/diffs` `<CodeView>` Diff
 * engine to compare the authoritative disk version against the user's unsaved editor buffer,
 * with graceful semantic fallback cards when disk became binary, >2 MiB, or text-identical.
 */

import type { WorkspaceLineEnding } from "@pamu/contracts";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Columns2,
  FileCode2,
  Rows2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { CodeView } from "@/components/code-view";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { buildConflictDiffModel } from "./fileConflictDiff";
import type { FileTabConflictState } from "./fileEditorModel";
import { formatFileByteSize } from "./filePreviewModel";

export interface WorkspaceFileConflictDiffViewProps {
  relativePath: string;
  conflict: FileTabConflictState;
  draftContent: string;
  baseHasUtf8Bom: boolean;
  baseLineEnding: WorkspaceLineEnding;
  wrapLines: boolean;
  onCloseDiff: () => void;
}

// Renders the inline `<CodeView>` conflict diff (or non-diffable fallback card) comparing disk vs local unsaved text.
export function WorkspaceFileConflictDiffView({
  relativePath,
  conflict,
  draftContent,
  baseHasUtf8Bom,
  baseLineEnding,
  wrapLines,
  onCloseDiff,
}: WorkspaceFileConflictDiffViewProps) {
  const { t } = useTranslation();
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("unified");

  const classified = useMemo(
    () =>
      buildConflictDiffModel({
        relativePath,
        conflict,
        draftContent,
        baseHasUtf8Bom,
        baseLineEnding,
      }),
    [baseHasUtf8Bom, baseLineEnding, conflict, draftContent, relativePath],
  );

  return (
    <div
      data-testid="workspace-file-conflict-diff-view"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-panel px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-ui-xs font-medium text-muted-foreground">
            {t("files.conflictDiffLegend")}
          </span>
          {classified.kind === "code_diff" && classified.highLineMode && (
            <Badge
              variant="secondary"
              className="h-5 shrink-0 rounded-sm border border-border-subtle bg-surface px-1.5 text-ui-xs font-normal text-muted-foreground"
            >
              {t("files.plainTextHighLineBadge")}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {classified.kind === "code_diff" && (
            <ToggleGroup
              value={[diffStyle]}
              onValueChange={(next) => {
                const chosen = next[0];
                if (chosen === "unified" || chosen === "split") {
                  setDiffStyle(chosen);
                }
              }}
              spacing={0}
              className="rounded-md border border-border-subtle bg-surface p-0.5"
            >
              <ToggleGroupItem
                value="unified"
                aria-label={t("files.conflictDiffUnified")}
                className={cn(
                  "h-6 gap-1 rounded-sm px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
                  diffStyle === "unified" && "bg-selected text-foreground",
                )}
              >
                <Rows2 className="size-3" />
                <span>{t("files.conflictDiffUnified")}</span>
              </ToggleGroupItem>
              <ToggleGroupItem
                value="split"
                aria-label={t("files.conflictDiffSplit")}
                className={cn(
                  "h-6 gap-1 rounded-sm px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
                  diffStyle === "split" && "bg-selected text-foreground",
                )}
              >
                <Columns2 className="size-3" />
                <span>{t("files.conflictDiffSplit")}</span>
              </ToggleGroupItem>
            </ToggleGroup>
          )}

          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="workspace-file-conflict-back-to-editor"
            onClick={onCloseDiff}
            className="gap-1 px-2 text-ui-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          >
            <ArrowLeft className="size-3" />
            <span>{t("files.conflictDiffBackToEditor")}</span>
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {classified.kind === "binary" ? (
          <div
            data-testid="workspace-file-conflict-diff-binary"
            className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
          >
            <div className="flex w-full max-w-md flex-col items-center gap-2.5 rounded-xl border border-border-subtle bg-panel p-6 text-center">
              <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-warning">
                <FileCode2 className="size-4" />
              </div>
              <p className="text-ui-control font-medium text-foreground">
                {t("files.conflictDiffBinaryTitle")}
              </p>
              <p className="text-ui-sm text-muted-foreground">
                {t("files.conflictDiffBinaryDescription", {
                  size: formatFileByteSize(classified.byteLength),
                })}
              </p>
            </div>
          </div>
        ) : classified.kind === "too_large" ? (
          <div
            data-testid="workspace-file-conflict-diff-too-large"
            className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
          >
            <div className="flex w-full max-w-md flex-col items-center gap-2.5 rounded-xl border border-border-subtle bg-panel p-6 text-center">
              <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-warning">
                <AlertTriangle className="size-4" />
              </div>
              <p className="text-ui-control font-medium text-foreground">
                {t("files.conflictDiffTooLargeTitle")}
              </p>
              <p className="text-ui-sm text-muted-foreground">
                {t("files.conflictDiffTooLargeDescription", {
                  size: formatFileByteSize(classified.byteLength),
                  limit: formatFileByteSize(classified.limitBytes),
                })}
              </p>
            </div>
          </div>
        ) : classified.kind === "identical" ? (
          <div
            data-testid="workspace-file-conflict-diff-identical"
            className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
          >
            <div className="flex w-full max-w-md flex-col items-center gap-2.5 rounded-xl border border-border-subtle bg-panel p-6 text-center">
              <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-success">
                <CheckCircle2 className="size-4" />
              </div>
              <p className="text-ui-control font-medium text-foreground">
                {t("files.conflictDiffIdenticalTitle")}
              </p>
              <p className="text-ui-sm text-muted-foreground">
                {t("files.conflictDiffIdenticalDescription")}
              </p>
            </div>
          </div>
        ) : (
          <CodeView
            type="diff"
            fileDiff={classified.fileDiff}
            patch={classified.fallbackPatch}
            diffStyle={diffStyle}
            wrapLines={wrapLines}
            showFileHeader={false}
          />
        )}
      </div>
    </div>
  );
}
