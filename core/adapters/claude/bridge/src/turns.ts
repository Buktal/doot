// Turn state machine: start/finish events, text block accumulation, and delta deduplication.
import { dismissRequests, emit, runtime } from "./state";

export type Outcome = {
  status: "completed" | "interrupted" | "failed";
  error?: string;
};

export type Turn = {
  id: string;
  started: boolean;
  stopping: boolean;
  writing: boolean;
  messageId?: string;
  blocks: Map<string, string>;
};

// Emits turnStarted only on the first real output; arrival of the start command does not count as started.
export function markStarted(turn: Turn) {
  if (!turn.started) {
    turn.started = true;
    emit({ type: "turnStarted", turnId: turn.id });
  }
}

// Closes the current turn: settles interactions and emits turnFinished.
export function finish(outcome: Outcome) {
  const turn = runtime.active;
  if (!turn) return;
  runtime.active = undefined;
  dismissRequests();
  emit({
    type: "turnFinished",
    turnId: turn.id,
    status: outcome.status,
    error: outcome.error ?? null,
    failure: null,
  });
}

// Emits a text delta; sets writing so the final full text is not sent twice.
export function writeText(turn: Turn, text: string) {
  if (!text) return;
  markStarted(turn);
  turn.writing = true;
  emit({ type: "textDelta", turnId: turn.id, text });
}

// Accumulates a text block and emits the newly added part as a delta.
export function addBlockText(turn: Turn, key: string, text: string) {
  turn.blocks.set(key, (turn.blocks.get(key) ?? "") + text);
  writeText(turn, text);
}
