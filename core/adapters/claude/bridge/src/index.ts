// Entry point: reads commands line by line from stdin, dispatches them, and manages the bridge process lifecycle.
import { createInterface, type Interface } from "node:readline";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderCommand as Command } from "@doot/contracts";
import { buildProviderFailure } from "./classify";
import { openQuery } from "./query";
import {
  dismissRequests,
  emit,
  errorText,
  executable,
  requests,
  runtime,
  session,
} from "./state";
import { createTurn, finish } from "./turns";

// Dispatches one wire-protocol command to the shared runtime.
async function handleCommand(command: Command) {
  switch (command.type) {
    case "start": {
      if (runtime.active || runtime.closing) {
        const message = "Claude 正在处理另一轮请求。";
        emit({
          type: "turnFinished",
          turnId: command.turnId,
          status: "failed",
          error: message,
          failure: buildProviderFailure({
            code: "internal_error",
            summary: message,
          }),
        });
        break;
      }
      runtime.active = createTurn(command.turnId);
      try {
        const run = runtime.current ?? openQuery();
        run.prompts.write({
          type: "user",
          message: { role: "user", content: command.prompt },
          parent_tool_use_id: null,
          session_id: session() ?? "",
        } satisfies SDKUserMessage);
      } catch (error) {
        const message = errorText(error);
        finish({
          status: "failed",
          error: message,
          failure: buildProviderFailure({ summary: message }),
        });
      }
      break;
    }
    case "respond":
      requests.get(command.requestId)?.(command.reply);
      break;
    case "interrupt":
      if (runtime.active?.id === command.turnId) {
        runtime.active.stopping = true;
        dismissRequests();
        runtime.current?.abort.abort();
      }
      break;
    case "shutdown":
      runtime.closing = true;
      break;
  }
}

// Main loop: startup validation and command dispatch; exceptions propagate across functions to the single error exit at the entry point.
async function main(input: Interface) {
  if (!executable) throw new Error("缺少 Claude 可执行文件路径。");
  for await (const line of input) {
    await handleCommand(JSON.parse(line) as Command);
    if (runtime.closing) break;
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
try {
  await main(input);
} catch (error) {
  emit({ type: "disconnected", reason: errorText(error) });
} finally {
  runtime.closing = true;
  dismissRequests();
  const run = runtime.current;
  if (run) {
    run.abort.abort();
    await run.done;
  }
  input.close();
  process.stdin.pause();
}
