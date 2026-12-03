/**
 * Inline expandable unified diff inspector rendered beneath one file row inside
 * `CheckpointRestoreDialog`. Supports switching between `restore_preview` (current disk -> pre-turn
 * `before`) and `turn` (`before` -> `after`), powered by `@pierre/diffs` `<CodeView type="diff" />`
 * with explicit handling for loading, retryable errors, binary files, and 8 MiB truncation.
 */
import type {
  CheckpointDiffMode,
  CheckpointDiffResult,
  CheckpointRestorePreviewFile,
} from "@pamu/contracts";
import { AlertCircle, AlertTriangle, RefreshCw } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { CodeView } from "@/components/code-view/CodeView";
import { EmptyState } from "@/components/EmptyState";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { StatusAlert } from "@/components/StatusAlert";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { formatByteSize } from "@/lib/format";
import { cn } from "@/lib/utils";
import { classifyCheckpointDiff, splitCheckpointPath } from "./checkpointModel";

export interface CheckpointRestoreInlineDiffProps {
  file: CheckpointRestorePreviewFile;
  mode: CheckpointDiffMode;
  diff: CheckpointDiffResult | null;
  loading: boolean;
  error: string | null;
  onModeChange: (mode: CheckpointDiffMode) => void;
  onRetry: () => void;
}

// Formats a byte count using binary IEC units with clean integer MiB display when exact.
function formatInlineDiffBytes(bytes: number): string {
  const mib = 1024 * 1024;
  if (bytes >= mib && bytes % mib === 0) {
    return `${bytes / mib} MiB`;
  }
  return formatByteSize(bytes, { maxUnit: "M" });
}

// Renders the mode switcher bar toggling between restore impact (`disk -> before`) and turn changes (`before -> after`).
function InlineDiffModeToolbar({
  mode,
  onModeChange,
}: {
  mode: CheckpointDiffMode;
  onModeChange: (mode: CheckpointDiffMode) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-panel px-3 py-2">
      <ToggleGroup
        data-testid="checkpoint-restore-inline-diff-mode"
        value={[mode]}
        onValueChange={(next) => {
          const chosen = next[0];
          if (chosen === "restore_preview" || chosen === "turn") {
            onModeChange(chosen);
          }
        }}
        spacing={0}
        className="rounded-lg border border-border-subtle bg-surface p-0.5"
      >
        <ToggleGroupItem
          value="restore_preview"
          className={cn(
            "h-6 rounded-md px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
            mode === "restore_preview" && "bg-selected text-foreground",
          )}
        >
          {t("checkpoints.restoreDiffModeImpact")}
        </ToggleGroupItem>
        <ToggleGroupItem
          value="turn"
          className={cn(
            "h-6 rounded-md px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
            mode === "turn" && "bg-selected text-foreground",
          )}
        >
          {t("checkpoints.restoreDiffModeTurn")}
        </ToggleGroupItem>
      </ToggleGroup>
    </div>
  );
}

// Renders the inline binary file notice when textual diffing is unavailable.
function InlineDiffBinaryView({ fileName }: { fileName: string }) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="checkpoint-restore-inline-diff-binary"
      className="px-4 py-4"
    >
      <EmptyState
        compact
        icon={
          <WorkspaceFileIcon name={fileName} kind="file" className="size-4" />
        }
        title={t("checkpoints.diffBinaryTitle")}
        description={t("checkpoints.diffBinaryDescription", {
          name: fileName,
        })}
        className="rounded-lg border border-border-subtle bg-panel p-4"
      />
    </div>
  );
}

// Renders the 8 MiB truncation warning banner and safe monospace preview for oversized inline diffs.
function InlineDiffTruncatedView({
  previewText,
  totalBytes,
  limitBytes,
}: {
  previewText: string;
  totalBytes: number;
  limitBytes: number;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="checkpoint-restore-inline-diff-truncated"
      className="flex flex-col"
    >
      <div className="border-b border-border-subtle p-2.5">
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          title={t("checkpoints.diffTruncatedTitle")}
          description={t("checkpoints.diffTruncatedDescription", {
            size: formatInlineDiffBytes(totalBytes),
            limit: formatInlineDiffBytes(limitBytes),
          })}
        />
      </div>
      <div className="pamu-code-body max-h-64 overflow-auto bg-background px-3 py-2 font-mono text-foreground">
        <pre className="m-0 whitespace-pre font-mono">{previewText}</pre>
      </div>
    </div>
  );
}

// Renders the classified body inside the inline diff container (loading, error, binary, truncated, empty, or CodeView).
function InlineDiffBody({
  file,
  diff,
  loading,
  error,
  onRetry,
}: {
  file: CheckpointRestorePreviewFile;
  diff: CheckpointDiffResult | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const { fileName } = splitCheckpointPath(file.path);
  const classified = useMemo(
    () => (diff ? classifyCheckpointDiff(diff, file) : null),
    [diff, file],
  );

  if (loading) {
    return (
      <div
        data-testid="checkpoint-restore-inline-diff-loading"
        className="flex items-center justify-center gap-2 px-4 py-6 text-ui-sm text-muted-foreground"
      >
        <Spinner className="size-3.5" />
        <span>{t("checkpoints.diffLoading")}</span>
      </div>
    );
  }
  if (error) {
    return (
      <EmptyState
        compact
        data-testid="checkpoint-restore-inline-diff-error"
        icon={<AlertCircle className="size-4 text-destructive" />}
        title={t("checkpoints.diffErrorTitle")}
        description={error}
        action={
          <Button type="button" variant="outline" size="xs" onClick={onRetry}>
            <RefreshCw />
            <span>{t("checkpoints.diffRetry")}</span>
          </Button>
        }
        className="py-5"
      />
    );
  }
  if (!classified) return null;
  if (classified.kind === "binary") {
    return <InlineDiffBinaryView fileName={fileName} />;
  }
  if (classified.kind === "truncated") {
    return (
      <InlineDiffTruncatedView
        previewText={classified.previewText}
        totalBytes={classified.totalBytes}
        limitBytes={classified.limitBytes}
      />
    );
  }
  if (classified.kind === "empty") {
    return (
      <EmptyState
        compact
        data-testid="checkpoint-restore-inline-diff-empty"
        title={t("checkpoints.diffEmptyTitle")}
        description={t("checkpoints.diffEmptyDescription")}
        className="py-5"
      />
    );
  }
  return (
    <div className="max-h-72 overflow-auto">
      <CodeView
        type="diff"
        fileDiffs={
          classified.kind === "code_diff" ? classified.fileDiffs : undefined
        }
        patch={
          classified.kind === "code_diff"
            ? classified.rawPatch
            : classified.text
        }
        diffStyle="unified"
        showFileHeader={false}
      />
    </div>
  );
}

// Expandable inline diff panel embedded directly under a restore preview file row.
export function CheckpointRestoreInlineDiff({
  file,
  mode,
  diff,
  loading,
  error,
  onModeChange,
  onRetry,
}: CheckpointRestoreInlineDiffProps) {
  return (
    <div
      data-testid="checkpoint-restore-inline-diff"
      className="border-t border-border-subtle bg-background"
    >
      <InlineDiffModeToolbar mode={mode} onModeChange={onModeChange} />
      <InlineDiffBody
        file={file}
        diff={diff}
        loading={loading}
        error={error}
        onRetry={onRetry}
      />
    </div>
  );
}
