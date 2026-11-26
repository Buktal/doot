/**
 * Deterministic Step 10 E2E fixture builders covering the four ADR 0004 capacity/lifecycle samples
 * (normal, interrupted, exact cap 64 KiB / 32 KiB / 4 KiB, over cap), controlled external content
 * security samples, long virtualized history + live streaming tail, and Mod+F cross-row search tokens.
 */
import type { DootPreviewSeed } from "../ui/agent/previewBridge";
import type {
  ExecutionPlan,
  Thread,
  ThreadSnapshot,
  Turn,
  TurnItem,
  TurnItemDetail,
  Workspace,
} from "../ui/agent/types";

const BASE_TIME = 1_760_000_000_000;

/** ADR 0004 explicit payload boundaries used for exact-cap and over-cap verification. */
export const EXACT_PREVIEW_BYTES = 4 * 1024;
export const EXACT_STRUCTURED_CAP_BYTES = 32 * 1024;
export const EXACT_OUTPUT_CAP_BYTES = 64 * 1024;

// Builds a UTF-8 string of an exact ASCII byte length with recognizable start and end markers.
function makeExactByteText(
  totalBytes: number,
  prefix: string,
  suffix: string,
): string {
  const fillerLen = Math.max(0, totalBytes - prefix.length - suffix.length);
  return `${prefix}${"x".repeat(fillerLen)}${suffix}`;
}

// Builds a normalized tool_call TurnItem with sensible defaults for E2E scenarios.
function makeToolItem(
  overrides: Partial<Extract<TurnItem, { kind: "tool_call" }>> & {
    id: string;
    toolKind: Extract<TurnItem, { kind: "tool_call" }>["toolKind"];
  },
): Extract<TurnItem, { kind: "tool_call" }> {
  return {
    kind: "tool_call",
    callId: `call-${overrides.id}`,
    toolName: overrides.toolKind === "command" ? "Bash" : overrides.toolKind,
    title: `Tool ${overrides.id}`,
    status: "completed",
    command: overrides.toolKind === "command" ? `echo ${overrides.id}` : null,
    input: null,
    inputTruncated: false,
    output: null,
    outputTruncated: false,
    result: null,
    resultTruncated: false,
    exitCode: 0,
    error: null,
    hasMoreDetail: false,
    startedAt: BASE_TIME + 1_000,
    completedAt: BASE_TIME + 2_000,
    ...overrides,
  };
}

// Builds the normal completed turn showcasing CJK prose, dollar guards, KaTeX, GFM table, Shiki, and Mermaid.
function buildNormalTurn(): Turn {
  const markdown = [
    "已完成第 10 步内容渲染检查，包含中文说明、宽表、公式与代码块。",
    "",
    "预算保持在 $5-$10 区间，路径环境变量为 $HOME/.doot；行内公式 $E = mc^2$ 与块级公式：",
    "",
    "$$",
    "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}",
    "$$",
    "",
    "| 模块名称 | 状态 | 单源契约 | 上界策略 | 视觉基准 | 负责人 |",
    "| --- | --- | --- | --- | --- | --- |",
    "| Markdown 渲染器 | 已完成 | Streamdown + Shiki | 256 块 LRU | ZCode 表格 | Doot Core |",
    "| 终端输出盒 | 已完成 | Rust 归一化器 | 64 KiB 尾留存 | 5lh 贴底盒 | Doot Runtime |",
    "",
    "```typescript",
    "export function formatLatency(ms: number): string {",
    '  return ms.toFixed(1) + " ms";',
    "}",
    "```",
    "",
    "```mermaid",
    "flowchart LR",
    "  Provider --> Runtime --> Timeline",
    "```",
  ].join("\n");

  return {
    id: "turn-normal",
    prompt: "请总结第 10 步渲染能力并给出示例表格、公式和代码。",
    response: markdown,
    status: "completed",
    error: null,
    items: [
      makeToolItem({
        id: "tool-norm-1",
        toolKind: "file_read",
        title: "Read DESIGN.md",
        input: JSON.stringify({ file_path: "DESIGN.md" }),
      }),
      makeToolItem({
        id: "tool-norm-2",
        toolKind: "command",
        title: "Run unit tests",
        command: "bun test apps/desktop/ui/components/markdown",
        output: "\u001b[32mPASS\u001b[0m markdown.test.ts (13 pass)",
      }),
      {
        kind: "assistant_text",
        id: "txt-normal",
        text: markdown,
        createdAt: BASE_TIME + 12_000,
      },
    ],
    failure: null,
    startedAt: BASE_TIME,
    completedAt: BASE_TIME + 18_000,
  };
}

// Builds the interrupted lifecycle sample verifying work stays unfolded beside the calm interrupted badge.
function buildInterruptedTurn(): Turn {
  return {
    id: "turn-interrupted",
    prompt: "执行全仓库构建并在中途中断。",
    response: "正在执行构建任务…",
    status: "interrupted",
    error: null,
    items: [
      makeToolItem({
        id: "tool-int-1",
        toolKind: "command",
        title: "cargo build --workspace",
        command: "cargo build --workspace",
        status: "interrupted",
        exitCode: null,
        output: "\u001b[33mCompiling\u001b[0m doot-agent-runtime",
      }),
      {
        kind: "assistant_text",
        id: "txt-interrupted",
        text: "正在执行构建任务…",
        createdAt: BASE_TIME + 25_000,
      },
    ],
    failure: null,
    startedAt: BASE_TIME + 20_000,
    completedAt: BASE_TIME + 28_000,
  };
}

// Builds the exact-cap sample (4 KiB snapshot preview, 64 KiB command output, 32 KiB non-command structured input).
function buildExactCapSample(): {
  turn: Turn;
  itemDetails: Record<string, TurnItemDetail>;
} {
  const exactPreview4k = makeExactByteText(
    EXACT_PREVIEW_BYTES,
    "\u001b[32m[EXACT-4K-PREVIEW]\u001b[0m ",
    " [END-4K]",
  );
  const exactFullOutput64k = makeExactByteText(
    EXACT_OUTPUT_CAP_BYTES,
    "\u001b[36m[EXACT-64K-START]\u001b[0m ",
    " \u001b[32m[EXACT-64K-END]\u001b[0m",
  );
  const exactFullInput32k = makeExactByteText(
    EXACT_STRUCTURED_CAP_BYTES,
    '{"note":"EXACT-32K-INPUT","pad":"',
    '","end":"EXACT-32K-END"}',
  );

  return {
    turn: {
      id: "turn-exact-cap",
      prompt:
        "验证刚到上限样本（64 KiB 输出 / 32 KiB 结构化入参 / 4 KiB 预览）。",
      response:
        "刚到上限样本已记录，点击工具行可按需加载完整负载且不触发截断提示。",
      status: "completed",
      error: null,
      items: [
        makeToolItem({
          id: "tool-exact-4k-preview",
          toolKind: "command",
          title: "Verify exact 4 KiB snapshot preview",
          command: "cargo test exact_4k_preview",
          output: exactPreview4k,
          outputTruncated: false,
          hasMoreDetail: false,
        }),
        makeToolItem({
          id: "tool-exact-64k",
          toolKind: "command",
          title: "Verify exact 64 KiB output cap",
          command: "cargo test exact_64k_cap",
          output: exactPreview4k,
          outputTruncated: false,
          hasMoreDetail: true,
        }),
        makeToolItem({
          id: "tool-exact-32k-input",
          toolKind: "search",
          title: "Verify exact 32 KiB structured input",
          input: exactFullInput32k.slice(0, 512),
          inputTruncated: false,
          hasMoreDetail: true,
        }),
        {
          kind: "assistant_text",
          id: "txt-exact-cap",
          text: "刚到上限样本已记录，点击工具行可按需加载完整负载且不触发截断提示。",
          createdAt: BASE_TIME + 36_000,
        },
      ],
      failure: null,
      startedAt: BASE_TIME + 30_000,
      completedAt: BASE_TIME + 38_000,
    },
    itemDetails: {
      "turn-exact-cap:tool-exact-64k": {
        kind: "tool_call",
        itemId: "tool-exact-64k",
        input: null,
        inputTruncated: false,
        output: exactFullOutput64k,
        outputTruncated: false,
        result: null,
        resultTruncated: false,
        error: null,
      },
      "turn-exact-cap:tool-exact-32k-input": {
        kind: "tool_call",
        itemId: "tool-exact-32k-input",
        input: exactFullInput32k,
        inputTruncated: false,
        output: null,
        outputTruncated: false,
        result: null,
        resultTruncated: false,
        error: null,
      },
    },
  };
}

// Builds the over-cap sample (>64 KiB output, >32 KiB structured input) plus structured turn failure & retry.
function buildOverCapFailedSample(): {
  turn: Turn;
  itemDetails: Record<string, TurnItemDetail>;
} {
  const overCapTail = makeExactByteText(
    EXACT_OUTPUT_CAP_BYTES,
    "\u001b[31m[OVER-CAP-TAIL-RETAINED]\u001b[0m ",
    " [OVER-CAP-END]",
  );
  const overCapInput = makeExactByteText(
    EXACT_STRUCTURED_CAP_BYTES,
    '{"note":"OVER-CAP-32K-TRUNCATED","pad":"',
    '"}',
  );
  const failureDetail = {
    category: "rate_limit" as const,
    code: "429",
    summary: "上游模型触发限流，请稍后重试（已脱敏）",
    errorId: "doot-err-4290-abcd",
    retryable: true,
    rawDetail:
      "HTTP 429 Too Many Requests\nAuthorization: [REDACTED]\nretry-after: 30s",
    rawDetailTruncated: true,
  };

  return {
    turn: {
      id: "turn-over-cap-failed",
      prompt: "验证超出上限截断与轮次级失败详情弹窗和重试。",
      response: "",
      status: "failed",
      error: "Upstream API rate limit exceeded (429)",
      items: [
        makeToolItem({
          id: "tool-over-64k",
          toolKind: "command",
          title: "Stress output >64 KiB",
          command: "cargo test over_64k_cap",
          output: "\u001b[31m[OVER-CAP-PREVIEW]\u001b[0m truncated preview",
          outputTruncated: true,
          inputTruncated: true,
          hasMoreDetail: true,
          status: "failed",
          exitCode: 1,
          error: "Exited with code 1 after exceeding output limit",
        }),
        makeToolItem({
          id: "tool-over-32k-input",
          toolKind: "search",
          title: "Search >32 KiB structured payload",
          input: '{"query":"over-32k"}',
          inputTruncated: true,
          hasMoreDetail: true,
        }),
        {
          kind: "failure",
          id: "fail-over-cap",
          detail: failureDetail,
          createdAt: BASE_TIME + 49_000,
        },
      ],
      failure: failureDetail,
      startedAt: BASE_TIME + 42_000,
      completedAt: BASE_TIME + 50_000,
    },
    itemDetails: {
      "turn-over-cap-failed:tool-over-64k": {
        kind: "tool_call",
        itemId: "tool-over-64k",
        input: overCapInput,
        inputTruncated: true,
        output: overCapTail,
        outputTruncated: true,
        result: null,
        resultTruncated: false,
        error: "Exited with code 1 after exceeding output limit",
      },
      "turn-over-cap-failed:tool-over-32k-input": {
        kind: "tool_call",
        itemId: "tool-over-32k-input",
        input: overCapInput,
        inputTruncated: true,
        output: null,
        outputTruncated: false,
        result: null,
        resultTruncated: false,
        error: null,
      },
    },
  };
}

// Composes the rich four-sample thread snapshot, on-demand details, and execution plan.
function buildRichSamplesThread(thread: Thread): {
  snapshot: ThreadSnapshot;
  itemDetails: Record<string, TurnItemDetail>;
} {
  const exactCap = buildExactCapSample();
  const overCap = buildOverCapFailedSample();
  const plan: ExecutionPlan = {
    explanation: "第 10 步全链路验收计划",
    updatedAt: BASE_TIME + 48_000,
    steps: [
      { id: "p-1", content: "验证 Markdown 与代码块高亮", status: "completed" },
      {
        id: "p-2",
        content: "核验 64 KiB 终端输出与截断提示",
        status: "in_progress",
      },
      { id: "p-3", content: "验收失败详情弹窗与重试按钮", status: "pending" },
      { id: "p-4", content: "核对深浅双主题与窄屏布局", status: "pending" },
    ],
  };

  return {
    snapshot: {
      thread,
      seq: 20,
      turns: [
        buildNormalTurn(),
        buildInterruptedTurn(),
        exactCap.turn,
        overCap.turn,
      ],
      requests: [],
      plan,
      olderCursor: null,
      hasMoreHistory: false,
      totalTurnCount: 4,
    },
    itemDetails: {
      ...exactCap.itemDetails,
      ...overCap.itemDetails,
    },
  };
}

// Builds the controlled external content security test thread.
function buildSecurityThread(thread: Thread): ThreadSnapshot {
  const hostileMarkdown = [
    "下面包含原始 HTML、不安全协议与外网图片，均须受控处理：",
    "",
    '<script>window.__DOOT_XSS__ = "script";</script>',
    '<img src="https://evil.example/xss-inline.png" onerror="window.__DOOT_XSS__ = \'img\'" />',
    '<iframe src="https://evil.example/embed"></iframe>',
    "",
    "外网图片占位卡：",
    "![外部架构图](https://evil.example/secret-diagram.png)",
    "",
    "链接校验：[恶意脚本链接](javascript:alert(1)) · [本地文件链接](file:///etc/passwd) · [安全文档链接](https://example.com/doot-docs)",
  ].join("\n");

  return {
    thread,
    seq: 2,
    turns: [
      {
        id: "turn-sec-1",
        prompt: "测试外部内容受控渲染安全边界",
        response: hostileMarkdown,
        status: "completed",
        error: null,
        items: [
          {
            kind: "assistant_text",
            id: "txt-sec-1",
            text: hostileMarkdown,
            createdAt: BASE_TIME + 1000,
          },
        ],
        failure: null,
        startedAt: BASE_TIME,
        completedAt: BASE_TIME + 2000,
      },
    ],
    requests: [],
    plan: null,
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: 1,
  };
}

// Builds one historical turn inside the 24-turn virtualization, search, and dual-memory thread.
function buildHistoricalTurn(index: number): Turn {
  const turnId = `hist-turn-${index}`;
  const startedAt = BASE_TIME + index * 5_000;
  if (index === 1) {
    return {
      id: turnId,
      prompt: `历史提问 #${index}：检查折叠工具命令与折叠 Markdown 检索`,
      response: `历史轮次 #${index} 的最终答复正文。`,
      status: "completed",
      error: null,
      items: [
        makeToolItem({
          id: "hist-tool-search-target",
          toolKind: "command",
          title: "Run collapsed verification command",
          command: "cargo test FIND_UNMOUNTED_TOOL_CMD_TOKEN",
          output:
            "FIND_EXCLUDED_64K_OUTPUT_TOKEN ".repeat(20) +
            "should never match Mod+F",
          outputTruncated: true,
          hasMoreDetail: true,
        }),
        makeToolItem({
          id: "hist-tool-sibling",
          toolKind: "file_read",
          title: "Read core/src/lib.rs",
          input: JSON.stringify({ file_path: "core/src/lib.rs" }),
        }),
        {
          kind: "assistant_text",
          id: "hist-folded-md-1",
          text: "中间检查结论包含 FIND_FOLDED_MARKDOWN_TOKEN 令牌。",
          createdAt: startedAt + 1_500,
        },
        {
          kind: "assistant_text",
          id: "hist-txt-1",
          text: `历史轮次 #${index} 的最终答复正文。`,
          createdAt: startedAt + 2_000,
        },
      ],
      failure: null,
      startedAt,
      completedAt: startedAt + 4_000,
    };
  }

  if (index === 12) {
    const mdWithCode = [
      `历史轮次 #${index} 包含 Shiki 高亮代码块用于非破坏性检索：`,
      "",
      "```typescript",
      "export const FIND_MARKDOWN_SHIKI_TOKEN = 'intact-shiki-dom';",
      "console.log(FIND_MARKDOWN_SHIKI_TOKEN);",
      "```",
    ].join("\n");
    return {
      id: turnId,
      prompt: `历史提问 #${index}：展示可展开工作折叠用于切线程双记忆验证`,
      response: mdWithCode,
      status: "completed",
      error: null,
      items: [
        makeToolItem({
          id: "mem-tool-1",
          toolKind: "command",
          title: "Check memory tool 1",
          command: "echo memory-check-1",
          output: "\u001b[32mMEMORY_TOOL_1_OK\u001b[0m",
        }),
        makeToolItem({
          id: "mem-tool-2",
          toolKind: "file_read",
          title: "Check memory tool 2",
          input: JSON.stringify({ file_path: "apps/desktop/ui/App.tsx" }),
        }),
        {
          kind: "assistant_text",
          id: "hist-txt-12",
          text: mdWithCode,
          createdAt: startedAt + 2_000,
        },
      ],
      failure: null,
      startedAt,
      completedAt: startedAt + 4_000,
    };
  }

  if (index === 18) {
    const detail = {
      category: "network" as const,
      code: "ETIMEDOUT",
      summary: "连接超时：FIND_FAILURE_SUMMARY_TOKEN",
      errorId: "doot-err-net-18",
      retryable: true,
      rawDetail: "connect ETIMEDOUT 127.0.0.1",
      rawDetailTruncated: false,
    };
    return {
      id: turnId,
      prompt: `历史提问 #${index}：模拟网络失败以便搜索失败摘要`,
      response: "",
      status: "failed",
      error: "Network timeout",
      items: [
        {
          kind: "failure",
          id: "hist-fail-18",
          detail,
          createdAt: startedAt + 2_000,
        },
      ],
      failure: detail,
      startedAt,
      completedAt: startedAt + 3_000,
    };
  }

  const body =
    `历史轮次 #${index}：验证冻结历史虚拟化容器在多轮对话中的平滑滚动与行高缓存稳定性。`.repeat(
      3,
    );
  return {
    id: turnId,
    prompt: `历史提问 #${index}：检查虚拟化列表行为`,
    response: body,
    status: "completed",
    error: null,
    items: [
      {
        kind: "assistant_text",
        id: `hist-txt-${index}`,
        text: body,
        createdAt: startedAt + 2_000,
      },
    ],
    failure: null,
    startedAt,
    completedAt: startedAt + 4_000,
  };
}

// Builds a 24-turn frozen history thread + 1 active live tail turn for virtualization, scrolling, memory, and Mod+F tests.
function buildLongStreamThread(thread: Thread): ThreadSnapshot {
  const turns = Array.from({ length: 24 }, (_, index) =>
    buildHistoricalTurn(index),
  );
  turns.push({
    id: "turn-live",
    prompt: "请并行输出流式代码块与实时终端日志。",
    response: "正在流式生成代码块：\n\n```typescript\nconst step = 10;\n",
    status: "running",
    error: null,
    items: [
      makeToolItem({
        id: "live-tool-ansi",
        toolKind: "command",
        title: "Stream live build logs",
        command: "cargo test --workspace --nocapture",
        status: "running",
        exitCode: null,
        completedAt: null,
        output: "\u001b[34m[00:01]\u001b[0m starting live stream...\n",
      }),
      {
        kind: "assistant_text",
        id: "live-txt-0",
        text: "正在流式生成代码块：\n\n```typescript\nconst step = 10;\n",
        createdAt: BASE_TIME + 200_000,
      },
    ],
    failure: null,
    startedAt: BASE_TIME + 199_000,
    completedAt: null,
  });

  return {
    thread,
    seq: 100,
    turns,
    requests: [],
    plan: null,
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: turns.length,
  };
}

// Builds the complete multi-thread Playwright preview seed with configurable initial theme and active thread.
export function buildStep10PreviewSeed(options: {
  theme: "dark" | "light";
  activeThreadId: string;
}): DootPreviewSeed {
  const workspace: Workspace = {
    id: "ws-doot",
    path: "D:/Project/Doot",
    name: "Doot",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: BASE_TIME + 500_000,
  };
  const makeThread = (
    id: string,
    provider: Thread["provider"]["provider"],
    title: string,
    offset: number,
  ): Thread => ({
    id,
    workspaceId: workspace.id,
    workspace: workspace.path,
    provider: { provider },
    title,
    titleLocked: false,
    nativeSession: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: BASE_TIME + 500_000 - offset,
    updatedAt: BASE_TIME + 500_000 - offset,
  });

  const richThread = makeThread(
    "thread-rich-samples",
    "codex",
    "第 10 步四类容量样本验收",
    0,
  );
  const secThread = makeThread(
    "thread-security",
    "claude_code",
    "外部内容受控渲染安全测试",
    10_000,
  );
  const longStreamThread = makeThread(
    "thread-long-stream",
    "codex",
    "高频长输出与搜索记忆验收",
    20_000,
  );
  const switchTargetThread = makeThread(
    "thread-switch-target",
    "antigravity",
    "切换目标对照线程",
    30_000,
  );

  return {
    settings: {
      theme: options.theme,
      language: "zh-cn",
      onboardingDismissed: true,
      defaultProvider: "codex",
    },
    workspaces: [workspace],
    threads: [richThread, secThread, longStreamThread, switchTargetThread],
    activeWorkspaceId: workspace.id,
    activeThreadId: options.activeThreadId,
    snapshots: {
      [richThread.id]: buildRichSamplesThread(richThread),
      [secThread.id]: { snapshot: buildSecurityThread(secThread) },
      [longStreamThread.id]: {
        snapshot: buildLongStreamThread(longStreamThread),
      },
      [switchTargetThread.id]: {
        snapshot: {
          thread: switchTargetThread,
          seq: 1,
          turns: [
            {
              id: "switch-turn-1",
              prompt: "切换到对照线程",
              response:
                "对照线程就绪，用于验证切回原线程时不丢滚动位与折叠态。",
              status: "completed",
              error: null,
              items: [
                {
                  kind: "assistant_text",
                  id: "switch-txt-1",
                  text: "对照线程就绪，用于验证切回原线程时不丢滚动位与折叠态。",
                  createdAt: BASE_TIME,
                },
              ],
              failure: null,
              startedAt: BASE_TIME,
              completedAt: BASE_TIME + 1_000,
            },
          ],
          requests: [],
          plan: null,
          olderCursor: null,
          hasMoreHistory: false,
          totalTurnCount: 1,
        },
      },
    },
  };
}
