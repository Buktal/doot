/**
 * Behavior tests for the desktop shell command entry in `shell.ts`.
 * The destructured pass-through host commands are covered at the desktop adapter seam; this file
 * only verifies that `openExternalUrl` enforces the protocol allowlist before delegating.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { openExternalUrl } from "@/agent/shell";
import {
  installTestTransports,
  resetTestTransports,
} from "../support/transportHarness";

afterEach(() => {
  resetTestTransports();
});

describe("shell entry URL validation", () => {
  test("rejects unsupported protocols before delegating and forwards allowed URLs verbatim", async () => {
    const forwarded: string[] = [];
    installTestTransports({
      shell: {
        openExternalUrl: async (url) => {
          forwarded.push(url);
        },
      },
    });

    await expect(openExternalUrl("javascript:alert(1)")).rejects.toThrow(
      "Unsupported external URL protocol",
    );
    expect(forwarded).toEqual([]);

    await openExternalUrl("https://github.com/Buktal/pamu");
    expect(forwarded).toEqual(["https://github.com/Buktal/pamu"]);
  });
});
