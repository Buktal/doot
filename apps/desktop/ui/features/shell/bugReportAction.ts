/**
 * Shared host-action helper for opening pre-filled GitHub Bug Report URLs.
 * Reads live desktop host version, platform, and packaging kind from Zustand stores by default
 * while accepting explicit snapshot and URL-opener overrides for deterministic unit tests.
 */
import { type HostPlatform, openExternalUrl } from "@/agent/shell";
import type { DesktopUpdatePackagingKind } from "@/agent/types";
import { useShellStore } from "@/features/shell/shellStore";
import { useUpdaterStore } from "@/features/updater/updaterStore";
import { type BugReportArea, buildBugReportUrl } from "@/lib/feedbackLinks";

export interface BugReportActionOptions {
  area?: BugReportArea;
  errorId?: string | null;
  title?: string | null;
}

export interface BugReportHostSnapshot {
  version?: string | null;
  platform?: HostPlatform | null;
  packagingKind?: DesktopUpdatePackagingKind | null;
}

export interface OpenBugReportDeps {
  openUrl?: (url: string) => unknown;
  snapshot?: BugReportHostSnapshot;
}

// Builds a pre-filled GitHub Bug Report URL from live shell/updater store metadata or an explicit snapshot override.
export function buildCurrentBugReportUrl(
  options: BugReportActionOptions = {},
  snapshot?: BugReportHostSnapshot,
): string {
  const needsShellStore =
    snapshot?.version === undefined || snapshot?.platform === undefined;
  const needsUpdaterStore =
    snapshot?.version === undefined || snapshot?.packagingKind === undefined;
  const hostInfo = needsShellStore ? useShellStore.getState().hostInfo : null;
  const updateState = needsUpdaterStore
    ? useUpdaterStore.getState().state
    : null;

  return buildBugReportUrl({
    version:
      snapshot?.version !== undefined
        ? snapshot.version
        : updateState?.currentVersion || hostInfo?.version,
    platform:
      snapshot?.platform !== undefined ? snapshot.platform : hostInfo?.platform,
    packagingKind:
      snapshot?.packagingKind !== undefined
        ? snapshot.packagingKind
        : updateState?.packagingKind,
    area: options.area,
    errorId: options.errorId,
    title: options.title,
  });
}

// Opens the pre-filled GitHub Bug Report form in the host external browser using live or overridden metadata.
export function openBugReport(
  options: BugReportActionOptions = {},
  deps?: OpenBugReportDeps,
): void {
  const href = buildCurrentBugReportUrl(options, deps?.snapshot);
  const openUrl = deps?.openUrl ?? openExternalUrl;
  void openUrl(href);
}
