/**
 * Modal single-file turn diff reviewer powered by the unified `@pierre/diffs` `<CodeView>`.
 * Fetches bounded (`<= 8 MiB`) turn diffs via `agent_get_checkpoint_diff(mode: "turn")`,
 * handles loading, retryable errors, binary notices, 8 MiB truncation warnings, and unified/split toggling.
 */
import type {
  CheckpointDiffRequest,
  CheckpointDiffResult,
  CheckpointFileSummary,
} from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  Columns2,
  RefreshCw,
  Rows2,
  WrapText,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCheckpointDiff } from "@/agent/client";
import { Button } from "@/components/Button";
import { CodeView } from "@/components/code-view/CodeView";
import { EmptyState } from "@/components/EmptyState";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { extractErrorMessage } from "@/i18n";
import { formatByteSize } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  classifyCheckpointDiff,
  getCheckpointFileKindBadge,
  splitCheckpointPath,
} from "./checkpointModel";

export type CheckpointDiffFetcher = (
  request: CheckpointDiffRequest,
) => Promise<CheckpointDiffResult>;

export interface CheckpointDiffDialogBodyProps {
  file: CheckpointFileSummary;
  diff: CheckpointDiffResult | null;
  loading: boolean;
  error: string | null;
  diffStyle: "unified" | "split";
  wrapLines: boolean;
  onDiffStyleChange: (style: "unified" | "split") => void;
  onToggleWrapLines: () => void;
  onRetry: () => void;
  onClose: () => void;
}

export interface CheckpointDiffDialogProps {
  open: boolean;
  threadId: string;
  turnId: string;
  file: CheckpointFileSummary | null;
  onOpenChange: (open: boolean) => void;
  /** Optional injectable diff fetcher for isolated component tests (defaults to `getCheckpointDiff`). */
  fetchDiff?: CheckpointDiffFetcher;
}

// Fetches one file's bounded `before -> after` turn checkpoint diff via the runtime transport seam.
export function fetchTurnCheckpointDiff(
  params: { threadId: string; turnId: string; path: string },
  fetcher: CheckpointDiffFetcher = getCheckpointDiff,
): Promise<CheckpointDiffResult> {
  return fetcher({
    threadId: params.threadId,
    turnId: params.turnId,
    mode: "turn",
    scope: "turn",
    path: params.path,
  });
}

// Formats a byte count using binary IEC units (`B`, `KiB`, `MiB`) with clean integer MiB labels when exact.
function formatDiffByteSize(bytes: number): string {
  const mib = 1024 * 1024;
  if (bytes >= mib && bytes % mib === 0) {
    return `${bytes / mib} MiB`;
  }
  return formatByteSize(bytes, { maxUnit: "M" });
}

// Renders the toolbar controls for switching unified/split diff layout and line wrapping.
function CheckpointDiffToolbar({
  showLayoutToggle,
  showWrapToggle,
  highLineMode,
  diffStyle,
  wrapLines,
  onDiffStyleChange,
  onToggleWrapLines,
}: {
  showLayoutToggle: boolean;
  showWrapToggle: boolean;
  highLineMode: boolean;
  diffStyle: "unified" | "split";
  wrapLines: boolean;
  onDiffStyleChange: (style: "unified" | "split") => void;
  onToggleWrapLines: () => void;
}) {
  const { t } = useTranslation();
  if (!showLayoutToggle && !showWrapToggle && !highLineMode) return null;

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {highLineMode && (
        <StatusBadge tone="neutral" className="font-normal">
          {t("checkpoints.diffHighLineBadge")}
        </StatusBadge>
      )}
      {showLayoutToggle && (
        <ToggleGroup
          data-testid="checkpoint-diff-style-toggle"
          value={[diffStyle]}
          onValueChange={(next) => {
            const chosen = next[0];
            if (chosen === "unified" || chosen === "split") {
              onDiffStyleChange(chosen);
            }
          }}
          spacing={0}
          className="rounded-lg border border-border-subtle bg-surface p-0.5"
        >
          <ToggleGroupItem
            value="unified"
            aria-label={t("checkpoints.diffStyleUnified")}
            className={cn(
              "h-6 gap-1 rounded-md px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
              diffStyle === "unified" && "bg-selected text-foreground",
            )}
          >
            <Rows2 className="size-3" />
            <span>{t("checkpoints.diffStyleUnified")}</span>
          </ToggleGroupItem>
          <ToggleGroupItem
            value="split"
            aria-label={t("checkpoints.diffStyleSplit")}
            className={cn(
              "h-6 gap-1 rounded-md px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
              diffStyle === "split" && "bg-selected text-foreground",
            )}
          >
            <Columns2 className="size-3" />
            <span>{t("checkpoints.diffStyleSplit")}</span>
          </ToggleGroupItem>
        </ToggleGroup>
      )}
      {showWrapToggle && (
        <Button
          type="button"
          variant={wrapLines ? "secondary" : "ghost"}
          size="xs"
          aria-pressed={wrapLines}
          data-testid="checkpoint-diff-wrap-toggle"
          onClick={onToggleWrapLines}
          className="gap-1"
        >
          <WrapText className="size-3" />
          <span>{t("checkpoints.diffWrapLines")}</span>
        </Button>
      )}
    </div>
  );
}

// Renders the binary-file notice inside the checkpoint diff dialog when text diffing is unsupported.
function CheckpointDiffBinaryView({ fileName }: { fileName: string }) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="checkpoint-diff-binary"
      className="flex min-h-56 flex-1 items-center justify-center p-6"
    >
      <EmptyState
        compact
        icon={
          <WorkspaceFileIcon name={fileName} kind="file" className="size-5" />
        }
        title={t("checkpoints.diffBinaryTitle")}
        description={t("checkpoints.diffBinaryDescription", { name: fileName })}
        className="w-full max-w-md flex-none rounded-xl border border-border-subtle bg-panel p-6"
      />
    </div>
  );
}

// Renders the 8 MiB truncation warning banner and safe monospace preview for oversized diffs.
function CheckpointDiffTruncatedView({
  previewText,
  totalBytes,
  limitBytes,
  wrapLines,
}: {
  previewText: string;
  totalBytes: number;
  limitBytes: number;
  wrapLines: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="checkpoint-diff-truncated"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <div className="shrink-0 border-b border-border-subtle p-3">
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          title={t("checkpoints.diffTruncatedTitle")}
          description={t("checkpoints.diffTruncatedDescription", {
            size: formatDiffByteSize(totalBytes),
            limit: formatDiffByteSize(limitBytes),
          })}
        />
      </div>
      <div className="pamu-code-body min-h-0 flex-1 overflow-auto bg-background px-3.5 py-2.5 font-mono text-foreground">
        <pre
          data-testid="checkpoint-diff-truncated-preview"
          className={cn(
            "m-0 font-mono",
            wrapLines ? "whitespace-pre-wrap break-words" : "whitespace-pre",
          )}
        >
          {previewText}
        </pre>
      </div>
    </div>
  );
}

// Renders the classified diff content area (loading, error, binary, truncated, empty, or `<CodeView>`).
function CheckpointDiffContentArea({
  fileName,
  diff,
  file,
  loading,
  error,
  diffStyle,
  wrapLines,
  onRetry,
}: {
  fileName: string;
  file: CheckpointFileSummary;
  diff: CheckpointDiffResult | null;
  loading: boolean;
  error: string | null;
  diffStyle: "unified" | "split";
  wrapLines: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const classified = useMemo(
    () => (diff ? classifyCheckpointDiff(diff, file) : null),
    [diff, file],
  );

  if (loading) {
    return (
      <div
        data-testid="checkpoint-diff-loading"
        className="flex min-h-56 flex-1 items-center justify-center gap-2 text-ui-sm text-muted-foreground"
      >
        <Spinner className="size-4" />
        <span>{t("checkpoints.diffLoading")}</span>
      </div>
    );
  }

  if (error) {
    return (
      <EmptyState
        compact
        data-testid="checkpoint-diff-error"
        icon={<AlertCircle className="size-4 text-destructive" />}
        title={t("checkpoints.diffErrorTitle")}
        description={error}
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="checkpoint-diff-retry"
            onClick={onRetry}
          >
            <RefreshCw />
            <span>{t("checkpoints.diffRetry")}</span>
          </Button>
        }
        className="min-h-56 flex-1"
      />
    );
  }

  if (!classified) return null;
  if (classified.kind === "binary") {
    return <CheckpointDiffBinaryView fileName={fileName} />;
  }
  if (classified.kind === "truncated") {
    return (
      <CheckpointDiffTruncatedView
        previewText={classified.previewText}
        totalBytes={classified.totalBytes}
        limitBytes={classified.limitBytes}
        wrapLines={wrapLines}
      />
    );
  }
  if (classified.kind === "empty") {
    return (
      <EmptyState
        compact
        data-testid="checkpoint-diff-empty"
        title={t("checkpoints.diffEmptyTitle")}
        description={t("checkpoints.diffEmptyDescription")}
        className="min-h-56 flex-1"
      />
    );
  }
  if (classified.kind === "raw_fallback") {
    return (
      <CodeView
        type="diff"
        patch={classified.text}
        wrapLines={wrapLines}
        showFileHeader={false}
      />
    );
  }

  return (
    <CodeView
      type="diff"
      fileDiffs={classified.fileDiffs}
      patch={classified.rawPatch}
      diffStyle={diffStyle}
      wrapLines={wrapLines}
      showFileHeader={false}
    />
  );
}

// Renders the diff dialog header with file icon, path, change stats, and layout/wrap toolbar.
function CheckpointDiffHeader({
  file,
  fileName,
  parentDir,
  classified,
  diffStyle,
  wrapLines,
  onDiffStyleChange,
  onToggleWrapLines,
}: {
  file: CheckpointFileSummary;
  fileName: string;
  parentDir: string | null;
  classified: ReturnType<typeof classifyCheckpointDiff> | null;
  diffStyle: "unified" | "split";
  wrapLines: boolean;
  onDiffStyleChange: (style: "unified" | "split") => void;
  onToggleWrapLines: () => void;
}) {
  const { t } = useTranslation();
  const kindBadge = getCheckpointFileKindBadge(file.kind);
  const showLayoutToggle = classified?.kind === "code_diff";
  const showWrapToggle =
    classified?.kind === "code_diff" ||
    classified?.kind === "raw_fallback" ||
    classified?.kind === "truncated";

  return (
    <DialogHeader className="shrink-0 gap-1 border-b border-border-subtle px-5 py-4 pr-12">
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <WorkspaceFileIcon
            name={fileName}
            kind="file"
            className="size-4 shrink-0"
          />
          <AppDialogTitle className="truncate text-ui-lg font-semibold">
            {fileName}
          </AppDialogTitle>
          {parentDir && (
            <span className="min-w-0 truncate font-mono text-ui-xs text-muted-foreground">
              {parentDir}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-ui-xs tabular-nums">
          <span
            title={t(kindBadge.labelKey)}
            className={cn("font-semibold", kindBadge.colorClass)}
          >
            {kindBadge.letter}
          </span>
          {file.isBinary ? (
            <span className="text-subtle-foreground">
              {t("checkpoints.binaryShort")}
            </span>
          ) : (
            <>
              <span className="text-git-added">+{file.additions}</span>
              <span className="text-git-deleted">-{file.deletions}</span>
            </>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <AppDialogDescription className="truncate">
          {file.oldPath
            ? `${t("checkpoints.diffDialogDescription")} · ${t("checkpoints.renamedFrom", { oldPath: file.oldPath })}`
            : t("checkpoints.diffDialogDescription")}
        </AppDialogDescription>
        <CheckpointDiffToolbar
          showLayoutToggle={showLayoutToggle}
          showWrapToggle={showWrapToggle}
          highLineMode={Boolean(
            classified?.kind === "code_diff" && classified.highLineMode,
          )}
          diffStyle={diffStyle}
          wrapLines={wrapLines}
          onDiffStyleChange={onDiffStyleChange}
          onToggleWrapLines={onToggleWrapLines}
        />
      </div>
    </DialogHeader>
  );
}

// Pure dialog body for reviewing one turn checkpoint file diff, exported for deterministic unit/SSR testing.
export function CheckpointDiffDialogBody({
  file,
  diff,
  loading,
  error,
  diffStyle,
  wrapLines,
  onDiffStyleChange,
  onToggleWrapLines,
  onRetry,
  onClose,
}: CheckpointDiffDialogBodyProps) {
  const { t } = useTranslation();
  const { fileName, parentDir } = splitCheckpointPath(file.path);
  const classified = useMemo(
    () =>
      diff && !loading && !error ? classifyCheckpointDiff(diff, file) : null,
    [diff, error, file, loading],
  );

  return (
    <div
      data-testid="checkpoint-diff-dialog-body"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <CheckpointDiffHeader
        file={file}
        fileName={fileName}
        parentDir={parentDir}
        classified={classified}
        diffStyle={diffStyle}
        wrapLines={wrapLines}
        onDiffStyleChange={onDiffStyleChange}
        onToggleWrapLines={onToggleWrapLines}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        <CheckpointDiffContentArea
          fileName={fileName}
          file={file}
          diff={diff}
          loading={loading}
          error={error}
          diffStyle={diffStyle}
          wrapLines={wrapLines}
          onRetry={onRetry}
        />
      </div>

      <div className="flex shrink-0 items-center justify-end border-t border-border-subtle bg-panel px-5 py-3">
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          {t("checkpoints.diffClose")}
        </Button>
      </div>
    </div>
  );
}

// Controlled modal dialog fetching and rendering a single file's turn checkpoint diff on demand.
export function CheckpointDiffDialog({
  open,
  threadId,
  turnId,
  file,
  onOpenChange,
  fetchDiff = getCheckpointDiff,
}: CheckpointDiffDialogProps) {
  const { t } = useTranslation();
  const [diff, setDiff] = useState<CheckpointDiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("unified");
  const [wrapLines, setWrapLines] = useState(false);
  const requestIdRef = useRef(0);

  const filePath = file?.path ?? null;
  const isBinary = file?.isBinary ?? false;

  const loadDiff = useCallback(() => {
    if (!open || !filePath) return;
    requestIdRef.current += 1;
    const activeRequestId = requestIdRef.current;

    if (isBinary) {
      setLoading(false);
      setError(null);
      setDiff({
        threadId,
        turnId,
        mode: "turn",
        path: filePath,
        diff: "",
        truncated: false,
        totalBytes: 0,
      });
      return;
    }

    setLoading(true);
    setError(null);
    setDiff(null);

    void fetchTurnCheckpointDiff(
      { threadId, turnId, path: filePath },
      fetchDiff,
    ).then(
      (result) => {
        if (requestIdRef.current !== activeRequestId) return;
        setDiff(result);
        setLoading(false);
      },
      (loadError: unknown) => {
        if (requestIdRef.current !== activeRequestId) return;
        setError(extractErrorMessage(loadError) ?? String(loadError));
        setLoading(false);
      },
    );
  }, [fetchDiff, filePath, isBinary, open, threadId, turnId]);

  useEffect(() => {
    loadDiff();
    return () => {
      requestIdRef.current += 1;
    };
  }, [loadDiff]);

  const handleRetry = useCallback(() => {
    loadDiff();
  }, [loadDiff]);

  if (!file) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <AppDialogContent
        aria-label={t("checkpoints.diffDialogAriaLabel", { path: file.path })}
        className="flex h-[min(80vh,46rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
      >
        <CheckpointDiffDialogBody
          file={file}
          diff={diff}
          loading={loading}
          error={error}
          diffStyle={diffStyle}
          wrapLines={wrapLines}
          onDiffStyleChange={setDiffStyle}
          onToggleWrapLines={() => setWrapLines((prev) => !prev)}
          onRetry={handleRetry}
          onClose={() => onOpenChange(false)}
        />
      </AppDialogContent>
    </Dialog>
  );
}
