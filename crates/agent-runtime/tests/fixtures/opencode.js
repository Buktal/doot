import { createServer } from "node:http";

export async function run(generation) {
  const v1 = generation === 1;
  const version = v1 ? "1.15.13" : "2.2.5";
  if (process.argv.includes("--version")) {
    console.log(version);
    return;
  }
  if (process.argv[2] !== "serve") throw new Error("Expected serve");
  const port = Number(process.argv.find((arg) => arg.startsWith("--port=")).split("=")[1]);
  const auth = "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64");
  const events = new Set();
  const sessionId = "ses_fixture";
  const sessionRoot = v1 ? "/session" : "/api/session";
  const session = sessionRoot + "/" + sessionId;
  let resumed = false;

  function send(response, status, payload) {
    if (payload !== undefined) response.setHeader("content-type", "application/json");
    response.writeHead(status);
    response.end(payload === undefined ? undefined : JSON.stringify(payload));
  }

  function emit(type, data) {
    const frame = v1 ? { type, properties: data } : { type, data };
    for (const response of events) {
      const line = "data: " + JSON.stringify(frame);
      response.write(line + "\r\n\r\n");
    }
  }

  function complete(text) {
    if (v1) {
      emit("message.part.delta", { sessionID: sessionId, messageID: "answer", partID: "text", field: "text", delta: text });
      emit("message.part.updated", { part: { sessionID: sessionId, messageID: "answer", id: "text", type: "text", text } });
      emit("session.status", { sessionID: sessionId, status: { type: "idle" } });
    } else {
      const block = { sessionID: sessionId, assistantMessageID: "answer", ordinal: 0 };
      emit("session.text.delta", { ...block, delta: text });
      emit("session.text.ended", { ...block, text });
      emit("session.execution.succeeded", { sessionID: sessionId });
    }
  }

  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== auth) return send(response, 401);
    const { pathname, searchParams } = new URL(request.url, "http://127.0.0.1");
    if (pathname === (v1 ? "/global/health" : "/api/info")) {
      return send(response, 200, { version });
    }
    if (pathname === (v1 ? "/event" : "/api/event")) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(": ready\r\n\r\n");
      events.add(response);
      response.on("close", () => events.delete(response));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const data = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    if (pathname === sessionRoot && request.method === "POST") {
      if (v1 ? !searchParams.get("directory") : !data.location?.directory) return send(response, 400);
      return send(response, 200, { id: sessionId });
    }
    if (pathname === session && request.method === "GET") {
      resumed = true;
      return send(response, 200, { id: sessionId });
    }
    if (pathname === session + (v1 ? "/prompt_async" : "/prompt")) {
      if (!events.size) return send(response, 409);
      const prompt = v1 ? data.parts[0].text : data.text;
      if (v1) {
        emit("session.status", { sessionID: sessionId, status: { type: "busy" } });
        emit("message.part.updated", { part: { sessionID: sessionId, messageID: data.messageID, id: "user", type: "text", text: prompt } });
      } else {
        emit("session.execution.started", { sessionID: sessionId });
      }
      if (prompt === "approve") {
        emit("permission.asked", v1
          ? { id: "request", sessionID: sessionId, permission: "bash", patterns: ["echo fixture"] }
          : { id: "request", sessionID: sessionId, action: "shell", resources: ["echo fixture"] });
      } else if (prompt !== "interrupt") {
        complete(resumed ? "resumed" : "new");
      }
      return v1 ? send(response, 204) : send(response, 200, { id: "prompt" });
    }
    if (pathname === (v1 ? "/permission/request/reply" : session + "/permission/request/reply")) {
      if ((v1 ? data.reply : data.decision) !== "once") return send(response, 400);
      if (v1) {
        emit("question.asked", { id: "question", sessionID: sessionId, questions: [{
          question: "Color", options: [{ label: "Blue", description: "Blue fixture" }],
        }] });
      } else {
        emit("form.created", { form: { id: "question", sessionID: sessionId, fields: [{
          key: "color", title: "Color", type: "string", options: [{ value: "blue", label: "Blue" }],
        }] } });
      }
      return send(response, 204);
    }
    if (pathname === (v1 ? "/question/question/reply" : session + "/form/question/reply")) {
      complete(v1 ? data.answers[0][0].toLowerCase() : data.answer.color);
      return send(response, 204);
    }
    if (pathname === session + (v1 ? "/abort" : "/interrupt")) {
      if (v1) emit("session.idle", { sessionID: sessionId });
      else emit("session.execution.interrupted", { sessionID: sessionId });
      return send(response, 200, v1 ? true : { interrupted: true });
    }
    send(response, 404);
  });
  server.listen(port, "127.0.0.1");
}
