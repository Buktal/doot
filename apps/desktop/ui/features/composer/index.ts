/**
 * Narrow external interface for the `features/composer` module.
 * Exposes the shared `ComposerTray`, attachment hooks/store, queued banner, seed settings resolver,
 * and active File Explorer reference bridge without leaking internal editor/catalog barrels.
 */
export {
  type ComposerAttachmentItem,
  HOME_ATTACHMENT_SCOPE,
  TurnAttachmentsList,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
  useComposerAttachments,
} from "./attachments";
export {
  ComposerTray,
  type ComposerTrayAttachments,
  type ComposerTrayProps,
} from "./ComposerTray";
export { resolveProviderSeedExecutionSettings } from "./catalog/modelCatalogUtils";
export { insertWorkspaceReferenceIntoActiveComposer } from "./composerReferenceBridge";
export type {
  ComposerEditorChange,
  ComposerEditorHandle,
  ComposerRichDraftPayload,
} from "./editor/ComposerEditor";
export { QueuedTurnBanner } from "./QueuedTurnBanner";
