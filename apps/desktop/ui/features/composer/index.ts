/**
 * Composer controls barrel exporting the Lexical rich-token editor, virtualized token popover,
 * permission mode selector, Full Access confirmation dialog, and queued banner.
 */
export {
  AttachmentStrip,
  type AttachmentSubmissionGuard,
  basenameFromPath,
  type ComposerAttachmentItem,
  type ComposerAttachmentStatus,
  ComposerDropOverlay,
  createPastedTextFilename,
  evaluateAttachmentSubmissionGuard,
  evaluateProviderAttachmentWarnings,
  formatAttachmentBytes,
  HOME_ATTACHMENT_SCOPE,
  isImageAttachmentMime,
  MAX_STAGING_CONCURRENCY_PER_SCOPE,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES,
  type ProviderAttachmentWarning,
  type ProviderAttachmentWarningKind,
  shouldConvertPastedTextToAttachment,
  sortComposerAttachments,
  TurnAttachmentsList,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
  useComposerAttachments,
  utf8ByteLength,
} from "./attachments";
export {
  ComposerActionMenu,
  ComposerActionMenuBody,
  type ComposerActionMenuBodyProps,
  type ComposerActionMenuProps,
} from "./ComposerActionMenu";
export {
  ComposerToolbar,
  type ComposerToolbarProps,
} from "./ComposerToolbar";
export * from "./catalog";
export {
  type ComposerReferenceInserter,
  insertWorkspaceReferenceIntoActiveComposer,
  registerActiveComposerReferenceInserter,
} from "./composerReferenceBridge";
export * from "./editor";
export {
  FullAccessConfirmDialog,
  type FullAccessConfirmDialogProps,
} from "./FullAccessConfirmDialog";
export {
  type HandoffFailedHomeSubmissionParams,
  handoffFailedHomeSubmission,
} from "./homeHandoff";
export {
  PermissionModeSelector,
  type PermissionModeSelectorProps,
} from "./PermissionModeSelector";
export {
  getNextPermissionMode,
  getPermissionModeSpec,
  MUTATING_PERMISSION_SPECS,
  ORDERED_PERMISSION_SPECS,
  type PermissionModeSpec,
  READ_ONLY_PERMISSION_SPEC,
  resolveProviderSeedPermissionMode,
} from "./permissionModes";
export {
  QueuedTurnBanner,
  type QueuedTurnBannerProps,
} from "./QueuedTurnBanner";
export {
  COMPOSER_COLLAPSE_PRIORITIES,
  type ComposerCollapsePriority,
  type FitComposerToolbarOptions,
  fitComposerToolbar,
  measureComposerToolbarOverflow,
  useComposerToolbarFit,
} from "./useComposerToolbarFit";
