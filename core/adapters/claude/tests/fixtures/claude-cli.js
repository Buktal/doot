import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const session = "bc07228b-fc86-4ae1-91e0-fedc175ba234";
const questions = [{
  question: "Which fixture?",
  header: "Fixture",
  multiSelect: false,
  options: [
    { label: "Red", description: "Red fixture" },
    { label: "Blue", description: "Blue fixture" },
  ],
}];

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function request(id, tool, input) {
  send({
    type: "control_request",
    request_id: id,
    request: { subtype: "can_use_tool", tool_name: tool, input, tool_use_id: id },
  });
}

function result(text) {
  send({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: session,
    uuid: randomUUID(),
    result: text,
  });
}

if (process.argv.includes("--version")) {
  console.log("2.1.317 (Claude fixture)");
} else if (process.argv.includes("auth") && process.argv.includes("status")) {
  const mode = process.env.DOOT_CLAUDE_AUTH_MODE ?? "authenticated";
  if (mode === "authenticated") {
    console.log(
      JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        subscriptionType: "max",
        email: "dev@example.com",
      }),
    );
  } else if (mode === "unauthenticated") {
    console.log(JSON.stringify({ loggedIn: false }));
    process.exit(1);
  } else {
    console.error("unknown status");
    process.exit(1);
  }
} else {
  let turn = 0;
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const message = JSON.parse(line);
    if (message.type === "control_request") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response: {
            commands: [],
            agents: [],
            output_style: "default",
            available_output_styles: ["default"],
            models: [],
            account: {},
          },
        },
      });
    } else if (message.type === "user") {
      turn++;
      send({ type: "system", subtype: "init", session_id: session, uuid: randomUUID() });
      const content = message.message?.content;
      const text = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((part) => part?.text ?? "").join("")
          : "";
      if (text === "resume") {
        result("resumed");
      } else {
        request("approval-" + turn, "Write", { file_path: "fixture.txt", content: "fixture" });
      }
    } else if (message.type === "control_response") {
      const { request_id: id, response } = message.response;
      if (id === "approval-" + turn && response?.behavior === "allow") {
        request("question-" + turn, "AskUserQuestion", { questions });
      } else if (id === "question-" + turn && response?.behavior === "allow") {
        result(response.updatedInput.answers["Which fixture?"]);
      } else {
        result("Declined");
      }
    }
  }
}
