// 入口：stdin 逐行读取命令并分发，管理桥接进程生命周期。
import { createInterface, type Interface } from "node:readline";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderCommand as Command } from "@doot/contracts";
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
import { finish } from "./turns";

// 将一条线协议命令分发到共享运行时处理。
async function handleCommand(command: Command) {
  switch (command.type) {
    case "start": {
      if (runtime.active || runtime.closing) {
        emit({
          type: "turnFinished",
          turnId: command.turnId,
          status: "failed",
          error: "Claude 正在处理另一轮请求。",
        });
        break;
      }
      runtime.active = {
        id: command.turnId,
        started: false,
        stopping: false,
        writing: false,
        blocks: new Map(),
      };
      try {
        const run = runtime.current ?? openQuery();
        run.prompts.write({
          type: "user",
          message: { role: "user", content: command.prompt },
          parent_tool_use_id: null,
          session_id: session() ?? "",
        } satisfies SDKUserMessage);
      } catch (error) {
        finish({ status: "failed", error: errorText(error) });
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

// 主循环：启动校验与命令分发；异常跨函数抛给入口的统一错误出口。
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
