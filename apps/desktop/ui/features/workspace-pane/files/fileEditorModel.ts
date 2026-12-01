/**
 * Pure domain types, capacity upper bounds, edit-eligibility rules, UTF-8 byte sizing,
 * and structured Pamu Error ID parsing for the multi-file workspace editor store and UI.
 */
import {
  type CommandFailureCode,
  type UnsavedFileBufferSummary,
  WORKSPACE_EDIT_MAX_BYTES,
  type WorkspaceFileConflictDiskContent,
  type WorkspaceFilePathChangeReason,
  type WorkspaceFilePreview,
  type WorkspaceFileWriteResult,
  type WorkspaceLineEnding,
  type WriteWorkspaceFileRequest,
} from "@pamu/contracts";
import { hasCommandFailureCode } from "@/agent/errors";
import type { TranslationKey, TranslationParams } from "@/lib/i18n";
import { formatCommandFailureParts } from "@/lib/utils";
import {
  classifyWorkspaceFilePreview,
  type PreviewViewMode,
  sanitizePreviewErrorMessage,
} from "./filePreviewModel";
import type { SaveQueueOptions } from "./fileSaveQueue";

/** Hard upper bound on simultaneously open file tabs per workspace (Spec #71). */
export const MAX_OPEN_FILE_TABS_PER_WORKSPACE = 16;

/** Hard upper bound on combined UTF-8 dirty edit buffer bytes per workspace (16 MiB, Spec #71). */
export const MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_WORKSPACE = 16 * 1024 * 1024;

export type FileTabMode = "preview" | "edit";

export type FileEditIneligibleReason =
  | "no_preview"
  | "binary"
  | "image"
  | "too_large_image"
  | "truncated"
  | "exceeds_edit_limit"
  | "missing_revision"
  | "rendered_mode";

export type FileEditEligibility =
  | { editable: true }
  | { editable: false; reason: FileEditIneligibleReason };

export type FileEditorLimitReason =
  | "all_tabs_dirty"
  | "dirty_budget_exceeded"
  | "file_too_large_for_edit";

export interface FileEditorNotice {
  kind: FileEditorLimitReason;
  messageKey: TranslationKey;
  params?: TranslationParams;
}

export interface FileSaveErrorInfo {
  message: string;
  errorId: string | null;
  code: CommandFailureCode | null;
}

export interface FileTabConflictState {
  currentRevision: string;
  currentByteLength: number;
  currentModifiedUnixMs: number | null;
  diskContent: WorkspaceFileConflictDiskContent;
  detectedAt: number;
  showingDiff: boolean;
}

export interface FileTabPathChangeState {
  reason: WorkspaceFilePathChangeReason;
  detectedAt: number;
}

/** Discriminated edit, save, conflict, and disk path-change lifecycle for one workspace file tab. */
export type FileTabEditState =
  | { readonly kind: "clean" }
  | { readonly kind: "dirty"; readonly saving: boolean }
  | { readonly kind: "save_error"; readonly error: FileSaveErrorInfo }
  | {
      readonly kind: "conflict";
      readonly conflict: FileTabConflictState;
      readonly saving: boolean;
      readonly saveError?: FileSaveErrorInfo | null;
    }
  | {
      readonly kind: "missing";
      readonly dirty: false;
      readonly pathChange: FileTabPathChangeState;
    }
  | {
      readonly kind: "missing";
      readonly dirty: true;
      readonly pathChange: FileTabPathChangeState;
      readonly saving: boolean;
      readonly saveError?: FileSaveErrorInfo | null;
    };

/** Type-level projection coupling `editState` to read-only status fields so invalid combinations are unrepresentable. */
export type FileTabEditLifecycle =
  | {
      readonly editState: { readonly kind: "clean" };
      readonly dirty: false;
      readonly saving: false;
      readonly saveError: null;
      readonly conflict: null;
      readonly missingOnDisk: null;
    }
  | {
      readonly editState: {
        readonly kind: "dirty";
        readonly saving: boolean;
      };
      readonly dirty: true;
      readonly saving: boolean;
      readonly saveError: null;
      readonly conflict: null;
      readonly missingOnDisk: null;
    }
  | {
      readonly editState: {
        readonly kind: "save_error";
        readonly error: FileSaveErrorInfo;
      };
      readonly dirty: true;
      readonly saving: false;
      readonly saveError: FileSaveErrorInfo;
      readonly conflict: null;
      readonly missingOnDisk: null;
    }
  | {
      readonly editState: {
        readonly kind: "conflict";
        readonly conflict: FileTabConflictState;
        readonly saving: boolean;
        readonly saveError?: FileSaveErrorInfo | null;
      };
      readonly dirty: true;
      readonly saving: boolean;
      readonly saveError: FileSaveErrorInfo | null;
      readonly conflict: FileTabConflictState;
      readonly missingOnDisk: null;
    }
  | {
      readonly editState: {
        readonly kind: "missing";
        readonly dirty: false;
        readonly pathChange: FileTabPathChangeState;
      };
      readonly dirty: false;
      readonly saving: false;
      readonly saveError: null;
      readonly conflict: null;
      readonly missingOnDisk: FileTabPathChangeState;
    }
  | {
      readonly editState: {
        readonly kind: "missing";
        readonly dirty: true;
        readonly pathChange: FileTabPathChangeState;
        readonly saving: boolean;
        readonly saveError?: FileSaveErrorInfo | null;
      };
      readonly dirty: true;
      readonly saving: boolean;
      readonly saveError: FileSaveErrorInfo | null;
      readonly conflict: null;
      readonly missingOnDisk: FileTabPathChangeState;
    };

export interface WorkspaceFileTabBase {
  relativePath: string;
  preview: WorkspaceFilePreview | null;
  loading: boolean;
  previewError: string | null;
  viewMode: PreviewViewMode;
  mode: FileTabMode;
  wrapLines: boolean;
  baseContent: string | null;
  baseRevision: string | null;
  baseModifiedUnixMs: number | null;
  hasUtf8Bom: boolean;
  lineEnding: WorkspaceLineEnding;
  draftContent: string | null;
  draftByteLength: number;
  lastAccessedAt: number;
  editorResetNonce: number;
}

export type WorkspaceFileTabState = WorkspaceFileTabBase & FileTabEditLifecycle;

// Projects one canonical `FileTabEditState` variant into its coupled lifecycle fields without manual null resets.
export function buildTabEditLifecycle(
  editState: FileTabEditState,
): FileTabEditLifecycle {
  switch (editState.kind) {
    case "clean":
      return {
        editState,
        dirty: false,
        saving: false,
        saveError: null,
        conflict: null,
        missingOnDisk: null,
      };
    case "dirty":
      return {
        editState,
        dirty: true,
        saving: editState.saving,
        saveError: null,
        conflict: null,
        missingOnDisk: null,
      };
    case "save_error":
      return {
        editState,
        dirty: true,
        saving: false,
        saveError: editState.error,
        conflict: null,
        missingOnDisk: null,
      };
    case "conflict":
      return {
        editState,
        dirty: true,
        saving: editState.saving,
        saveError: editState.saveError ?? null,
        conflict: editState.conflict,
        missingOnDisk: null,
      };
    case "missing":
      if (editState.dirty) {
        return {
          editState,
          dirty: true,
          saving: editState.saving,
          saveError: editState.saveError ?? null,
          conflict: null,
          missingOnDisk: editState.pathChange,
        };
      }
      return {
        editState,
        dirty: false,
        saving: false,
        saveError: null,
        conflict: null,
        missingOnDisk: editState.pathChange,
      };
  }
}

// Applies a new `FileTabEditState` and optional base-field patch onto an immutable tab snapshot.
export function withTabEditState(
  tab: WorkspaceFileTabState,
  editState: FileTabEditState,
  patch?: Partial<WorkspaceFileTabBase>,
): WorkspaceFileTabState {
  return {
    ...tab,
    ...patch,
    ...buildTabEditLifecycle(editState),
  };
}

export interface WorkspaceFileEditorSlice {
  workspaceName: string | null;
  workspacePath: string | null;
  tabs: WorkspaceFileTabState[];
  activeTabPath: string | null;
  notice: FileEditorNotice | null;
}

export interface WorkspaceFileEditorTransport {
  readWorkspaceFilePreview(params: {
    workspaceId: string;
    relativePath: string;
  }): Promise<WorkspaceFilePreview>;
  writeWorkspaceFile(
    request: WriteWorkspaceFileRequest,
  ): Promise<WorkspaceFileWriteResult>;
}

export interface OpenFileTabParams {
  workspaceId: string;
  workspaceName?: string | null;
  workspacePath?: string | null;
  relativePath: string;
}

export type OpenFileTabOutcome =
  | { opened: true; relativePath: string; evictedPath?: string }
  | { opened: false; reason: "all_tabs_dirty" };

export type EnterEditModeOutcome =
  | { ok: true }
  | { ok: false; reason: FileEditorLimitReason | "not_editable" };

export type ExitEditModeOutcome =
  | { exited: true }
  | { exited: false; reason: "dirty" };

export type SaveFileTabOutcome =
  | {
      kind: "saved";
      result: Extract<WorkspaceFileWriteResult, { kind: "saved" }>;
    }
  | {
      kind: "conflict";
      result: Extract<WorkspaceFileWriteResult, { kind: "conflict" }>;
    }
  | {
      kind: "path_changed";
      result: Extract<WorkspaceFileWriteResult, { kind: "path_changed" }>;
    }
  | { kind: "error"; error: FileSaveErrorInfo }
  | { kind: "noop" };

export type SaveAllDirtyTabsOutcome =
  | { ok: true; savedCount: number }
  | {
      ok: false;
      savedCount: number;
      failedTab: { workspaceId: string; relativePath: string };
      outcome: Exclude<SaveFileTabOutcome, { kind: "saved" | "noop" }>;
    };

export interface WorkspaceFileEditorStoreState {
  fileTreeCollapsed: boolean;
  byWorkspace: Record<string, WorkspaceFileEditorSlice>;
  toggleFileTreeCollapsed: () => void;
  setFileTreeCollapsed: (collapsed: boolean) => void;
  setWorkspaceMetadata: (
    workspaceId: string,
    meta: { name?: string | null; path?: string | null },
  ) => void;
  openFileTab: (params: OpenFileTabParams) => Promise<OpenFileTabOutcome>;
  selectTab: (workspaceId: string, relativePath: string) => void;
  closeTab: (workspaceId: string, relativePath: string) => void;
  closeWorkspaceTabs: (workspaceId: string) => void;
  setTabViewMode: (
    workspaceId: string,
    relativePath: string,
    viewMode: PreviewViewMode,
  ) => void;
  toggleTabWrapLines: (workspaceId: string, relativePath: string) => void;
  enterEditMode: (
    workspaceId: string,
    relativePath: string,
  ) => EnterEditModeOutcome;
  updateDraftContent: (
    workspaceId: string,
    relativePath: string,
    content: string,
  ) => boolean;
  saveTab: (
    workspaceId: string,
    relativePath: string,
    options?: SaveQueueOptions,
  ) => Promise<SaveFileTabOutcome>;
  discardTabChanges: (
    workspaceId: string,
    relativePath: string,
  ) => Promise<void>;
  exitEditMode: (
    workspaceId: string,
    relativePath: string,
    options?: { discardDirty?: boolean },
  ) => ExitEditModeOutcome;
  dismissSaveError: (workspaceId: string, relativePath: string) => void;
  dismissNotice: (workspaceId: string) => void;
  refreshTabFromDisk: (
    workspaceId: string,
    relativePath: string,
    options?: { silent?: boolean },
  ) => Promise<void>;
  recheckWorkspaceTabsFromDisk: (
    workspaceId: string,
    filterPaths?: readonly string[],
  ) => Promise<void>;
  applyExternalConflict: (
    workspaceId: string,
    relativePath: string,
    conflict: Omit<FileTabConflictState, "detectedAt" | "showingDiff">,
  ) => void;
  applyExternalPathChange: (
    workspaceId: string,
    relativePath: string,
    reason: WorkspaceFilePathChangeReason,
  ) => void;
  setTabShowingConflictDiff: (
    workspaceId: string,
    relativePath: string,
    showingDiff: boolean,
  ) => void;
  adoptDiskVersion: (
    workspaceId: string,
    relativePath: string,
    preview: WorkspaceFilePreview,
  ) => void;
  resolveConflictWithDisk: (
    workspaceId: string,
    relativePath: string,
  ) => Promise<void>;
  overwriteConflictWithDraft: (
    workspaceId: string,
    relativePath: string,
  ) => Promise<SaveFileTabOutcome>;
  recreateMissingFileFromDraft: (
    workspaceId: string,
    relativePath: string,
  ) => Promise<SaveFileTabOutcome>;
  saveAllDirtyTabs: (workspaceId?: string) => Promise<SaveAllDirtyTabsOutcome>;
  discardAllDirtyTabs: (workspaceId?: string) => void;
  getDirtyPathsForWorkspace: (workspaceId: string) => string[];
  getOpenAndDirtyPaths: (workspaceId: string) => string[];
  getTotalDirtyBytesForWorkspace: (workspaceId: string) => number;
  getUnsavedFileSummaries: (workspaceId?: string) => UnsavedFileBufferSummary[];
  resetForTests: () => void;
}

const utf8Encoder = new TextEncoder();

// Evaluates whether a loaded file preview and current view mode satisfy the 2 MiB UTF-8 edit gate.
export function getFileEditEligibility(
  preview: WorkspaceFilePreview | null,
  viewMode: PreviewViewMode,
): FileEditEligibility {
  if (!preview) {
    return { editable: false, reason: "no_preview" };
  }
  if (preview.kind === "binary") {
    return { editable: false, reason: "binary" };
  }
  if (preview.kind === "image") {
    return { editable: false, reason: "image" };
  }
  if (preview.kind === "too_large_image") {
    return { editable: false, reason: "too_large_image" };
  }
  if (preview.truncated) {
    return { editable: false, reason: "truncated" };
  }
  if (preview.byteLength > WORKSPACE_EDIT_MAX_BYTES) {
    return { editable: false, reason: "exceeds_edit_limit" };
  }
  if (!preview.revision) {
    return { editable: false, reason: "missing_revision" };
  }

  const classified = classifyWorkspaceFilePreview(preview);
  if (
    (classified.kind === "markdown" || classified.kind === "svg") &&
    viewMode === "rendered"
  ) {
    return { editable: false, reason: "rendered_mode" };
  }

  return { editable: true };
}

// Measures the exact UTF-8 byte length of an in-memory text buffer.
export function measureUtf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

// Compares two editor text buffers while normalizing CRLF and LF line endings so undo restores clean state.
export function areEditorContentsEquivalent(
  left: string,
  right: string,
): boolean {
  if (left === right) return true;
  return left.replace(/\r\n/g, "\n") === right.replace(/\r\n/g, "\n");
}

// Counts display lines in an edited UTF-8 text string consistently with backend preview line counts.
export function countEditorTextLines(text: string): number {
  if (text.length === 0) return 0;
  return text
    .split(/\r?\n/)
    .filter((_, idx, arr) => idx < arr.length - 1 || Boolean(arr[idx])).length;
}

// Parses a save rejection into sanitized localized copy, optional failure code, and traceable Pamu Error ID.
export function parseFileSaveError(
  error: unknown,
  workspacePath?: string | null,
): FileSaveErrorInfo {
  const { message, errorId, code } = formatCommandFailureParts(error);
  const rawBody = message ?? String(error ?? "").trim();
  const sanitized = sanitizePreviewErrorMessage(rawBody, workspacePath);
  return {
    message: sanitized || rawBody,
    errorId,
    code,
  };
}

// Classifies a preview read error into a structured disk path-change reason via typed CommandFailureCode.
export function classifyPreviewPathChangeError(
  error: unknown,
): WorkspaceFilePathChangeReason | null {
  if (hasCommandFailureCode(error, "workspace_path_not_file")) {
    return "replaced_by_directory";
  }
  if (hasCommandFailureCode(error, "workspace_entry_not_found")) {
    return "deleted";
  }
  return null;
}
