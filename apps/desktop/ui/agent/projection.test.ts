// applyThreadEvent 的状态折叠与 seq 门槛测试。
import { describe, expect, test } from "bun:test";
import { applyThreadEvent, isActive } from "./projection";
import type { ThreadChange, ThreadSnapshot, ThreadStream } from "./types";

// 构造最小快照：一条 running 轮次与一个待决审批请求。
function baseSnapshot(seq: number): ThreadSnapshot {
  return {
    thread: {
      id: "thread-1",
      workspace: "C:/ws",
      provider: { provider: "pi", executablePath: null, serverUrl: null },
      title: null,
      nativeSession: null,
    },
    seq,
    turns: [
      {
        id: "turn-1",
        prompt: "hello",
        response: "",
        status: "running",
        error: null,
      },
    ],
    requests: [
      {
        id: "request-1",
        turnId: "turn-1",
        kind: "approval",
        title: "bash",
        detail: "{}",
        options: [{ id: "allow", label: "允许", description: null }],
      },
    ],
  };
}

// 按序号构造一条增量事件。
function event(seq: number, change: ThreadChange): ThreadStream {
  return { type: "event", seq, change };
}

describe("applyThreadEvent", () => {
  test("snapshot 消息整体替换状态", () => {
    const next = baseSnapshot(9);
    const result = applyThreadEvent(baseSnapshot(1), {
      type: "snapshot",
      snapshot: next,
    });
    expect(result).toBe(next);
  });

  test("seq 不大于当前快照的事件被丢弃", () => {
    const state = baseSnapshot(5);
    expect(
      applyThreadEvent(
        state,
        event(5, { type: "textDelta", turnId: "turn-1", text: "x" }),
      ),
    ).toBe(state);
    expect(
      applyThreadEvent(
        state,
        event(4, { type: "textDelta", turnId: "turn-1", text: "x" }),
      ),
    ).toBe(state);
  });

  test("无快照时非 snapshot 消息保持 null", () => {
    expect(
      applyThreadEvent(
        null,
        event(1, { type: "textDelta", turnId: "t", text: "x" }),
      ),
    ).toBeNull();
  });

  test("turnAdded 追加轮次并仅在无标题时截断取 prompt 前 80 码点", () => {
    const long = "字".repeat(90);
    const added = applyThreadEvent(
      baseSnapshot(1),
      event(2, {
        type: "turnAdded",
        turn: {
          id: "turn-2",
          prompt: long,
          response: "",
          status: "starting",
          error: null,
        },
      }),
    );
    expect(added?.thread.title).toBe("字".repeat(80));
    expect(added?.turns.map((turn) => turn.id)).toEqual(["turn-1", "turn-2"]);

    const titled = applyThreadEvent(
      {
        ...baseSnapshot(1),
        thread: { ...baseSnapshot(1).thread, title: "已有标题" },
      },
      event(2, {
        type: "turnAdded",
        turn: {
          id: "turn-2",
          prompt: long,
          response: "",
          status: "starting",
          error: null,
        },
      }),
    );
    expect(titled?.thread.title).toBe("已有标题");
  });

  test("textDelta 只追加到对应轮次", () => {
    const result = applyThreadEvent(
      baseSnapshot(1),
      event(2, { type: "textDelta", turnId: "turn-1", text: "世界" }),
    );
    expect(result?.turns[0].response).toBe("世界");
  });

  test("turnState 更新终态与错误", () => {
    const result = applyThreadEvent(
      baseSnapshot(1),
      event(2, {
        type: "turnState",
        turnId: "turn-1",
        status: "failed",
        error: "boom",
      }),
    );
    expect(result?.turns[0].status).toBe("failed");
    expect(result?.turns[0].error).toBe("boom");
  });

  test("交互请求按 id 增删", () => {
    const opened = applyThreadEvent(
      baseSnapshot(1),
      event(2, {
        type: "interactionOpened",
        request: {
          id: "request-2",
          turnId: "turn-1",
          kind: "question",
          questions: [],
        },
      }),
    );
    expect(opened?.requests.map((request) => request.id)).toEqual([
      "request-1",
      "request-2",
    ]);

    const closed = applyThreadEvent(
      opened ?? null,
      event(3, { type: "interactionClosed", requestId: "request-1" }),
    );
    expect(closed?.requests.map((request) => request.id)).toEqual([
      "request-2",
    ]);
  });
});

describe("isActive", () => {
  test("进行中的三个状态为真，终态为假", () => {
    expect(isActive("starting")).toBeTrue();
    expect(isActive("running")).toBeTrue();
    expect(isActive("stopping")).toBeTrue();
    expect(isActive("completed")).toBeFalse();
    expect(isActive("interrupted")).toBeFalse();
    expect(isActive("failed")).toBeFalse();
  });
});
