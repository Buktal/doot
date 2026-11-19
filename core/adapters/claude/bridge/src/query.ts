// SDK 会话：查询生命周期、消息流消费与事件转换。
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

// 返回 undefined 表示本轮继续，返回 Outcome 表示本轮已终结。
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
  // assistant 消息是权威全文，与已累积的流式增量做前缀差量，只补发缺失部分。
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

// 消费一次查询的消息流，并按 outcome 收尾当前轮次。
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
    // 主动停止或进程关闭按 interrupted 收尾，否则沿用消费得出的 outcome。
    finish(
      runtime.active?.stopping || runtime.closing
        ? { status: "interrupted" }
        : outcome,
    );
  }
}

// 打开可续接的 SDK 查询，并把运行句柄登记到共享运行时。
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
      // 禁用自动更新与 mise 联网，保证桥接进程环境可复现。
      env: { ...process.env, DISABLE_AUTOUPDATER: "1", MISE_OFFLINE: "1" },
    },
  });
  // done 先占位再由 consume 重赋以解开自引用，占位值不会被观察到。
  const run: QueryRun = { prompts, abort, handle, done: Promise.resolve() };
  runtime.current = run;
  run.done = consume(run);
  return run;
}
