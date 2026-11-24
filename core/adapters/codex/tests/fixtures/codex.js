import { createInterface } from "node:readline";

const threadId = "fixture-thread";
let turnNumber = 0;
let turnId;
let resumed = false;

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function reply(id, result) {
  send({ id, result });
}

function notify(method, params) {
  send({ method, params: { threadId, ...params } });
}

function complete(text) {
  const item = { type: "agentMessage", id: "agent-message", text };
  notify("item/agentMessage/delta", { turnId, itemId: item.id, delta: text });
  notify("item/completed", { turnId, item });
  notify("turn/completed", { turn: { id: turnId, status: "completed", items: [item] } });
}

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.170.0");
} else if (process.argv.includes("login") && process.argv.includes("status")) {
  const mode = process.env.DOOT_CODEX_AUTH_MODE ?? "chatgpt";
  if (mode === "fallback-logged-in") {
    console.log("Logged in using ChatGPT");
  } else if (mode === "fallback-unauthenticated") {
    console.error("Not logged in");
    process.exit(1);
  } else {
    console.error("Unable to determine status");
    process.exit(1);
  }
} else {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const { id, method, params, result } = JSON.parse(line);
    switch (method) {
      case "initialize":
        reply(id, { userAgent: "Codex fixture" });
        break;
      case "account/read": {
        const mode = process.env.DOOT_CODEX_AUTH_MODE ?? "chatgpt";
        if (mode === "chatgpt") {
          reply(id, {
            account: { type: "chatgpt", planType: "plus", email: "dev@example.com" },
            requiresOpenaiAuth: true,
          });
        } else if (mode === "unauthenticated") {
          reply(id, { account: null, requiresOpenaiAuth: true });
        } else if (mode === "unknown") {
          reply(id, { account: null, requiresOpenaiAuth: false });
        } else {
          send({ id, error: { code: -32601, message: "Method not found" } });
        }
        break;
      }
      case "thread/resume":
        if (params.threadId !== threadId) throw new Error("Resume must reuse the original ID");
        resumed = true;
        reply(id, { thread: { id: threadId } });
        break;
      case "thread/start":
        reply(id, { thread: { id: threadId } });
        break;
      case "turn/start": {
        if (params.threadId !== threadId) throw new Error("Unexpected thread");
        const prompt = params.input[0].text;
        turnId = "turn-" + ++turnNumber;
        const turn = { id: turnId, status: "inProgress" };
        notify("turn/started", { turn });
        reply(id, { turn });
        if (prompt === "approve") {
          send({
            id: "approval",
            method: "item/commandExecution/requestApproval",
            params: { threadId, turnId, command: "echo fixture", availableDecisions: ["accept", "cancel"] },
          });
        } else if (prompt !== "interrupt") {
          complete(resumed ? "resumed" : "new");
        }
        break;
      }
      case "turn/interrupt":
        if (params.turnId !== turnId) throw new Error("Interrupt must use the native turn ID");
        reply(id, {});
        notify("turn/completed", { turn: { id: turnId, status: "interrupted", items: [] } });
        break;
      case undefined:
        if (id === "approval" && result?.decision === "accept") {
          send({
            id: "question",
            method: "item/tool/requestUserInput",
            params: {
              threadId,
              turnId,
              questions: [{ id: "choice", question: "Pick a fixture", options: [
                { label: "Red", description: "Red fixture" },
                { label: "Blue", description: "Blue fixture" },
              ] }],
            },
          });
        } else if (id === "question") {
          complete(result.answers.choice.answers[0]);
        }
        break;
    }
  }
}
