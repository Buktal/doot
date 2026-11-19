// SDK session: query lifecycle, message stream consumption, and event translation.
import { PassThrough } from "node:stream";
import {
  type Query,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { canUseTool } from "./interactions";
import {
  bindSession,
  emit,
  errorText,
  executable,
  runtime,
  session,
} from "./state";
import {
  addBlockText,
  finish,
  markStarted,
  type Outcome,
  type Turn,
  writeText,
} from "./turns";

export type QueryRun = {
  prompts: PassThrough;
  abort: AbortController;
  handle: Query;
  done: Promise<void>;
};

// Returns undefined to continue the turn, or an Outcome when the turn has ended.
function consumeMessage(turn: Turn, message: SDKMessage): Outcome | undefined {
  if (message.type === "system" && message.subtype === "init") {
    const bound = session();
    if (bound && bound !== message.session_id) {
      return {
        status: "failed",
        error: "Claude 返回了与线程绑定不同的会话 ID。",
      };
    }
    bindSession(message.session_id);
    emit({
      type: "sessionBound",
      turnId: turn.id,
      nativeSession: message.session_id,
    });
    markStarted(turn);
    return;
  }
  if (message.type === "stream_event" && message.parent_tool_use_id === null) {
    const event = message.event;
    if (event.type === "message_start") {
      turn.messageId = event.message.id;
    } else if (
      event.type === "content_block_start" &&
      event.content_block.type === "text"
    ) {
      addBlockText(
        turn,
        `${turn.messageId}:${event.index}`,
        event.content_block.text,
      );
    } else if (
      event.type === "content_block_delta" &&
      event.delta.type === "text_delta"
    ) {
      addBlockText(turn, `${turn.messageId}:${event.index}`, event.delta.text);
    }
    return;
  }
  // The assistant message is the authoritative full text; prefix-diff it against the accumulated streaming deltas and forward only the missing part.
  if (message.type === "assistant" && message.parent_tool_use_id === null) {
    message.message.content.forEach((block, index) => {
      if (block.type !== "text") return;
      const key = `${message.message.id}:${index}`;
      const seen = turn.blocks.get(key) ?? "";
      if (block.text.startsWith(seen))
        addBlockText(turn, key, block.text.slice(seen.length));
    });
    return;
  }
  if (message.type !== "result") return;
  if (message.subtype === "success" && !message.is_error) {
    if (!turn.writing && message.result) writeText(turn, message.result);
    return { status: "completed" };
  }
  const error =
    message.subtype === "success" ? message.result : message.errors?.join("\n");
  return { status: "failed", error: error || "Claude 未能完成本轮。" };
}

// Consumes one query's message stream and finishes the current turn per the outcome.
async function consume(run: QueryRun) {
  let outcome: Outcome = {
    status: "failed",
    error: "Claude 会话在轮次结束前关闭。",
  };
  try {
    for await (const message of run.handle) {
      const turn = runtime.active;
      if (!turn || turn.stopping) continue;
      const result = consumeMessage(turn, message);
      if (result?.status === "failed") {
        outcome = result;
        run.abort.abort();
        break;
      }
      if (result) finish(result);
    }
  } catch (error) {
    outcome = { status: "failed", error: errorText(error) };
  } finally {
    run.prompts.end();
    if (runtime.current === run) runtime.current = undefined;
    // Active stops and process shutdown finish as interrupted; otherwise keep the outcome from consumption.
    finish(
      runtime.active?.stopping || runtime.closing
        ? { status: "interrupted" }
        : outcome,
    );
  }
}

// Opens a resumable SDK query and registers the run handle in the shared runtime.
export function openQuery() {
  const prompts = new PassThrough({ objectMode: true });
  const abort = new AbortController();
  const resume = session();
  const handle = query({
    prompt: prompts as AsyncIterable<SDKUserMessage>,
    options: {
      abortController: abort,
      cwd: process.cwd(),
      executable: "node",
      pathToClaudeCodeExecutable: executable,
      ...(resume ? { resume } : {}),
      includePartialMessages: true,
      permissionMode: "default",
      settingSources: ["user", "project", "local"],
      persistSession: true,
      canUseTool,
      // Disable auto-update and mise network access so the bridge process environment stays reproducible.
      env: { ...process.env, DISABLE_AUTOUPDATER: "1", MISE_OFFLINE: "1" },
    },
  });
  // done is a placeholder reassigned by consume to break the self-reference; the placeholder is never observed.
  const run: QueryRun = { prompts, abort, handle, done: Promise.resolve() };
  runtime.current = run;
  run.done = consume(run);
  return run;
}
