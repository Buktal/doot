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
  type GitFileStatusKind,
  WorkspaceFilesPane,
  type WorkspaceFilesPaneProps,
} from "./files";
export {
  WorkspaceSidePane,
  type WorkspaceSidePaneProps,
} from "./WorkspaceSidePane";
