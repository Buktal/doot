/**
 * Public exports for the desktop auto-updater feature module (store, startup check hook, TitleBar pill, and modal dialog).
 */
export {
  hasUpdaterError,
  UpdaterErrorBanner,
} from "./UpdaterErrorBanner";
export {
  UpdateStatusButton,
  UpdateStatusButtonView,
} from "./UpdateStatusButton";
export {
  UpdateStatusDialog,
  UpdateStatusDialogBody,
} from "./UpdateStatusDialog";
export {
  extractUpdateDialogReleaseNotes,
  formatDownloadBytes,
  formatDownloadProgressSummary,
  formatPackagingKindLabel,
  formatReleaseDate,
  getUpdateErrorContextKey,
  isUpdateDialogLocked,
  resolveExternalDownloadUrl,
  resolveTargetUpdateVersion,
  shouldShowTitleBarUpdatePill,
} from "./updaterFormat";
export {
  createInitialUpdateState,
  createStartupUpdateCheckScheduler,
  type PendingUpdateInstallConfirmation,
  resetUpdaterStoreForTesting,
  useStartupUpdateCheck,
  useUpdaterStore,
} from "./updaterStore";
