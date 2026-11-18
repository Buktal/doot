import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  InteractionReply,
  ProviderDescription,
  ProviderSettings,
  ProviderStatus,
  Thread,
  ThreadStream,
} from "./types";

export const agent = {
  providers: () => invoke<ProviderDescription[]>("agent_providers"),
  probe: (settings: ProviderSettings) =>
    invoke<ProviderStatus>("agent_probe", { settings }),
  threads: () => invoke<Thread[]>("agent_threads"),
  createThread: (workspace: string, provider: ProviderSettings) =>
    invoke<Thread>("agent_create_thread", { input: { workspace, provider } }),
  send: (threadId: string, turnId: string, prompt: string) =>
    invoke<void>("agent_send", { threadId, turnId, prompt }),
  interrupt: (threadId: string, turnId: string) =>
    invoke<void>("agent_interrupt", { threadId, turnId }),
  respond: (threadId: string, requestId: string, reply: InteractionReply) =>
    invoke<void>("agent_respond", { threadId, requestId, reply }),
  async subscribe(
    threadId: string,
    onMessage: (message: ThreadStream) => void,
  ) {
    const subscriptionId = crypto.randomUUID();
    const events = new Channel<ThreadStream>();
    events.onmessage = onMessage;
    await invoke("agent_subscribe", { threadId, subscriptionId, events });
    return () => invoke<void>("agent_unsubscribe", { subscriptionId });
  },
};
