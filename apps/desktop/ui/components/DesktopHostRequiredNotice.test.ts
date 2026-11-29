/**
 * Unit tests for the top-level non-desktop host notice screen (`DesktopHostRequiredNotice`)
 * and desktop host gating helper (`shouldMountDesktopApp`).
 * Verifies bilingual zh-CN / en-US rendering, dev command guidance, and zero backend IPC invocations.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { installTestTransports, resetTestTransports } from "@/agent/testing";
import i18n from "@/lib/i18n";
import {
  DesktopHostRequiredNotice,
  shouldMountDesktopApp,
} from "./DesktopHostRequiredNotice";

// Renders the notice component under a specific bundled locale.
async function renderNotice(locale: "zh-CN" | "en-US"): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(DesktopHostRequiredNotice),
    ),
  );
}

afterEach(async () => {
  resetTestTransports();
  await i18n.changeLanguage("zh-CN");
});

describe("DesktopHostRequiredNotice", () => {
  test("renders clear zh-CN and en-US desktop-only notices with bun run tauri dev guidance and zero IPC", async () => {
    // Fail loudly if rendering the notice attempts any AgentTransport or ShellTransport IPC call.
    installTestTransports({ agent: {}, shell: {} });

    const zhHtml = await renderNotice("zh-CN");
    expect(zhHtml).toContain('data-testid="desktop-host-required-notice"');
    expect(zhHtml).toContain("Doot");
    expect(zhHtml).toContain("请在 Doot 桌面应用中运行");
    expect(zhHtml).toContain("bun run tauri dev");

    const enHtml = await renderNotice("en-US");
    expect(enHtml).toContain('data-testid="desktop-host-required-notice"');
    expect(enHtml).toContain("Doot");
    expect(enHtml).toContain("Desktop App Required");
    expect(enHtml).toContain("bun run tauri dev");
  });

  test("gates desktop workbench mounting strictly on Tauri runtime detection", () => {
    expect(shouldMountDesktopApp(() => true)).toBe(true);
    expect(shouldMountDesktopApp(() => false)).toBe(false);
    // In Bun test / plain browser runtime without Tauri globals, default detection returns false.
    expect(shouldMountDesktopApp()).toBe(false);
  });
});
