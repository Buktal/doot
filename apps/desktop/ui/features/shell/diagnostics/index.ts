/**
 * Narrow facade for offline redacted diagnostic bundle export and GitHub bug-report links.
 */
export {
  type BugReportActionOptions,
  type BugReportHostSnapshot,
  buildCurrentBugReportUrl,
  type OpenBugReportDeps,
  openBugReport,
} from "./bugReportAction";
export {
  DiagnosticBundleDialog,
  DiagnosticBundleDialogBody,
  type DiagnosticBundleDialogViewProps,
} from "./DiagnosticBundleDialog";
export {
  countTotalRedactions,
  createDiagnosticBundleController,
  createInitialDiagnosticBundleState,
  type DiagnosticBundleControllerDeps,
  type DiagnosticBundleDialogState,
  type DiagnosticBundleExportPhase,
  formatDiagnosticTimeRange,
  resolveActiveExcerptPath,
} from "./diagnosticBundleModel";
export {
  BUG_REPORT_AREAS,
  type BugReportArea,
  type BugReportUrlOptions,
  buildBugReportUrl,
  formatFeedbackEnvironment,
  PAMU_BUG_REPORT_BASE_URL,
  PAMU_DISCUSSIONS_IDEAS_URL,
  PAMU_INSTALL_GUIDE_URL,
} from "./feedbackLinks";
