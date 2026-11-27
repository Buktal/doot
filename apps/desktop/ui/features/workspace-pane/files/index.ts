/**
 * Public entry point for the workspace file tree, path search reveal, and read-only file preview pane.
 */
export {
  type ClassifiedFilePreview,
  classifyWorkspaceFilePreview,
  encodeUtf8ToBase64,
  formatFileByteSize,
  type PreviewViewMode,
  sanitizePreviewErrorMessage,
  splitBreadcrumbSegments,
} from "./filePreviewModel";
export {
  createWorkspaceFilePreviewStore,
  type LoadFilePreviewParams,
  type WorkspaceFilePreviewStoreState,
  type WorkspaceFilePreviewTransport,
} from "./filePreviewStore";
export {
  type GitFileStatusKind,
  joinWorkspaceAbsolutePath,
  MAX_WATCHED_EXPANDED_DIRS,
  type WorkspaceFileTreeNode,
  type WorkspaceFileTreeState,
} from "./fileTreeModel";
export {
  WorkspaceFilesPane,
  type WorkspaceFilesPaneProps,
} from "./WorkspaceFilesPane";
