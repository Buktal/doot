// 权限与提问交互：把 SDK 的 canUseTool 回调桥接为线协议交互请求。
import { randomUUID } from "node:crypto";
import type {
  CanUseTool,
  PermissionResult,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  InteractionReply,
  InteractionRequest,
  Question,
} from "@doot/contracts";
import { emit, requests, runtime } from "./state";
import { markStarted } from "./turns";

// 审批选项 ID 同时用于构造请求与校验应答，共用常量避免两处字面量漂移。
const ALLOW_OPTION_ID = "allow";

// 回应、中断、关闭三条路径先到先结算，结算时注销回调并广播 interactionClosed。
function collectReply(
  request: InteractionRequest,
  signal: AbortSignal,
): Promise<InteractionReply> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({ type: "dismiss" });
      return;
    }
    const dismiss = () => respond({ type: "dismiss" });
    const respond = (reply: InteractionReply) => {
      requests.delete(request.id);
      signal.removeEventListener("abort", dismiss);
      emit({ type: "interactionClosed", requestId: request.id });
      resolve(reply);
    };
    requests.set(request.id, respond);
    signal.addEventListener("abort", dismiss, { once: true });
    emit({ type: "interactionOpened", request });
  });
}

// 解析 AskUserQuestion 工具入参为协议问题，畸形项丢弃。
function readQuestions(input: unknown): Question[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((item, index) => {
    if (typeof item?.question !== "string" || !Array.isArray(item.options))
      return [];
    const options = item.options.flatMap(
      (
        option: { label?: unknown; description?: unknown },
        optionIndex: number,
      ) =>
        typeof option?.label === "string"
          ? [
              {
                id: String(optionIndex),
                label: option.label,
                description:
                  typeof option.description === "string"
                    ? option.description
                    : null,
              },
            ]
          : [],
    );
    return [
      {
        id: String(index),
        prompt: item.question,
        options,
        multiple: item.multiSelect === true,
        allowsText: true,
        sensitive: false,
      },
    ];
  });
}

// 交互被拒绝或关闭时的 deny 结果。
function denied(): PermissionResult {
  return { behavior: "deny", message: "用户拒绝或关闭了这个请求。" };
}

// SDK 权限钩子：审批与提问转为交互请求，应答映射回权限结果。
export const canUseTool: CanUseTool = async (tool, input, { signal }) => {
  const turn = runtime.active;
  if (!turn || turn.stopping || runtime.closing) return denied();
  markStarted(turn);
  const id = randomUUID();
  if (tool === "AskUserQuestion") {
    const questions = readQuestions(input.questions);
    if (questions.length === 0) return denied();
    const reply = await collectReply(
      { id, turnId: turn.id, kind: "question", questions },
      signal,
    );
    if (reply.type !== "answer" || turn.stopping || runtime.closing)
      return denied();
    const answers: Record<string, string> = Object.create(null);
    for (const question of questions) {
      const answer = reply.answers[question.id];
      if (answer?.type === "text" && answer.text.trim()) {
        answers[question.prompt] = answer.text;
      } else if (answer?.type === "choices") {
        const labels = answer.optionIds.map(
          (id) => question.options.find((option) => option.id === id)?.label,
        );
        if (labels.length === 0 || labels.some((label) => label === undefined))
          return denied();
        answers[question.prompt] = labels.join(", ");
      } else {
        return denied();
      }
    }
    return { behavior: "allow", updatedInput: { ...input, answers } };
  }

  const reply = await collectReply(
    {
      id,
      turnId: turn.id,
      kind: "approval",
      title: tool,
      detail: JSON.stringify(input, null, 2),
      options: [
        { id: ALLOW_OPTION_ID, label: "允许一次", description: null },
        { id: "deny", label: "拒绝", description: null },
      ],
    },
    signal,
  );
  if (
    reply.type !== "choose" ||
    reply.optionId !== ALLOW_OPTION_ID ||
    turn.stopping ||
    runtime.closing
  ) {
    return denied();
  }
  return { behavior: "allow", updatedInput: input };
};
