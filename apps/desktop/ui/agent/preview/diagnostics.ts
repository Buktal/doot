/**
 * Browser-preview diagnostic bundle fixture and test interceptors used outside the Tauri desktop host.
 */
import { isTauri } from "@tauri-apps/api/core";
import { DIAGNOSTIC_BUNDLE_MAX_BYTES } from "../runtimeConstants";
import type {
  DiagnosticBundleExportResult,
  DiagnosticBundlePreview,
} from "../types";

export interface PreviewDiagnosticBundleHandlers {
  preview?: () => Promise<DiagnosticBundlePreview>;
  exportBundle?: () => Promise<DiagnosticBundleExportResult>;
}

let previewDiagnosticBundleHandlers: PreviewDiagnosticBundleHandlers | null =
  null;

// Installs optional test interceptors for offline diagnostic bundle preview and export in non-Tauri tests.
export function setPreviewDiagnosticBundleHandlers(
  handlers: PreviewDiagnosticBundleHandlers | null,
): void {
  if (isTauri()) return;
  previewDiagnosticBundleHandlers = handlers;
}

// Resets diagnostic bundle preview test interceptors between unit tests.
export function resetPreviewDiagnosticBundleHandlers(): void {
  previewDiagnosticBundleHandlers = null;
}

// Builds a deterministic redacted browser-preview diagnostic bundle fixture.
export function createDefaultPreviewDiagnosticBundle(
  os: string,
): DiagnosticBundlePreview {
  const generatedAtMs = Date.now();
  const manifestExcerpt = JSON.stringify(
    {
      schemaVersion: 1,
      generatedAtMs,
      appVersion: "0.1.0",
      truncated: false,
      includedEvents: 2,
      omittedEvents: 0,
      excludedStores: [
        "secrets/",
        "agent.sqlite3*",
        "workspace source code",
        "terminal scrollback",
      ],
    },
    null,
    2,
  );
  const envExcerpt = JSON.stringify(
    {
      appVersion: "0.1.0",
      os,
      arch: "x86_64",
      packaging: "dev",
      logDirAvailable: false,
      registeredWorkspaceCount: 0,
    },
    null,
    2,
  );
  const logExcerpt = [
    JSON.stringify({
      timestamp_ms: generatedAtMs - 60_000,
      level: "INFO",
      stage: "startup",
      summary: "Doot preview session initialized in ~",
    }),
    JSON.stringify({
      timestamp_ms: generatedAtMs - 10_000,
      level: "WARN",
      stage: "provider",
      summary: "Provider check sample (max_tokens=4096, api_key=[REDACTED])",
    }),
  ].join("\n");

  return {
    schemaVersion: 1,
    generatedAtMs,
    appVersion: "0.1.0",
    runId: "preview-run-00000000",
    suggestedFileName: "doot-diagnostics-v0.1.0-preview.zip",
    maxBytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
    totalCompressedBytes: 1_280,
    totalUncompressedBytes:
      manifestExcerpt.length + envExcerpt.length + logExcerpt.length + 128,
    truncated: false,
    includedEvents: 2,
    omittedEvents: 0,
    includedErrorWarnEvents: 1,
    omittedErrorWarnEvents: 0,
    includedTimeRange: {
      startMs: generatedAtMs - 60_000,
      endMs: generatedAtMs - 10_000,
    },
    files: [
      {
        path: "manifest.json",
        uncompressedBytes: manifestExcerpt.length,
        compressedBytes: 240,
      },
      {
        path: "environment.json",
        uncompressedBytes: envExcerpt.length,
        compressedBytes: 180,
      },
      {
        path: "settings.redacted.json",
        uncompressedBytes: 64,
        compressedBytes: 60,
      },
      {
        path: "providers.redacted.json",
        uncompressedBytes: 64,
        compressedBytes: 60,
      },
      {
        path: "logs/doot.jsonl",
        uncompressedBytes: logExcerpt.length,
        compressedBytes: 220,
      },
    ],
    excludedStores: [
      "secrets/",
      "agent.sqlite3*",
      "workspace source code",
      "terminal scrollback",
    ],
    redactionSummary: {
      secretReplacements: 1,
      homePathReplacements: 1,
      workspacePathReplacements: 0,
      sensitiveFieldReplacements: 0,
      rules: [
        "transient-secret-store-values",
        "bearer-jwt-api-key-url-credentials",
        "sensitive-key-family-with-token-count-allowlist",
        "workspace-roots-to-workspace-n",
        "user-home-dir-to-tilde",
      ],
    },
    excerpts: [
      {
        path: "manifest.json",
        content: manifestExcerpt,
        truncated: false,
        totalBytes: manifestExcerpt.length,
      },
      {
        path: "environment.json",
        content: envExcerpt,
        truncated: false,
        totalBytes: envExcerpt.length,
      },
      {
        path: "logs/doot.jsonl",
        content: logExcerpt,
        truncated: false,
        totalBytes: logExcerpt.length,
      },
    ],
  };
}

// Invokes the preview diagnostic bundle preview handler or returns the default browser fixture.
export async function runPreviewDiagnosticBundlePreview(
  os: string,
): Promise<DiagnosticBundlePreview> {
  return previewDiagnosticBundleHandlers?.preview
    ? previewDiagnosticBundleHandlers.preview()
    : createDefaultPreviewDiagnosticBundle(os);
}

// Invokes the preview diagnostic bundle export handler or returns a non-saved browser fallback result.
export async function runPreviewDiagnosticBundleExport(): Promise<DiagnosticBundleExportResult> {
  return previewDiagnosticBundleHandlers?.exportBundle
    ? previewDiagnosticBundleHandlers.exportBundle()
    : {
        saved: false,
        filePath: null,
        bytesWritten: 0,
        truncated: false,
        includedEvents: 2,
        omittedEvents: 0,
      };
}
