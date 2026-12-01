/**
 * Bridges the React lifecycle to the desktop host using startup.rs as the contract source.
 * Only categories cross IPC. Exception messages and stacks stay out of local diagnostics.
 */
import type { UiFailure } from "@pamu/contracts";
import { isTauri } from "@tauri-apps/api/core";
import { invokeHostCommand } from "./tauri/invokeCommand";

const reported = new Set<UiFailure>();

// Reports each failure category once per document and exposes the host's identifier.
export function reportUiFailure(kind: UiFailure): void {
  if (!isTauri() || reported.has(kind)) return;
  reported.add(kind);
  void invokeHostCommand<string>("report_ui_failure", { kind })
    .then((id) => console.error(`Pamu 界面错误编号：${id}`))
    .catch(() => console.error("Pamu 无法向桌面宿主报告界面异常"));
}

// Captures script and promise failures without forwarding their contents.
export function watchUiFailures(): void {
  if (!isTauri()) return;
  window.addEventListener("error", () => reportUiFailure("script"));
  window.addEventListener("unhandledrejection", () =>
    reportUiFailure("unhandled_rejection"),
  );
}

// Notifies the host after React commits the first screen.
export function notifyMainWindowReady(): void {
  if (!isTauri()) return;
  void invokeHostCommand("main_window_ready").catch(() =>
    reportUiFailure("script"),
  );
}
