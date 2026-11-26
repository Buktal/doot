// Entry point: reads commands line by line from stdin, dispatches them, and manages the bridge process lifecycle.
import { createInterface, type Interface } from "node:readline";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderCommand as Command } from "@doot/contracts";
import { buildClaudeUserContent } from "./attachments";
import { probeStandaloneClaudeCatalog } from "./catalog";
import { buildProviderFailure } from "./classify";
import { resolveClaudeQueryPolicy } from "./policy";
import { closeIdleQuery, openQuery } from "./query";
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
      try {
        const policy = await resolveClaudeQueryPolicy(
          command.input,
          process.cwd(),
        );
        // Hot-switch model in place when only modelId changed; otherwise restart and resume the native session.
        if (runtime.current && runtime.current.policyKey !== policy.key) {
          if (runtime.current.basePolicyKey === policy.baseKey) {
            try {
              await runtime.current.handle.setModel(policy.modelId);
              runtime.current.modelId = policy.modelId;
              runtime.current.policyKey = policy.key;
            } catch {
              await closeIdleQuery(runtime.current);
            }
          } else {
            await closeIdleQuery(runtime.current);
          }
        }
        runtime.active = createTurn(command.turnId);
        runtime.activePermissionMode = policy.mode;
        const userContent = await buildClaudeUserContent(
          command.input,
          runtime.pdfBudget,
        );
        const run = runtime.current ?? openQuery(policy);
        // Preserve native `/<cmd> [args]` verbatim at prompt start without prepending breaking prefixes.
        run.prompts.write({
          type: "user",
          message: { role: "user", content: userContent },
          parent_tool_use_id: null,
          session_id: session() ?? "",
        } satisfies SDKUserMessage);
      } catch (error) {
        if (!runtime.active) {
          runtime.active = createTurn(command.turnId);
        }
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

// Runs standalone on-demand catalog discovery mode when invoked with `--catalog`.
async function runStandaloneCatalogMode() {
  if (!executable) {
    throw new Error("缺少 Claude 可执行文件路径。");
  }
  const catalog = await probeStandaloneClaudeCatalog(executable, process.cwd());
  process.stdout.write(`${JSON.stringify({ ok: true, catalog })}\n`);
}

if (process.argv[3] === "--catalog") {
  try {
    await runStandaloneCatalogMode();
    process.exit(0);
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: errorText(error) })}\n`,
    );
    process.exit(1);
  }
} else {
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
}
