/**
 * Public entry point for the right sibling workspace side-pane shell (Files & Changes tabs).
 */
export {
  GitChangeList,
  type GitChangeListProps,
  GitDiffViewerPane,
  type GitDiffViewerPaneProps,
  WorkspaceChangesPane,
  type WorkspaceChangesPaneProps,
} from "./changes";
export {
  createUnsavedBuffersHostSync,
  createUnsavedGuardStore,
  createWorkspaceFileEditorStore,
  focusFailedSaveTab,
  type GitFileStatusKind,
  getWorkspaceFileEditorSlice,
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_WORKSPACE,
  MAX_OPEN_FILE_TABS_PER_WORKSPACE,
  type SaveAllDirtyTabsOutcome,
  type SaveFileTabOutcome,
  UnsavedChangesDialog,
  UnsavedChangesDialogBody,
  type UnsavedGuardPrompt,
  useUnsavedBuffersHostSync,
  useUnsavedGuardStore,
  useWorkspaceFileEditorStore,
  useWorkspaceFileExternalSync,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
  WorkspaceFilesPane,
  type WorkspaceFilesPaneProps,
  type WorkspaceFileTabState,
} from "./files";
export {
  WorkspaceSidePane,
  type WorkspaceSidePaneProps,
} from "./WorkspaceSidePane";
