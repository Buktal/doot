/**
 * Browser-preview workspace `@` file search and pre-submit reference validation mirror.
 */
import type {
  WorkspaceFileEntry,
  WorkspaceFileSearchResponse,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "../types";
import { previewStore } from "./store";

// Normalizes a workspace path string for case-insensitive browser-preview lookup.
export function normalizePreviewPathKey(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

// Default sample files exposed in browser preview when a workspace has not been explicitly seeded.
const DEFAULT_PREVIEW_WORKSPACE_FILES: readonly WorkspaceFileEntry[] = [
  { relativePath: "README.md", label: "README.md", kind: "file" },
  { relativePath: "src", label: "src", kind: "directory" },
  { relativePath: "src/main.rs", label: "main.rs", kind: "file" },
  { relativePath: "src/App.tsx", label: "App.tsx", kind: "file" },
];

// Searches seeded browser-preview workspace files matching query with simple prefix/substring ranking.
export function previewSearchWorkspaceFiles(params: {
  workspacePath: string;
  query: string;
  forceRescan?: boolean;
  limit?: number;
}): WorkspaceFileSearchResponse {
  const key = normalizePreviewPathKey(params.workspacePath);
  const allEntries = previewStore.workspaceFiles.get(key) ?? [
    ...DEFAULT_PREVIEW_WORKSPACE_FILES,
  ];
  const normalizedQuery = params.query
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .toLowerCase();
  const limit = Math.max(1, Math.min(200, params.limit ?? 80));

  const matched = normalizedQuery
    ? allEntries.filter(
        (entry) =>
          entry.label.toLowerCase().includes(normalizedQuery) ||
          entry.relativePath.toLowerCase().includes(normalizedQuery),
      )
    : allEntries;

  return {
    query: params.query,
    entries: matched.slice(0, limit).map((entry) => ({ ...entry })),
    truncated: matched.length > limit,
    rescanned: Boolean(params.forceRescan),
  };
}

// Validates structured workspace references against seeded browser-preview workspace entries and issue overrides.
export function previewValidateWorkspaceReferences(params: {
  workspacePath: string;
  references: WorkspaceReference[];
}): WorkspaceReferenceValidation[] {
  const key = normalizePreviewPathKey(params.workspacePath);
  const entries = previewStore.workspaceFiles.get(key);
  const issueOverrides = previewStore.workspaceReferenceIssues.get(key);
  const entryMap = entries
    ? new Map(
        entries.map((entry) => [
          entry.relativePath.replace(/\\/g, "/").replace(/^\.\//, ""),
          entry,
        ]),
      )
    : null;

  return params.references.map((reference) => {
    const raw = reference.relativePath.trim();
    const normalized = raw
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");

    if (
      !normalized ||
      raw.startsWith("/") ||
      raw.startsWith("\\") ||
      /^[A-Za-z]:/.test(raw) ||
      normalized
        .split("/")
        .some((segment) => segment === ".." || segment === ".git")
    ) {
      return {
        relativePath: reference.relativePath,
        valid: false,
        kind: null,
        issue: "out_of_workspace",
      };
    }

    const explicitIssue =
      issueOverrides?.get(reference.relativePath) ??
      issueOverrides?.get(normalized);
    if (explicitIssue) {
      return {
        relativePath: reference.relativePath,
        valid: false,
        kind: null,
        issue: explicitIssue,
      };
    }

    if (entryMap) {
      const found = entryMap.get(normalized);
      if (!found) {
        return {
          relativePath: reference.relativePath,
          valid: false,
          kind: null,
          issue: "missing",
        };
      }
      return {
        relativePath: reference.relativePath,
        valid: true,
        kind: found.kind,
        issue: null,
      };
    }

    return {
      relativePath: reference.relativePath,
      valid: true,
      kind: reference.kind,
      issue: null,
    };
  });
}
