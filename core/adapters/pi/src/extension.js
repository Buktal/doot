// 注册 tool_call 钩子，把 Pi 的非只读工具调用转为用户确认，拒绝时阻断并说明原因。
export default function activate(pi) {
  const readOnly = new Set(["read", "ls", "find", "grep"]);
  pi.on("tool_call", async (event, context) => {
    if (readOnly.has(event.toolName)) return;
    const approved = await context.ui.confirm(
      event.toolName,
      JSON.stringify(event.input, null, 2),
      { signal: context.signal },
    );
    if (!approved)
      return {
        block: true,
        reason: "The user declined this tool call in Doot.",
      };
  });
}
