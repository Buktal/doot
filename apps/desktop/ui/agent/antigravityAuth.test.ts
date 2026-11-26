import { describe, expect, test } from "bun:test";
import {
  isAntigravityAuthEvent,
  logoutAntigravity,
  startAntigravityLogin,
} from "./antigravityAuth";

describe("antigravityAuth facade & type guards", () => {
  test("validates all tagged AntigravityAuthEvent variants and rejects malformed payloads", () => {
    expect(
      isAntigravityAuthEvent({ type: "started", instanceId: "antigravity" }),
    ).toBe(true);
    expect(
      isAntigravityAuthEvent({
        type: "authUrl",
        instanceId: "antigravity",
        url: "https://accounts.google.com/o/oauth2/v2/auth",
      }),
    ).toBe(true);
    expect(
      isAntigravityAuthEvent({
        type: "hint",
        instanceId: "antigravity",
        code: "connectivity",
        message: "Waiting for Google",
      }),
    ).toBe(true);
    expect(
      isAntigravityAuthEvent({
        type: "completed",
        instanceId: "antigravity",
        auth: {
          status: "authenticated",
          label: "Google Account",
          account: "dev@example.com",
        },
      }),
    ).toBe(true);
    expect(
      isAntigravityAuthEvent({ type: "cancelled", instanceId: "antigravity" }),
    ).toBe(true);
    expect(
      isAntigravityAuthEvent({
        type: "failed",
        instanceId: "antigravity",
        reason: "Timed out",
      }),
    ).toBe(true);

    expect(isAntigravityAuthEvent(null)).toBe(false);
    expect(
      isAntigravityAuthEvent({ type: "authUrl", instanceId: "antigravity" }),
    ).toBe(false);
    expect(
      isAntigravityAuthEvent({
        type: "completed",
        instanceId: "antigravity",
        auth: { status: "bogus" },
      }),
    ).toBe(false);
    expect(
      isAntigravityAuthEvent({ type: "unknown", instanceId: "antigravity" }),
    ).toBe(false);
  });

  test("provides safe non-Tauri preview fallbacks", async () => {
    expect(await startAntigravityLogin("antigravity")).toEqual({
      instanceId: "antigravity",
      started: false,
    });
    expect(await logoutAntigravity("antigravity")).toEqual({
      status: "unauthenticated",
      detail: null,
    });
  });
});
