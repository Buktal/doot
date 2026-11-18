import type { ThreadSnapshot, ThreadStream, TurnStatus } from "./types";

export function isActive(status: TurnStatus): boolean {
  return status === "starting" || status === "running" || status === "stopping";
}

export function applyThreadEvent(
  snapshot: ThreadSnapshot | null,
  message: ThreadStream,
): ThreadSnapshot | null {
  if (message.type === "snapshot") return message.snapshot;
  if (!snapshot || message.seq <= snapshot.seq) return snapshot;

  const next = { ...snapshot, seq: message.seq };
  const change = message.change;
  switch (change.type) {
    case "turnAdded":
      return {
        ...next,
        thread: {
          ...next.thread,
          title:
            next.thread.title ??
            Array.from(change.turn.prompt).slice(0, 80).join(""),
        },
        turns: [...next.turns, change.turn],
      };
    case "textDelta":
      return {
        ...next,
        turns: next.turns.map((turn) =>
          turn.id === change.turnId
            ? { ...turn, response: turn.response + change.text }
            : turn,
        ),
      };
    case "turnState":
      return {
        ...next,
        turns: next.turns.map((turn) =>
          turn.id === change.turnId
            ? { ...turn, status: change.status, error: change.error }
            : turn,
        ),
      };
    case "interactionOpened":
      return { ...next, requests: [...next.requests, change.request] };
    case "interactionClosed":
      return {
        ...next,
        requests: next.requests.filter(
          (request) => request.id !== change.requestId,
        ),
      };
  }
}
