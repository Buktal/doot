// 进程级共享状态：事件出口、交互请求登记、argv 约定与会话绑定。
import type { InteractionReply, ProviderEvent } from "@doot/contracts";
import type { QueryRun } from "./query";
import type { Turn } from "./turns";

// argv: [2] Claude 可执行文件路径，[3] 已绑定的原生会话 ID（首轮为空）。
export const executable = process.argv[2];
let nativeSession = process.argv[3];

export const runtime = {
  active: undefined as Turn | undefined,
  current: undefined as QueryRun | undefined,
  closing: false,
};

// 已绑定的原生会话 ID，首轮前为 undefined。
export function session(): string | undefined {
  return nativeSession;
}

// 采纳 Claude 返回的原生会话 ID，供后续续接。
export function bindSession(id: string) {
  nativeSession = id;
}

export const requests = new Map<string, (reply: InteractionReply) => void>();

// 将所有待决交互请求按 dismiss 结算。
export function dismissRequests() {
  for (const respond of requests.values()) {
    respond({ type: "dismiss" });
  }
}

// 将一条 provider 事件按 JSON 行写入 stdout。
export function emit(event: ProviderEvent) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

// 把未知抛出值收敛为消息字符串。
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
