// Turn 状态机：开始/终结事件、文本块累积与增量去重。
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

// 首个实际输出才发 turnStarted，start 命令到达不视为开始。
export function markStarted(turn: Turn) {
  if (!turn.started) {
    turn.started = true;
    emit({ type: "turnStarted", turnId: turn.id });
  }
}

// 关闭当前轮次：结算交互并发出 turnFinished。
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
  });
}

// 发出文本增量；置位 writing 避免最终全文重复下发。
export function writeText(turn: Turn, text: string) {
  if (!text) return;
  markStarted(turn);
  turn.writing = true;
  emit({ type: "textDelta", turnId: turn.id, text });
}

// 累积文本块，并把新增部分作为增量下发。
export function addBlockText(turn: Turn, key: string, text: string) {
  turn.blocks.set(key, (turn.blocks.get(key) ?? "") + text);
  writeText(turn, text);
}
