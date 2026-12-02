/**
 * Narrow facade for multi-tab workspace file preview classification and pane rendering.
 */
export {
  type ClassifiedFilePreview,
  classifyWorkspaceFilePreview,
  splitBreadcrumbSegments,
} from "./filePreviewModel";
export {
  WorkspaceFilePreviewPane,
  type WorkspaceFilePreviewPaneProps,
} from "./WorkspaceFilePreviewPane";
