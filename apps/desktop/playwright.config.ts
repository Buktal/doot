/**
 * Playwright configuration for Doot desktop renderer end-to-end behavior and dual-theme visual verification.
 * Uses *.pw.ts test files so Bun's recursive unit test runner does not execute browser E2E specs.
 */
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /.*\.pw\.ts/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:1425",
    trace: "retain-on-failure",
    ...devices["Desktop Chrome"],
  },
  webServer: {
    command: "bun run dev -- --host 127.0.0.1 --port 1425 --strictPort",
    url: "http://127.0.0.1:1425",
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
