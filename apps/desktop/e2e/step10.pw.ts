/**
 * End-to-end Playwright verification for Step 10 (#25):
 * - Four ADR 0004 capacity/lifecycle samples (normal, interrupted, exact 64 KiB / 32 KiB / 4 KiB caps, over cap)
 *   in dark & light themes at default (1120x740) and narrow (800x560) viewports
 * - Controlled external content rendering & zero external fetch security assertions
 * - Frozen history virtualization + normal-flow live tail + upward-scroll precedence under high-frequency deltas
 * - Thread-switch dual memory preserving both reading scroll position and disclosure expansion state
 * - Mod+F search across unmounted rows, collapsed work folds/groups, live connected CSS Custom Highlights, and failures
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { expect, type Page, test } from "@playwright/test";
import type { DootPreviewSeed } from "../ui/agent/previewBridge";
import {
  FIND_HIGHLIGHT_ACTIVE_NAME,
  FIND_HIGHLIGHT_NAME,
} from "../ui/features/threads/markdownFindHighlight";
import { buildStep10PreviewSeed } from "./step10Fixtures";

const SCREENSHOT_DIR = process.env.DOOT_E2E_SCREENSHOT_DIR ?? "";

interface ViewportVariant {
  theme: "dark" | "light";
  viewport: { width: number; height: number };
  label: string;
}

const FULL_THEME_VIEWPORT_MATRIX: readonly ViewportVariant[] = [
  {
    theme: "dark",
    viewport: { width: 1120, height: 740 },
    label: "dark-default",
  },
  {
    theme: "light",
    viewport: { width: 1120, height: 740 },
    label: "light-default",
  },
  {
    theme: "dark",
    viewport: { width: 800, height: 560 },
    label: "dark-narrow",
  },
  {
    theme: "light",
    viewport: { width: 800, height: 560 },
    label: "light-narrow",
  },
];

const DUAL_BEHAVIOR_MATRIX: readonly ViewportVariant[] = [
  {
    theme: "dark",
    viewport: { width: 1120, height: 740 },
    label: "dark-default",
  },
  {
    theme: "light",
    viewport: { width: 800, height: 560 },
    label: "light-narrow",
  },
];

// Seeds the dev browser preview bridge before React boots, captures uncaught page errors, and waits for timeline mount.
async function openSeededApp(
  page: Page,
  seed: DootPreviewSeed,
  viewport: { width: number; height: number },
): Promise<string[]> {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  await page.setViewportSize(viewport);
  await page.addInitScript((payload) => {
    (
      window as unknown as { __DOOT_PREVIEW_SEED__?: unknown }
    ).__DOOT_PREVIEW_SEED__ = payload;
  }, seed);
  await page.goto("/");
  await expect(page.getByTestId("conversation-timeline")).toBeVisible();
  return pageErrors;
}

// Optionally captures a settled screenshot when DOOT_E2E_SCREENSHOT_DIR is provided for visual inspection.
async function maybeCaptureScreenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, `${name}.png`),
    fullPage: false,
    animations: "disabled",
  });
}

// Verifies over-cap >64 KiB output & >32 KiB structured input truncation notices, failure modal, and plan popover.
async function verifyOverCapAndOverlays(
  page: Page,
  label: string,
): Promise<void> {
  await expect(page.getByTestId("turn-failure-card")).toBeVisible();
  await expect(page.getByTestId("turn-failure-error-id")).toHaveText(
    "doot-err-4290-abcd",
  );

  const overCapGroup = page
    .locator(
      '[data-row-key="turn-over-cap-failed:assistant"] [data-testid="activity-group"] button',
    )
    .first();
  await overCapGroup.click();

  await page
    .locator('[data-search-target-id="tool-over-64k"] button')
    .first()
    .click();
  await expect(page.getByTestId("ansi-output-truncated")).toBeVisible();
  await expect(page.getByTestId("ansi-output-box")).toContainText(
    "[OVER-CAP-TAIL-RETAINED]",
  );

  await page
    .locator('[data-search-target-id="tool-over-32k-input"] button')
    .first()
    .click();
  const overCap32kDetail = page.locator(
    '[data-search-target-id="tool-over-32k-input"] [data-testid="tool-call-detail"]',
  );
  await expect(overCap32kDetail).toBeVisible();
  await expect(overCap32kDetail).toContainText("32 KiB");

  const beforeModalScroll = await page
    .getByTestId("conversation-timeline")
    .evaluate((el) => el.scrollTop);
  await page.getByTestId("turn-failure-details-button").click();
  const failureModal = page.getByTestId("turn-failure-modal");
  await expect(failureModal).toBeVisible();
  await expect(failureModal).toContainText("Authorization: [REDACTED]");
  const afterModalScroll = await page
    .getByTestId("conversation-timeline")
    .evaluate((el) => el.scrollTop);
  expect(Math.abs(afterModalScroll - beforeModalScroll)).toBeLessThanOrEqual(4);
  await page.keyboard.press("Escape");
  await expect(failureModal).toBeHidden();

  const planCapsule = page.getByTestId("execution-plan-capsule");
  await expect(planCapsule).toContainText("1/4");
  await planCapsule.click();
  const planPopover = page.getByTestId("execution-plan-popover");
  await expect(planPopover).toBeVisible();
  await expect(planPopover).toContainText("核验 64 KiB 终端输出与截断提示");
  await maybeCaptureScreenshot(page, `step10-plan-failure-${label}`);
  await page.keyboard.press("Escape");
  await expect(planPopover).toBeHidden();
}

// Verifies exact-cap 4 KiB preview, 64 KiB ANSI output, and 32 KiB structured input render with zero truncation notices.
async function verifyExactCapSample(page: Page): Promise<void> {
  const exactRow = page.locator('[data-row-key="turn-exact-cap:assistant"]');
  await exactRow.scrollIntoViewIfNeeded();
  await exactRow
    .locator('[data-testid="completed-work-fold"] > button')
    .click();
  await exactRow.locator('[data-testid="activity-group"] > button').click();

  await exactRow
    .locator('[data-search-target-id="tool-exact-4k-preview"] button')
    .first()
    .click();
  const previewDetail = exactRow.locator(
    '[data-search-target-id="tool-exact-4k-preview"] [data-testid="tool-call-detail"]',
  );
  await expect(previewDetail).toContainText("[EXACT-4K-PREVIEW]");
  await expect(previewDetail).toContainText("[END-4K]");
  await expect(previewDetail.getByTestId("ansi-output-truncated")).toHaveCount(
    0,
  );

  await exactRow
    .locator('[data-search-target-id="tool-exact-64k"] button')
    .first()
    .click();
  const output64kDetail = exactRow.locator(
    '[data-search-target-id="tool-exact-64k"] [data-testid="tool-call-detail"]',
  );
  await expect(output64kDetail).toContainText("[EXACT-64K-START]");
  await expect(output64kDetail).toContainText("[EXACT-64K-END]");
  await expect(
    output64kDetail.getByTestId("ansi-output-truncated"),
  ).toHaveCount(0);

  await exactRow
    .locator('[data-search-target-id="tool-exact-32k-input"] button')
    .first()
    .click();
  const input32kDetail = exactRow.locator(
    '[data-search-target-id="tool-exact-32k-input"] [data-testid="tool-call-detail"]',
  );
  await expect(input32kDetail).toContainText("EXACT-32K-END");
  await expect(input32kDetail).not.toContainText("32 KiB");
}

// Verifies normal Markdown sample (CJK, dollar guard, KaTeX, GFM table, Shiki, Mermaid), interrupted turn, and Retry.
async function verifyNormalInterruptedAndRetry(
  page: Page,
  label: string,
): Promise<void> {
  await page.getByTestId("conversation-timeline").evaluate((el) => {
    el.scrollTop = 0;
  });
  const normalRow = page.locator('[data-row-key="turn-normal:assistant"]');
  await expect(normalRow).toBeVisible();
  await expect(normalRow).toContainText("$5-$10");
  await expect(normalRow).toContainText("$HOME/.doot");
  await expect(normalRow.locator(".katex").first()).toBeVisible();
  await expect(normalRow.locator("table")).toBeVisible();
  await expect(
    normalRow.locator('[data-markdown-code-block][data-language="typescript"]'),
  ).toHaveAttribute("data-highlighted", "true");
  await expect(
    normalRow.locator('[data-markdown-code-block][data-language="mermaid"]'),
  ).toBeVisible();

  const interruptedRow = page.locator(
    '[data-row-key="turn-interrupted:assistant"]',
  );
  await expect(interruptedRow).toBeVisible();
  await expect(interruptedRow.getByTestId("completed-work-fold")).toHaveCount(
    0,
  );
  await maybeCaptureScreenshot(page, `step10-markdown-${label}`);

  await page.getByTestId("conversation-timeline").evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await page.getByTestId("turn-failure-retry-button").click();
  await expect(
    page.getByText(
      "[Preview] Received: 验证超出上限截断与轮次级失败详情弹窗和重试。",
    ),
  ).toBeVisible();
  await expect(page.getByTestId("turn-failure-retry-button")).toHaveCount(0);
}

// Reads live connected CSS Custom Highlight Range counts for passive and active find highlights.
async function readConnectedHighlightState(page: Page) {
  return page.evaluate(
    ({ activeName, passiveName }) => {
      const highlights = (
        globalThis as unknown as {
          CSS?: { highlights?: Map<string, Iterable<Range>> };
        }
      ).CSS?.highlights;
      const countConnected = (name: string) => {
        const entry = highlights?.get(name);
        if (!entry) return 0;
        let connected = 0;
        for (const range of entry) {
          if (
            range.startContainer.isConnected &&
            range.endContainer.isConnected
          ) {
            connected += 1;
          }
        }
        return connected;
      };
      return {
        activeConnected: countConnected(activeName),
        passiveConnected: countConnected(passiveName),
        markTagsInsideCode: document.querySelectorAll(
          "[data-markdown-code-block] mark",
        ).length,
      };
    },
    {
      activeName: FIND_HIGHLIGHT_ACTIVE_NAME,
      passiveName: FIND_HIGHLIGHT_NAME,
    },
  );
}

test.describe("Step 10 dual-theme four-sample verification", () => {
  for (const variant of FULL_THEME_VIEWPORT_MATRIX) {
    test(`renders normal, interrupted, exact-cap (64/32/4 KiB), over-cap, plan popover, and failure modal (${variant.label})`, async ({
      page,
    }) => {
      const seed = buildStep10PreviewSeed({
        theme: variant.theme,
        activeThreadId: "thread-rich-samples",
      });
      const pageErrors = await openSeededApp(page, seed, variant.viewport);

      const hasDarkClass = await page.evaluate(() =>
        document.documentElement.classList.contains("dark"),
      );
      expect(hasDarkClass).toBe(variant.theme === "dark");
      const noDocumentOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      );
      expect(noDocumentOverflow).toBe(true);

      await verifyOverCapAndOverlays(page, variant.label);
      await verifyExactCapSample(page);
      await verifyNormalInterruptedAndRetry(page, variant.label);
      expect(pageErrors).toEqual([]);
    });
  }
});

test.describe("Step 10 security, live-tail streaming, memory, and Mod+F across dual themes & viewports", () => {
  for (const variant of DUAL_BEHAVIOR_MATRIX) {
    test(`enforces controlled external content rendering (${variant.label})`, async ({
      page,
    }) => {
      const externalRequests: string[] = [];
      await page.route("**/*", (route) => {
        const url = route.request().url();
        if (!url.startsWith("http://127.0.0.1:1425")) {
          externalRequests.push(url);
          void route.abort();
          return;
        }
        void route.continue();
      });
      await page.addInitScript(() => {
        const calls: unknown[][] = [];
        (
          window as unknown as { __OPENED_URLS__?: unknown[][] }
        ).__OPENED_URLS__ = calls;
        window.open = (...args: unknown[]) => {
          calls.push(args);
          return null;
        };
      });

      const seed = buildStep10PreviewSeed({
        theme: variant.theme,
        activeThreadId: "thread-security",
      });
      const pageErrors = await openSeededApp(page, seed, variant.viewport);

      const row = page.locator('[data-row-key="turn-sec-1:assistant"]');
      await expect(row).toBeVisible();
      expect(
        await page.evaluate(
          () => (window as unknown as { __DOOT_XSS__?: unknown }).__DOOT_XSS__,
        ),
      ).toBeUndefined();
      await expect(row.locator("iframe")).toHaveCount(0);
      await expect(row.locator('img[src^="http"]')).toHaveCount(0);
      expect(externalRequests).toEqual([]);

      const imgCard = row.locator("[data-markdown-external-image]");
      await expect(imgCard).toHaveAttribute("data-image-host", "evil.example");
      await expect(row.locator('a[href^="javascript:"]')).toHaveCount(0);
      await expect(row.locator('a[href^="file:"]')).toHaveCount(0);

      const initialUrl = page.url();
      await row.getByText("安全文档链接").click();
      expect(page.url()).toBe(initialUrl);
      const opened = await page.evaluate(
        () =>
          (window as unknown as { __OPENED_URLS__?: unknown[][] })
            .__OPENED_URLS__,
      );
      expect(opened).toEqual([
        ["https://example.com/doot-docs", "_blank", "noopener,noreferrer"],
      ]);
      expect(pageErrors).toEqual([]);
    });

    test(`partitions frozen history from live tail and honors upward scroll (${variant.label})`, async ({
      page,
    }) => {
      const seed = buildStep10PreviewSeed({
        theme: variant.theme,
        activeThreadId: "thread-long-stream",
      });
      const pageErrors = await openSeededApp(page, seed, variant.viewport);

      const timeline = page.getByTestId("conversation-timeline");
      const frozenHistory = page.getByTestId("timeline-frozen-history");
      const liveTail = page.getByTestId("timeline-live-tail");
      await expect(frozenHistory).toBeVisible();
      await expect(liveTail).toBeVisible();

      expect(
        await timeline.evaluate((el) => getComputedStyle(el).overflowAnchor),
      ).toBe("none");
      expect(
        await frozenHistory.locator("[data-row-key]").count(),
      ).toBeLessThan(26);
      expect(await liveTail.locator('[data-live-tail="true"]').count()).toBe(2);

      // Stream code fence completion + ANSI output deltas while pinned.
      await page.evaluate(async () => {
        const api = window.__DOOT_PREVIEW__;
        if (!api) throw new Error("Preview bridge missing");
        let seq = 100;
        const chunks = [
          "const status = 'streaming';\n",
          "export function ping() { return status; }\n```\n\n",
          "代码块闭合后继续输出长文本段落。\n".repeat(4),
        ];
        for (const chunk of chunks) {
          seq += 1;
          api.pushStream("thread-long-stream", {
            type: "event",
            seq,
            change: {
              type: "textDelta",
              turnId: "turn-live",
              itemId: "live-txt-0",
              text: chunk,
            },
          });
          seq += 1;
          api.pushStream("thread-long-stream", {
            type: "event",
            seq,
            change: {
              type: "turnItemDelta",
              turnId: "turn-live",
              itemId: "live-tool-ansi",
              field: "tool_output",
              text: `\u001b[32m[chunk ${seq}]\u001b[0m streaming line...\n`,
              replace: false,
              truncated: false,
            },
          });
          await new Promise((r) => setTimeout(r, 30));
        }
      });

      await expect(
        liveTail.locator('[data-markdown-code-block][data-highlighted="true"]'),
      ).toBeVisible();

      const box = await timeline.boundingBox();
      if (!box) throw new Error("Timeline bounding box missing");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, -520);

      const scrollToBottomBtn = page.getByTestId("scroll-to-bottom-button");
      await expect(scrollToBottomBtn).toBeVisible();
      const pinnedAwayTop = await timeline.evaluate((el) => el.scrollTop);

      await page.evaluate(async () => {
        const api = window.__DOOT_PREVIEW__;
        if (!api) throw new Error("Preview bridge missing");
        let seq = 106;
        for (let i = 0; i < 10; i += 1) {
          seq += 1;
          api.pushStream("thread-long-stream", {
            type: "event",
            seq,
            change: {
              type: "textDelta",
              turnId: "turn-live",
              itemId: "live-txt-0",
              text: `\n流式追加段落 #${i}：高频长输出到达时禁止拉回用户阅读位置。`,
            },
          });
          await new Promise((r) => setTimeout(r, 25));
        }
      });

      expect(await timeline.evaluate((el) => el.scrollTop)).toBeLessThanOrEqual(
        pinnedAwayTop + 4,
      );
      await scrollToBottomBtn.click();
      await expect(scrollToBottomBtn).toBeHidden();
      expect(
        await timeline.evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
        ),
      ).toBeLessThanOrEqual(40);
      expect(pageErrors).toEqual([]);
    });

    test(`preserves scroll offset and nested disclosures across thread switches (${variant.label})`, async ({
      page,
    }) => {
      const seed = buildStep10PreviewSeed({
        theme: variant.theme,
        activeThreadId: "thread-long-stream",
      });
      const pageErrors = await openSeededApp(page, seed, variant.viewport);

      const timeline = page.getByTestId("conversation-timeline");
      await page.keyboard.press("Control+f");
      await page
        .locator('search input[type="text"]')
        .fill("FIND_MARKDOWN_SHIKI_TOKEN");
      const turn12 = page.locator('[data-row-key="hist-turn-12:assistant"]');
      await expect(turn12).toBeVisible();
      await page.keyboard.press("Escape");

      const foldBtn = turn12.locator(
        '[data-testid="completed-work-fold"] > button',
      );
      await foldBtn.click();
      const groupBtn = turn12.locator(
        '[data-testid="activity-group"] > button',
      );
      await groupBtn.click();
      const toolBtn = turn12
        .locator('[data-search-target-id="mem-tool-1"] button')
        .first();
      await toolBtn.click();
      await expect(toolBtn).toHaveAttribute("aria-expanded", "true");

      const savedScrollTop = await timeline.evaluate((el) => el.scrollTop);
      expect(savedScrollTop).toBeGreaterThan(200);

      await page.getByText("切换目标对照线程").click();
      await expect(
        page.getByText(
          "对照线程就绪，用于验证切回原线程时不丢滚动位与折叠态。",
        ),
      ).toBeVisible();
      await page.getByText("高频长输出与搜索记忆验收").click();
      await expect(turn12).toBeVisible();

      const restoredScrollTop = await timeline.evaluate((el) => el.scrollTop);
      expect(Math.abs(restoredScrollTop - savedScrollTop)).toBeLessThanOrEqual(
        24,
      );
      await expect(foldBtn).toHaveAttribute("aria-expanded", "true");
      await expect(groupBtn).toHaveAttribute("aria-expanded", "true");
      await expect(toolBtn).toHaveAttribute("aria-expanded", "true");
      expect(pageErrors).toEqual([]);
    });

    test(`Mod+F searches unmounted rows, auto-expands disclosures, and keeps CSS highlights connected (${variant.label})`, async ({
      page,
    }) => {
      const seed = buildStep10PreviewSeed({
        theme: variant.theme,
        activeThreadId: "thread-long-stream",
      });
      const pageErrors = await openSeededApp(page, seed, variant.viewport);

      await page.keyboard.press("Control+f");
      const searchInput = page.locator('search input[type="text"]');
      await expect(searchInput).toBeFocused();

      // 1) Unloaded 64 KiB output token is excluded.
      await searchInput.fill("FIND_EXCLUDED_64K_OUTPUT_TOKEN");
      await expect(page.locator("search")).toContainText("0 / 0");

      // 2) Collapsed tool command in unmounted Turn 1 auto-expands fold + activity group.
      await searchInput.fill("FIND_UNMOUNTED_TOOL_CMD_TOKEN");
      await expect(page.locator("search")).toContainText("1 / 1");
      await expect(
        page.locator('[data-search-target-id="hist-tool-search-target"]'),
      ).toBeInViewport();

      // 3) Folded intermediate Markdown inside completed work fold receives live connected CSS highlight after auto-expand.
      await searchInput.fill("FIND_FOLDED_MARKDOWN_TOKEN");
      await expect(page.locator("search")).toContainText("1 / 1");
      await expect
        .poll(
          async () => (await readConnectedHighlightState(page)).activeConnected,
        )
        .toBeGreaterThanOrEqual(1);

      // 4) Async Shiki code block receives live connected CSS Custom Highlights with zero DOM <mark> mutation.
      await searchInput.fill("FIND_MARKDOWN_SHIKI_TOKEN");
      await expect(page.locator("search")).toContainText("1 / 2");
      const shikiBlock = page.locator(
        '[data-row-key="hist-turn-12:assistant"] [data-markdown-code-block][data-language="typescript"]',
      );
      await expect(shikiBlock).toHaveAttribute("data-highlighted", "true");
      await expect
        .poll(async () => readConnectedHighlightState(page))
        .toEqual({
          activeConnected: 1,
          passiveConnected: 1,
          markTagsInsideCode: 0,
        });

      // 5) Failure summary matches and scrolls failure card into viewport.
      await searchInput.fill("FIND_FAILURE_SUMMARY_TOKEN");
      await expect(page.locator("search")).toContainText("1 / 1");
      await expect(
        page.locator('[data-search-target-id="hist-turn-18:failure"]'),
      ).toBeInViewport();
      expect(pageErrors).toEqual([]);
    });
  }
});
