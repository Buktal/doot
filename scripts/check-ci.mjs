/**
 * Mirrors `.github/workflows/ci.yml` locally so formatting, lints, generated contracts,
 * type checks, TypeScript tests, Clippy, and Rust workspace tests run in one command.
 */
import { spawnSync } from "node:child_process";
import process from "node:process";

const IS_WINDOWS = process.platform === "win32";

const CI_STEPS = [
  {
    name: "Check formatting and lint",
    command: "bunx",
    args: ["--no-install", "biome", "ci", "--error-on-warnings"],
  },
  {
    name: "Check design system tokens",
    command: "bun",
    args: ["run", "check:design"],
  },
  {
    name: "Check architecture and structure rules",
    command: "bun",
    args: ["run", "check:structure"],
  },
  {
    name: "Check Rust formatting",
    command: "cargo",
    args: ["fmt", "--all", "--check"],
  },
  {
    name: "Build generated TypeScript contracts",
    command: "bun",
    args: ["run", "build:contracts"],
  },
  {
    name: "Verify generated TypeScript contracts are clean",
    command: "git",
    args: ["diff", "--exit-code", "--", "packages/contracts"],
  },
  {
    name: "Build Claude bridge",
    command: "bun",
    args: ["run", "build:claude"],
  },
  {
    name: "Type-check the app",
    command: "bunx",
    args: ["--no-install", "tsc", "-b"],
  },
  {
    name: "Type-check app tests",
    command: "bunx",
    args: ["--no-install", "tsc", "-p", "apps/desktop/tsconfig.test.json"],
  },
  {
    name: "Type-check scripts and tests",
    command: "bunx",
    args: ["--no-install", "tsc", "-p", "scripts/tsconfig.json"],
  },
  {
    name: "Run TypeScript tests",
    command: "bun",
    args: ["test"],
  },
  {
    name: "Check Rust lints",
    command: "cargo",
    args: [
      "clippy",
      "--locked",
      "--workspace",
      "--all-targets",
      "--",
      "-D",
      "warnings",
    ],
  },
  {
    name: "Run Rust workspace tests",
    command: "cargo",
    args: ["test", "--locked", "--workspace", "--no-fail-fast"],
  },
];

// Executes one CI step with platform-safe command resolution and exits immediately on failure.
function runStep(step, index, total) {
  const startMs = Date.now();
  console.log(`\n[${index + 1}/${total}] ${step.name}`);
  // Windows invokes npm/nvm-managed bun shims through `cmd.exe /c` without `shell: true` to avoid DEP0190 warnings and `.ps1` policy blocks.
  const isBunShim =
    IS_WINDOWS && (step.command === "bun" || step.command === "bunx");
  const executable = isBunShim
    ? (process.env.ComSpec ?? "cmd.exe")
    : step.command;
  const spawnArgs = isBunShim
    ? ["/d", "/s", "/c", `${step.command}.cmd`, ...step.args]
    : step.args;
  const result = spawnSync(executable, spawnArgs, {
    stdio: "inherit",
  });

  if (result.error) {
    console.error(`Failed to launch ${executable}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(
      `\nCI check failed at [${index + 1}/${total}] ${step.name} (exit code ${result.status ?? 1}).`,
    );
    process.exit(result.status ?? 1);
  }

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
  console.log(`Passed [${index + 1}/${total}] ${step.name} (${elapsedSec}s)`);
}

const suiteStartMs = Date.now();
CI_STEPS.forEach((step, index) => {
  runStep(step, index, CI_STEPS.length);
});

const totalSec = ((Date.now() - suiteStartMs) / 1000).toFixed(1);
console.log(`\nAll ${CI_STEPS.length} CI checks passed in ${totalSec}s.`);
