// Registers a tool_call hook that turns Pi's non-read-only tool calls into user confirmations; a decline blocks the call with a reason.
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
