/**
 * Public entry point for the workspace checkpoints UI domain.
 * Exposes the turn-end checkpoint summary card, unified `<CodeView>` turn diff dialog,
 * restore dialog trigger store (consumed by `CheckpointRestoreDialog`), and pure domain helpers.
 */
export {
  CheckpointDiffDialog,
  CheckpointDiffDialogBody,
  type CheckpointDiffDialogBodyProps,
  type CheckpointDiffDialogProps,
  type CheckpointDiffFetcher,
  fetchTurnCheckpointDiff,
} from "./CheckpointDiffDialog";
export {
  type CheckpointFileKindBadgeMeta,
  type CheckpointRestoreAvailability,
  type CheckpointRestoreContext,
  type CheckpointRestoreDisabledReason,
  type CheckpointStatusBadgeMeta,
  type ClassifiedCheckpointDiff,
  classifyCheckpointDiff,
  getCheckpointFileKindBadge,
  isCheckpointCardVisible,
  resolveCheckpointRestoreAvailability,
  resolveCheckpointStatusBadge,
  splitCheckpointPath,
} from "./checkpointModel";
export {
  type CheckpointRestoreDialogDataState,
  type CheckpointRestoreDialogRequest,
  type CheckpointRestoreDialogState,
  checkpointRestoreDialogStore,
  closeCheckpointRestoreDialog,
  createCheckpointRestoreDialogStore,
  type OpenCheckpointRestoreDialogInput,
  openCheckpointRestoreDialog,
  useCheckpointRestoreDialogStore,
} from "./checkpointRestoreDialogStore";
export {
  TurnCheckpointCard,
  type TurnCheckpointCardProps,
} from "./TurnCheckpointCard";
