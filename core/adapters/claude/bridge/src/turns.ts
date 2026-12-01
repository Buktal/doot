// Turn state machine: start/finish events, text/reasoning block accumulation, tool tracking, and delta deduplication.
import type { ProviderFailure } from "@pamu/contracts";
import { dismissRequests, emit, runtime } from "./state";
import type { StreamBlockState, TrackedToolCall } from "./structured";

export type Outcome = {
  status: "completed" | "interrupted" | "failed";
  error?: string;
  failure?: ProviderFailure | null;
};

export type Turn = {
  id: string;
  started: boolean;
  stopping: boolean;
  writing: boolean;
  messageId?: string;
  lastAssistantError?: string;
  blocks: Map<string, string>;
  reasoningBlocks: Map<string, string>;
  completedReasoning: Set<string>;
  streamBlocks: Map<number, StreamBlockState>;
  toolCalls: Map<string, TrackedToolCall>;
};

// Creates a fresh turn state container keyed by the Pamu turn ID.
export function createTurn(id: string): Turn {
  return {
    id,
    started: false,
    stopping: false,
    writing: false,
    blocks: new Map(),
    reasoningBlocks: new Map(),
    completedReasoning: new Set(),
    streamBlocks: new Map(),
    toolCalls: new Map(),
  };
}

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
    failure: outcome.status === "failed" ? (outcome.failure ?? null) : null,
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
