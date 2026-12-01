/**
 * Public entry point for the workspace file tree, multi-file tab editor store,
 * external synchronization, and unsaved-buffer guards.
 */
export {
  type FileTabEditState,
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_WORKSPACE,
  MAX_OPEN_FILE_TABS_PER_WORKSPACE,
  type WorkspaceFileTabState,
} from "./fileEditorModel";
export {
  createWorkspaceFileEditorStore,
  getWorkspaceFileEditorSlice,
  type SaveAllDirtyTabsOutcome,
  type SaveFileTabOutcome,
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
} from "./fileEditorStore";
export { useWorkspaceFileExternalSync } from "./fileExternalSync";
export type { GitFileStatusKind } from "./fileTreeModel";
export {
  UnsavedChangesDialog,
  UnsavedChangesDialogBody,
} from "./UnsavedChangesDialog";
export {
  createUnsavedBuffersHostSync,
  useUnsavedBuffersHostSync,
} from "./unsavedBuffersSync";
export {
  createUnsavedGuardStore,
  focusFailedSaveTab,
  type UnsavedGuardPrompt,
  useUnsavedGuardStore,
} from "./unsavedGuardStore";
export {
  WorkspaceFilesPane,
  type WorkspaceFilesPaneProps,
} from "./WorkspaceFilesPane";
export {
  createWorkspaceFileTreeController,
  type WorkspaceFileTreeController,
  type WorkspaceFileTreeControllerState,
  type WorkspaceFileTreeTransport,
} from "./workspaceFileTreeController";
