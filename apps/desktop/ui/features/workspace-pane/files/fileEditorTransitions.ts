/**
 * Pure immutable state-transition helpers for the per-workspace multi-file editor store.
 * Handles tab creation, clean/dirty preview reconciliation, LRU clean-tab eviction, tab closure,
 * save/conflict/path-change write outcomes, and host `UnsavedFileBufferSummary[]` derivation.
 */
import {
  WORKSPACE_EDIT_MAX_BYTES,
  WORKSPACE_PREVIEW_MAX_BYTES,
} from "@/agent/client";
import type {
  UnsavedFileBufferSummary,
  WorkspaceFileConflictDiskContent,
  WorkspaceFilePathChangeReason,
  WorkspaceFilePreview,
  WorkspaceFileWriteResult,
} from "@/agent/types";
import {
  areEditorContentsEquivalent,
  countEditorTextLines,
  measureUtf8ByteLength,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileTabState,
} from "./fileEditorModel";
import { classifyWorkspaceFilePreview } from "./filePreviewModel";

export type { WorkspaceFileEditorSlice };

export const EMPTY_WORKSPACE_FILE_EDITOR_SLICE: WorkspaceFileEditorSlice = {
  workspaceName: null,
  workspacePath: null,
  tabs: [],
  activeTabPath: null,
  notice: null,
};

// Returns the workspace file-editor slice or an immutable empty default.
export function getWorkspaceFileEditorSlice(
  byWorkspace: Record<string, WorkspaceFileEditorSlice>,
  workspaceId: string | null,
): WorkspaceFileEditorSlice {
  if (!workspaceId) return EMPTY_WORKSPACE_FILE_EDITOR_SLICE;
  return byWorkspace[workspaceId] ?? EMPTY_WORKSPACE_FILE_EDITOR_SLICE;
}

// Sums UTF-8 byte lengths across all dirty tabs in a workspace, optionally excluding one path.
export function sumDirtyBytes(
  tabs: readonly WorkspaceFileTabState[],
  excludeRelativePath?: string,
): number {
  let total = 0;
  for (const tab of tabs) {
    if (tab.dirty && tab.relativePath !== excludeRelativePath) {
      total += tab.draftByteLength;
    }
  }
  return total;
}

// Selects the least-recently-accessed clean, non-saving tab eligible for LRU eviction under the 16-tab cap.
export function findLruCleanTabToEvict(
  tabs: readonly WorkspaceFileTabState[],
): WorkspaceFileTabState | null {
  let candidate: WorkspaceFileTabState | null = null;
  for (const tab of tabs) {
    if (tab.dirty || tab.saving) continue;
    if (!candidate || tab.lastAccessedAt < candidate.lastAccessedAt) {
      candidate = tab;
    }
  }
  return candidate;
}

// Creates a fresh loading tab descriptor for a workspace-relative file path.
export function createInitialTab(
  relativePath: string,
  lastAccessedAt: number,
): WorkspaceFileTabState {
  return {
    relativePath,
    preview: null,
    loading: true,
    previewError: null,
    viewMode: "rendered",
    mode: "preview",
    wrapLines: false,
    baseContent: null,
    baseRevision: null,
    baseModifiedUnixMs: null,
    hasUtf8Bom: false,
    lineEnding: "lf",
    draftContent: null,
    draftByteLength: 0,
    dirty: false,
    saving: false,
    saveError: null,
    conflict: null,
    missingOnDisk: null,
    lastAccessedAt,
    editorResetNonce: 0,
  };
}

// Converts a freshly read disk preview into a `WorkspaceFileConflictDiskContent` payload for dirty conflict detection.
export function previewToConflictDiskContent(
  preview: WorkspaceFilePreview,
): WorkspaceFileConflictDiskContent {
  if (preview.kind !== "text") {
    return { kind: "binary" };
  }
  if (preview.truncated || preview.byteLength > WORKSPACE_EDIT_MAX_BYTES) {
    return { kind: "too_large", limitBytes: WORKSPACE_EDIT_MAX_BYTES };
  }
  return {
    kind: "text",
    content: preview.content,
    hasUtf8Bom: preview.hasUtf8Bom,
    lineEnding: preview.lineEnding,
  };
}

// Applies a freshly loaded `WorkspaceFilePreview` onto a clean tab descriptor.
export function applyPreviewToCleanTab(
  tab: WorkspaceFileTabState,
  preview: WorkspaceFilePreview,
  preserveViewMode: boolean,
): WorkspaceFileTabState {
  const classified = classifyWorkspaceFilePreview(preview);
  const nextViewMode = preserveViewMode
    ? tab.viewMode
    : classified.kind === "markdown" || classified.kind === "svg"
      ? classified.defaultMode
      : "source";

  if (preview.kind === "text") {
    const canStayInEdit =
      tab.mode === "edit" &&
      !preview.truncated &&
      preview.byteLength <= WORKSPACE_EDIT_MAX_BYTES &&
      preview.revision !== null;
    const isIdenticalCleanSnapshot =
      tab.preview?.kind === "text" &&
      !tab.loading &&
      tab.previewError === null &&
      tab.conflict === null &&
      tab.missingOnDisk === null &&
      tab.viewMode === nextViewMode &&
      tab.mode === (canStayInEdit ? "edit" : "preview") &&
      tab.baseRevision !== null &&
      tab.baseRevision === preview.revision &&
      tab.baseContent === preview.content &&
      tab.hasUtf8Bom === preview.hasUtf8Bom &&
      tab.lineEnding === preview.lineEnding &&
      tab.preview.byteLength === preview.byteLength &&
      tab.preview.truncated === preview.truncated;
    if (isIdenticalCleanSnapshot) {
      return tab;
    }

    const contentChanged =
      tab.baseContent !== null && tab.baseContent !== preview.content;
    return {
      ...tab,
      preview,
      loading: false,
      previewError: null,
      viewMode: nextViewMode,
      mode: canStayInEdit ? "edit" : "preview",
      baseContent: preview.content,
      baseRevision: preview.revision,
      baseModifiedUnixMs: preview.modifiedUnixMs,
      hasUtf8Bom: preview.hasUtf8Bom,
      lineEnding: preview.lineEnding,
      draftContent: canStayInEdit ? preview.content : null,
      draftByteLength: 0,
      dirty: false,
      conflict: null,
      missingOnDisk: null,
      editorResetNonce:
        contentChanged || (tab.mode === "edit" && !canStayInEdit)
          ? tab.editorResetNonce + 1
          : tab.editorResetNonce,
    };
  }

  return {
    ...tab,
    preview,
    loading: false,
    previewError: null,
    viewMode: nextViewMode,
    mode: "preview",
    baseContent: null,
    baseRevision: null,
    baseModifiedUnixMs: null,
    hasUtf8Bom: false,
    lineEnding: "lf",
    draftContent: null,
    draftByteLength: 0,
    dirty: false,
    conflict: null,
    missingOnDisk: null,
    editorResetNonce:
      tab.mode === "edit" ? tab.editorResetNonce + 1 : tab.editorResetNonce,
  };
}

// Reconciles a freshly read disk preview against a dirty tab, flagging a conflict if disk revision diverged.
export function applyPreviewToDirtyTab(
  tab: WorkspaceFileTabState,
  preview: WorkspaceFilePreview,
): WorkspaceFileTabState {
  const diskRevision = preview.kind === "text" ? preview.revision : null;
  if (diskRevision && diskRevision === tab.baseRevision) {
    return { ...tab, loading: false, conflict: null, missingOnDisk: null };
  }
  return {
    ...tab,
    loading: false,
    missingOnDisk: null,
    conflict: {
      currentRevision: diskRevision ?? `non-text:${preview.kind}`,
      currentByteLength: preview.byteLength,
      currentModifiedUnixMs:
        preview.kind === "text" ? preview.modifiedUnixMs : null,
      diskContent: previewToConflictDiskContent(preview),
      detectedAt: Date.now(),
      showingDiff: tab.conflict?.showingDiff ?? false,
    },
  };
}

// Applies an externally detected path deletion or directory replacement while keeping dirty drafts intact.
export function applyPreviewPathChangeToTab(
  tab: WorkspaceFileTabState,
  reason: WorkspaceFilePathChangeReason,
): WorkspaceFileTabState {
  if (tab.dirty) {
    return {
      ...tab,
      loading: false,
      conflict: null,
      missingOnDisk: { reason, detectedAt: Date.now() },
    };
  }
  return {
    ...tab,
    loading: false,
    previewError: null,
    mode: "preview",
    draftContent: null,
    draftByteLength: 0,
    dirty: false,
    conflict: null,
    missingOnDisk: { reason, detectedAt: Date.now() },
    editorResetNonce:
      tab.mode === "edit" ? tab.editorResetNonce + 1 : tab.editorResetNonce,
  };
}

// Constructs an authoritative text `WorkspaceFilePreview` from a tab's cached text conflict payload.
export function buildTextPreviewFromConflict(
  tab: WorkspaceFileTabState,
): Extract<WorkspaceFilePreview, { kind: "text" }> | null {
  const conflict = tab.conflict;
  if (conflict?.diskContent.kind !== "text") {
    return null;
  }
  const { content, hasUtf8Bom, lineEnding } = conflict.diskContent;
  const leaf = tab.relativePath.split("/").pop() ?? tab.relativePath;
  const dot = leaf.lastIndexOf(".");
  const inferredExt =
    dot > 0 && dot < leaf.length - 1 ? leaf.slice(dot + 1).toLowerCase() : null;
  const extension =
    tab.preview?.kind === "text" ? tab.preview.extension : inferredExt;
  return {
    kind: "text",
    relativePath: tab.relativePath,
    content,
    byteLength: conflict.currentByteLength,
    lineCount: countEditorTextLines(content),
    truncated: false,
    limitBytes:
      tab.preview?.kind === "text"
        ? tab.preview.limitBytes
        : WORKSPACE_PREVIEW_MAX_BYTES,
    extension,
    revision: conflict.currentRevision,
    modifiedUnixMs: conflict.currentModifiedUnixMs,
    hasUtf8Bom,
    lineEnding,
  };
}

// Applies a successful `saved` write result while preserving dirty state if newer edits arrived during I/O.
export function applySavedWriteToTab(
  entry: WorkspaceFileTabState,
  contentToSave: string,
  result: Extract<WorkspaceFileWriteResult, { kind: "saved" }>,
): WorkspaceFileTabState {
  const latestDraft = entry.draftContent ?? contentToSave;
  const stillDirty = !areEditorContentsEquivalent(latestDraft, contentToSave);
  const nextPreview: WorkspaceFilePreview | null =
    entry.preview?.kind === "text"
      ? {
          ...entry.preview,
          content: contentToSave,
          byteLength: result.byteLength,
          lineCount: countEditorTextLines(contentToSave),
          truncated: false,
          revision: result.revision,
          modifiedUnixMs: result.modifiedUnixMs,
          hasUtf8Bom: result.hasUtf8Bom,
          lineEnding: result.lineEnding,
        }
      : entry.preview;

  return {
    ...entry,
    preview: nextPreview,
    baseContent: contentToSave,
    baseRevision: result.revision,
    baseModifiedUnixMs: result.modifiedUnixMs,
    hasUtf8Bom: result.hasUtf8Bom,
    lineEnding: result.lineEnding,
    dirty: stillDirty,
    draftByteLength: stillDirty ? measureUtf8ByteLength(latestDraft) : 0,
    saving: false,
    saveError: null,
    conflict: null,
    missingOnDisk: null,
  };
}

// Applies a CAS `conflict` write result onto a tab while preserving the user's unsaved draft.
export function applyConflictWriteToTab(
  entry: WorkspaceFileTabState,
  result: Extract<WorkspaceFileWriteResult, { kind: "conflict" }>,
): WorkspaceFileTabState {
  return {
    ...entry,
    saving: false,
    saveError: null,
    missingOnDisk: null,
    conflict: {
      currentRevision: result.currentRevision,
      currentByteLength: result.currentByteLength,
      currentModifiedUnixMs: result.currentModifiedUnixMs,
      diskContent: result.diskContent,
      detectedAt: Date.now(),
      showingDiff: entry.conflict?.showingDiff ?? false,
    },
  };
}

// Applies a `path_changed` write result onto a tab while preserving the user's unsaved draft.
export function applyPathChangedWriteToTab(
  entry: WorkspaceFileTabState,
  result: Extract<WorkspaceFileWriteResult, { kind: "path_changed" }>,
): WorkspaceFileTabState {
  return {
    ...entry,
    saving: false,
    saveError: null,
    conflict: null,
    missingOnDisk: {
      reason: result.reason,
      detectedAt: Date.now(),
    },
  };
}

// Computes the next workspace slice after closing one tab and shifting focus to the nearest neighbor.
export function computeClosedFileTabSlice(
  slice: WorkspaceFileEditorSlice,
  relativePath: string,
): WorkspaceFileEditorSlice {
  const closedIndex = slice.tabs.findIndex(
    (tab) => tab.relativePath === relativePath,
  );
  if (closedIndex === -1) return slice;
  const remaining = slice.tabs.filter(
    (tab) => tab.relativePath !== relativePath,
  );
  const nextActive =
    slice.activeTabPath === relativePath
      ? (remaining[Math.max(0, closedIndex - 1)]?.relativePath ?? null)
      : slice.activeTabPath;
  return {
    ...slice,
    tabs: remaining,
    activeTabPath: nextActive,
    notice: null,
  };
}

// Derives host-compatible `UnsavedFileBufferSummary[]` records across one or all workspaces.
export function deriveUnsavedFileSummaries(
  byWorkspace: Record<string, WorkspaceFileEditorSlice>,
  targetWorkspaceId?: string,
): UnsavedFileBufferSummary[] {
  const summaries: UnsavedFileBufferSummary[] = [];
  const workspaceIds = targetWorkspaceId
    ? [targetWorkspaceId]
    : Object.keys(byWorkspace);
  for (const wsId of workspaceIds) {
    const slice = byWorkspace[wsId];
    if (!slice) continue;
    for (const tab of slice.tabs) {
      if (!tab.dirty) continue;
      summaries.push({
        workspaceId: wsId,
        workspaceName: slice.workspaceName,
        relativePath: tab.relativePath,
        hasConflict: tab.conflict !== null,
        missingOnDisk: tab.missingOnDisk !== null,
      });
    }
  }
  return summaries;
}
