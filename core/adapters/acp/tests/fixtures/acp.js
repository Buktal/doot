import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

// ACP v1 fixture: the process holds one session; the prompt text selects the script.
// approve: text stream -> tool permission (allow_once/reject) -> choice permission (Red/Blue)
// -> turn completed. interrupt: stream text, await cancellation, and finish with cancelled
// once session/cancel arrives. resume: complete immediately after resuming the session.
// crash / crash-approval: the process exits mid-turn or while awaiting approval.

const CAPABILITIES = {
  loadSession: true,
  promptCapabilities: {},
  mcpCapabilities: {},
  sessionCapabilities: { resume: {} },
  auth: {},
};

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

let session = null;
let cancelled = null;
let cancellers = [];

function cancelledOnce() {
  return cancelled ? Promise.resolve() : new Promise((resolve) => cancellers.push(resolve));
}

function update(change) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session, update: change } });
}

function chunk(text) {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

function askPermission(toolCall, options) {
  const id = randomUUID();
  return new Promise((resolve) => {
    cancellers.push(() => resolve({ outcome: { outcome: "cancelled" } }));
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: { sessionId: session, toolCall, options },
    });
    answers.set(id, resolve);
  });
}

const answers = new Map();

const WRITE_OPTIONS = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
];
const COLOR_OPTIONS = [
  { optionId: "red", name: "Red", kind: "allow_once" },
  { optionId: "blue", name: "Blue", kind: "allow_once" },
];

async function runPrompt(id, text) {
  try {
    if (text === "crash") {
      chunk("half");
      process.exit(1);
    }
    if (text === "crash-approval") {
      chunk("working");
      send({
        jsonrpc: "2.0",
        id: randomUUID(),
        method: "session/request_permission",
        params: {
          sessionId: session,
          toolCall: { toolCallId: "doom", title: "Write file", kind: "edit", rawInput: { file_path: "fixture.txt" } },
          options: WRITE_OPTIONS,
        },
      });
      process.exit(1);
    }
    if (text === "approve") {
      const first = await askPermission(
        { toolCallId: "write-1", title: "Write file", kind: "edit", rawInput: { file_path: "fixture.txt" } },
        WRITE_OPTIONS,
      );
      if (first.outcome.outcome !== "selected") {
        return result(id, { stopReason: "cancelled" });
      }
      const second = await askPermission(
        { toolCallId: "pick-1", title: "Which fixture?", kind: "other", rawInput: { question: "Which fixture?" } },
        COLOR_OPTIONS,
      );
      if (second.outcome.outcome !== "selected") {
        return result(id, { stopReason: "cancelled" });
      }
      chunk(second.outcome.optionId);
      return result(id, { stopReason: "end_turn" });
    }
    if (text === "interrupt") {
      chunk("working");
      await cancelledOnce();
      return result(id, { stopReason: "cancelled" });
    }
    chunk(text === "resume" ? "resumed" : `echo ${text}`);
    result(id, { stopReason: "end_turn" });
  } catch {
    // stdin closed; nothing to answer
  }
}

if (process.argv.includes("--version")) {
  console.log("1.0.0 (ACP fixture)");
} else {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const message = JSON.parse(line);
    if (message.id !== undefined && message.method !== undefined) {
      switch (message.method) {
        case "initialize":
          result(message.id, {
            protocolVersion: 1,
            agentCapabilities: CAPABILITIES,
            authMethods: [],
            agentInfo: { name: "acp-fixture", version: "1.0.0" },
          });
          break;
        case "session/new":
          session = randomUUID();
          result(message.id, { sessionId: session });
          break;
        case "session/resume":
          session = message.params.sessionId;
          result(message.id, {});
          break;
        case "session/prompt": {
          const text = (message.params.prompt ?? [])
            .map((block) => block?.text ?? "")
            .join("");
          cancelled = false;
          runPrompt(message.id, text);
          break;
        }
        default:
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } });
      }
    } else if (message.method === "session/cancel") {
      cancelled = true;
      cancellers.splice(0).forEach((resolve) => resolve());
    } else if (message.id !== undefined && message.result !== undefined) {
      answers.get(message.id)?.(message.result);
    }
  }
}
