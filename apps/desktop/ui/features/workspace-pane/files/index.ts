/**
 * Public entry point for the workspace file tree, path search reveal, multi-file tab strip,
 * read-only file preview, and lazily loaded CodeMirror 6 file editor store & UI.
 */
export {
  type CodeMirrorBufferEntry,
  clearAllCodeMirrorBuffers,
  clearCodeMirrorBuffer,
  clearWorkspaceCodeMirrorBuffers,
  getCodeMirrorBuffer,
  setCodeMirrorBuffer,
} from "./codeMirrorBufferRegistry";
export {
  CODE_EDITOR_DATA_ATTR,
  type CodeEditorKeydownParams,
  handleCodeEditorKeydown,
  isTargetInsideCodeEditor,
} from "./codeMirrorUtils";
export {
  FileTreeToggleButton,
  type FileTreeToggleButtonProps,
} from "./FileTreeToggleButton";
export {
  buildConflictDiffModel,
  type ClassifiedConflictDiff,
} from "./fileConflictDiff";
export {
  areEditorContentsEquivalent,
  classifyPreviewPathChangeError,
  countEditorTextLines,
  type FileEditEligibility,
  type FileEditIneligibleReason,
  type FileEditorLimitReason,
  type FileEditorNotice,
  type FileSaveErrorInfo,
  type FileTabConflictState,
  type FileTabMode,
  type FileTabPathChangeState,
  getFileEditEligibility,
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_WORKSPACE,
  MAX_OPEN_FILE_TABS_PER_WORKSPACE,
  measureUtf8ByteLength,
  parseFileSaveError,
  type WorkspaceFileTabState,
} from "./fileEditorModel";
export {
  createWorkspaceFileEditorStore,
  EMPTY_WORKSPACE_FILE_EDITOR_SLICE,
  type EnterEditModeOutcome,
  type ExitEditModeOutcome,
  getWorkspaceFileEditorSlice,
  loadPersistedFileTreeCollapsed,
  type OpenFileTabOutcome,
  type OpenFileTabParams,
  type SaveAllDirtyTabsOutcome,
  type SaveFileTabOutcome,
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
  type WorkspaceFileEditorTransport,
} from "./fileEditorStore";
export {
  computeWorkspaceWatchTarget,
  createWorkspaceFileExternalSyncController,
  type FileTreeSyncBridgeCallbacks,
  notifyFileTreeExpandedDirsChanged,
  registerActiveFileTreeSyncBridge,
  useWorkspaceFileExternalSync,
  type WorkspaceFileExternalSyncController,
  type WorkspaceFileExternalSyncControllerParams,
} from "./fileExternalSync";
export {
  type ClassifiedFilePreview,
  classifyWorkspaceFilePreview,
  encodeUtf8ToBase64,
  formatFileByteSize,
  type PreviewViewMode,
  sanitizePreviewErrorMessage,
  splitBreadcrumbSegments,
} from "./filePreviewModel";
export { type SaveQueueOptions, WorkspaceFileSaveQueue } from "./fileSaveQueue";
export {
  type GitFileStatusKind,
  joinWorkspaceAbsolutePath,
  MAX_WATCHED_EXPANDED_DIRS,
  type WorkspaceFileTreeNode,
  type WorkspaceFileTreeState,
} from "./fileTreeModel";
export {
  createFileTreeRevealStore,
  type FileTreeRevealStoreState,
  fileTreeRevealStore,
  type PendingFileTreeReveal,
  useFileTreeRevealStore,
} from "./fileTreeRevealStore";
export {
  UnsavedChangesDialog,
  UnsavedChangesDialogBody,
  type UnsavedChangesDialogBodyProps,
} from "./UnsavedChangesDialog";
export {
  UnsavedFileList,
  type UnsavedFileListProps,
} from "./UnsavedFileList";
export {
  createUnsavedBuffersHostSync,
  serializeUnsavedSummariesKey,
  type UnsavedBuffersHostSyncHandle,
  type UnsavedBuffersHostSyncOptions,
  useUnsavedBuffersHostSync,
} from "./unsavedBuffersSync";
export {
  createUnsavedGuardStore,
  type FailedSaveOutcome,
  type FailedSaveTabTarget,
  focusFailedSaveTab,
  type SaveAllDirtyAndFocusOutcome,
  saveAllDirtyAndFocusFailure,
  type UnsavedGuardActionOutcome,
  type UnsavedGuardDeps,
  type UnsavedGuardPrompt,
  type UnsavedGuardStoreState,
  useUnsavedGuardStore,
} from "./unsavedGuardStore";
export {
  WorkspaceFileConflictBanner,
  type WorkspaceFileConflictBannerProps,
} from "./WorkspaceFileConflictBanner";
export {
  WorkspaceFileConflictDiffView,
  type WorkspaceFileConflictDiffViewProps,
} from "./WorkspaceFileConflictDiffView";
export {
  WorkspaceFileLimitNoticeBanner,
  type WorkspaceFileLimitNoticeBannerProps,
  WorkspaceFileOverEditLimitBanner,
  type WorkspaceFileOverEditLimitBannerProps,
  WorkspaceFileSaveErrorBanner,
  type WorkspaceFileSaveErrorBannerProps,
} from "./WorkspaceFileEditorBanners";
export {
  WorkspaceFilePathChangedBanner,
  type WorkspaceFilePathChangedBannerProps,
} from "./WorkspaceFilePathChangedBanner";
export {
  WorkspaceFilesPane,
  type WorkspaceFilesPaneProps,
} from "./WorkspaceFilesPane";
export {
  WorkspaceFileTabBar,
  type WorkspaceFileTabBarProps,
} from "./WorkspaceFileTabBar";
