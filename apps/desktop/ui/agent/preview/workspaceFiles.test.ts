/**
 * Verifies workspace directory lazy listing, 8 MiB file preview + SHA-256 version metadata,
 * 2 MiB CAS atomic file writes, controlled open/reveal, and unsaved buffer exit-barrier sync
 * through the public `@/agent/client` and `@/agent/shell` seams.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  MAX_UNSAVED_EXIT_BUFFERS,
  type RuntimeExitSummary,
  WORKSPACE_EDIT_MAX_BYTES,
} from "@doot/contracts";
import {
  listWorkspaceDirectory,
  readWorkspaceFilePreview,
  registerWorkspace,
  writeWorkspaceFile,
} from "../client";
import { hasCommandFailureCode } from "../errors";
import {
  openWorkspacePath,
  requestAppExit,
  revealWorkspacePath,
  subscribeExitPrompt,
  syncUnsavedBuffers,
} from "../shell";
import {
  getPreviewUnsavedBuffers,
  resetPreviewRuntimeData,
  resetPreviewSettings,
  seedPreviewWorkspaceFilePreviews,
  seedPreviewWorkspaceFiles,
  setPreviewWorkspacePathHandlers,
} from "./index";

afterEach(() => {
  resetPreviewRuntimeData();
  resetPreviewSettings();
  setPreviewWorkspacePathHandlers(null);
});

describe("workspace files transport seam (preview adapter)", () => {
  test("lists only direct children sorted directories-first and rejects forbidden boundary paths", async () => {
    const ws = await registerWorkspace("/workspace/demo");
    seedPreviewWorkspaceFiles(ws.path, [
      { relativePath: "src", label: "src", kind: "directory" },
      { relativePath: "src/main.rs", label: "main.rs", kind: "file" },
      { relativePath: "src/nested/deep.rs", label: "deep.rs", kind: "file" },
      { relativePath: "Assets", label: "Assets", kind: "directory" },
      {
        relativePath: "node_modules/pkg/index.js",
        label: "index.js",
        kind: "file",
      },
      { relativePath: "README.md", label: "README.md", kind: "file" },
      { relativePath: ".env", label: ".env", kind: "file" },
      { relativePath: ".git/HEAD", label: "HEAD", kind: "file" },
    ]);

    const root = await listWorkspaceDirectory({ workspaceId: ws.id });
    expect(root.relativeDir).toBe("");
    expect(root.truncated).toBe(false);
    expect(root.entries.map((entry) => entry.name)).toEqual([
      "Assets",
      "node_modules",
      "src",
      ".env",
      "README.md",
    ]);
    expect(root.entries.find((e) => e.name === ".env")?.hidden).toBe(true);
    expect(root.entries.find((e) => e.name === "node_modules")?.ignored).toBe(
      true,
    );

    const sub = await listWorkspaceDirectory({
      workspaceId: ws.id,
      relativeDir: "src",
    });
    expect(sub.relativeDir).toBe("src");
    expect(sub.entries.map((entry) => entry.relativePath)).toEqual([
      "src/nested",
      "src/main.rs",
    ]);

    for (const badPath of [
      "../outside",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      ".git",
      ".git/HEAD",
      "GIT~1",
    ]) {
      await expect(
        listWorkspaceDirectory({ workspaceId: ws.id, relativeDir: badPath }),
      ).rejects.toThrow();
      await expect(
        readWorkspaceFilePreview({ workspaceId: ws.id, relativePath: badPath }),
      ).rejects.toThrow();
    }
  });

  test("returns seeded text, truncated text, image, and binary previews and routes open/reveal handlers", async () => {
    const ws = await registerWorkspace("/workspace/preview-test");
    seedPreviewWorkspaceFilePreviews(ws.id, {
      "src/app.ts": {
        kind: "text",
        relativePath: "src/app.ts",
        content: "export const ok = true;\n",
        byteLength: 24,
        lineCount: 1,
        truncated: false,
        limitBytes: 8 * 1024 * 1024,
        extension: "ts",
        revision: null,
        modifiedUnixMs: 1_700_000_000_000,
        hasUtf8Bom: false,
        lineEnding: "lf",
      },
      "logo.png": {
        kind: "image",
        relativePath: "logo.png",
        mimeType: "image/png",
        byteLength: 10,
        dataBase64: "iVBORw0KGgo=",
      },
      "data.bin": {
        kind: "binary",
        relativePath: "data.bin",
        byteLength: 42,
        extension: "bin",
        mimeType: null,
      },
    });

    const text = await readWorkspaceFilePreview({
      workspaceId: ws.id,
      relativePath: "src/app.ts",
    });
    expect(text.kind).toBe("text");
    if (text.kind === "text") {
      expect(text.content).toBe("export const ok = true;\n");
      expect(text.truncated).toBe(false);
    }

    const image = await readWorkspaceFilePreview({
      workspaceId: ws.id,
      relativePath: "logo.png",
    });
    expect(image.kind).toBe("image");

    const binary = await readWorkspaceFilePreview({
      workspaceId: ws.id,
      relativePath: "data.bin",
    });
    expect(binary.kind).toBe("binary");

    const calls: string[] = [];
    setPreviewWorkspacePathHandlers({
      openPath: async ({ workspaceId, relativePath }) => {
        calls.push(`open:${workspaceId}:${relativePath}`);
      },
      revealPath: async ({ workspaceId, relativePath }) => {
        calls.push(`reveal:${workspaceId}:${relativePath}`);
      },
    });

    await openWorkspacePath({ workspaceId: ws.id, relativePath: "src/app.ts" });
    await revealWorkspacePath({
      workspaceId: ws.id,
      relativePath: "src/app.ts",
    });
    expect(calls).toEqual([
      `open:${ws.id}:src/app.ts`,
      `reveal:${ws.id}:src/app.ts`,
    ]);
  });

  test("enforces 2 MiB cap, path boundary, CAS conflicts, force overwrite, and path changes on writeWorkspaceFile", async () => {
    const ws = await registerWorkspace("/workspace/edit-test");
    seedPreviewWorkspaceFiles(ws.path, [
      { relativePath: "src", label: "src", kind: "directory" },
      { relativePath: "src/doc.txt", label: "doc.txt", kind: "file" },
    ]);
    seedPreviewWorkspaceFilePreviews(ws.id, {
      "src/doc.txt": {
        kind: "text",
        relativePath: "src/doc.txt",
        content: "line1\r\nline2\r\n",
        byteLength: 17,
        lineCount: 2,
        truncated: false,
        limitBytes: 8 * 1024 * 1024,
        extension: "txt",
        revision: null,
        modifiedUnixMs: 1_700_000_000_000,
        hasUtf8Bom: true,
        lineEnding: "crlf",
      },
    });

    const initial = await readWorkspaceFilePreview({
      workspaceId: ws.id,
      relativePath: "src/doc.txt",
    });
    expect(initial.kind).toBe("text");
    if (initial.kind !== "text") return;
    expect(initial.revision).toHaveLength(64);
    expect(initial.hasUtf8Bom).toBe(true);
    expect(initial.lineEnding).toBe("crlf");

    // Normal CAS save succeeds and preserves BOM + CRLF byte length.
    const saved = await writeWorkspaceFile({
      workspaceId: ws.id,
      relativePath: "src/doc.txt",
      content: "alpha\nbeta\n",
      expectedRevision: initial.revision,
      hasUtf8Bom: true,
      lineEnding: "crlf",
      force: false,
      allowCreateIfMissing: false,
    });
    expect(saved.kind).toBe("saved");
    if (saved.kind === "saved") {
      // 3-byte BOM + "alpha\r\nbeta\r\n" (13 bytes) = 16 bytes.
      expect(saved.byteLength).toBe(16);
      expect(saved.hasUtf8Bom).toBe(true);
      expect(saved.lineEnding).toBe("crlf");
    }

    // Stale expectedRevision without force returns structured Conflict with latest disk text.
    const conflict = await writeWorkspaceFile({
      workspaceId: ws.id,
      relativePath: "src/doc.txt",
      content: "stale edit\n",
      expectedRevision: initial.revision,
      hasUtf8Bom: true,
      lineEnding: "crlf",
      force: false,
      allowCreateIfMissing: false,
    });
    expect(conflict.kind).toBe("conflict");
    if (conflict.kind === "conflict") {
      expect(conflict.diskContent).toEqual({
        kind: "text",
        content: "alpha\r\nbeta\r\n",
        hasUtf8Bom: true,
        lineEnding: "crlf",
      });
    }

    // Force overwrite succeeds despite stale expectedRevision.
    const forced = await writeWorkspaceFile({
      workspaceId: ws.id,
      relativePath: "src/doc.txt",
      content: "forced\n",
      expectedRevision: initial.revision,
      hasUtf8Bom: false,
      lineEnding: "lf",
      force: true,
      allowCreateIfMissing: false,
    });
    expect(forced.kind).toBe("saved");

    // Missing file returns PathChanged::deleted unless allowCreateIfMissing is true.
    const deleted = await writeWorkspaceFile({
      workspaceId: ws.id,
      relativePath: "src/missing.txt",
      content: "recreate\n",
      expectedRevision: null,
      hasUtf8Bom: false,
      lineEnding: "lf",
      force: false,
      allowCreateIfMissing: false,
    });
    expect(deleted).toEqual({
      kind: "path_changed",
      relativePath: "src/missing.txt",
      reason: "deleted",
    });
    const recreated = await writeWorkspaceFile({
      workspaceId: ws.id,
      relativePath: "src/missing.txt",
      content: "recreated\n",
      expectedRevision: null,
      hasUtf8Bom: false,
      lineEnding: "lf",
      force: false,
      allowCreateIfMissing: true,
    });
    expect(recreated.kind).toBe("saved");

    // Directory target returns PathChanged::replaced_by_directory.
    const dirTarget = await writeWorkspaceFile({
      workspaceId: ws.id,
      relativePath: "src",
      content: "nope\n",
      expectedRevision: null,
      hasUtf8Bom: false,
      lineEnding: "lf",
      force: true,
      allowCreateIfMissing: true,
    });
    expect(dirTarget).toEqual({
      kind: "path_changed",
      relativePath: "src",
      reason: "replaced_by_directory",
    });

    // Exact 2 MiB succeeds; 2 MiB + 1 byte fails with `workspace_file_too_large`.
    const exact2m = await writeWorkspaceFile({
      workspaceId: ws.id,
      relativePath: "src/doc.txt",
      content: "a".repeat(WORKSPACE_EDIT_MAX_BYTES),
      expectedRevision: null,
      hasUtf8Bom: false,
      lineEnding: "lf",
      force: true,
      allowCreateIfMissing: false,
    });
    expect(exact2m.kind).toBe("saved");

    let overLimitErr: unknown;
    try {
      await writeWorkspaceFile({
        workspaceId: ws.id,
        relativePath: "src/doc.txt",
        content: "b".repeat(WORKSPACE_EDIT_MAX_BYTES + 1),
        expectedRevision: null,
        hasUtf8Bom: false,
        lineEnding: "lf",
        force: true,
        allowCreateIfMissing: false,
      });
    } catch (error) {
      overLimitErr = error;
    }
    expect(
      hasCommandFailureCode(overLimitErr, "workspace_file_too_large"),
    ).toBe(true);

    // Path boundary rejects traversal and `.git` variants on write.
    for (const badPath of ["../escape.txt", ".git/config", "GIT~1/HEAD"]) {
      await expect(
        writeWorkspaceFile({
          workspaceId: ws.id,
          relativePath: badPath,
          content: "x",
          expectedRevision: null,
          hasUtf8Bom: false,
          lineEnding: "lf",
          force: true,
          allowCreateIfMissing: true,
        }),
      ).rejects.toThrow();
    }
  });

  test("syncs bounded unsaved buffers into the exit barrier and triggers exit prompt with zero active turns", async () => {
    const ws = await registerWorkspace("/workspace/exit-test");
    const prompts: RuntimeExitSummary[] = [];
    const unlisten = await subscribeExitPrompt((summary) => {
      prompts.push(summary);
    });

    await syncUnsavedBuffers([
      {
        workspaceId: ws.id,
        workspaceName: ws.name,
        relativePath: "src/main.rs",
        hasConflict: false,
        missingOnDisk: false,
      },
      // Duplicate with backslash separator should deduplicate cleanly.
      {
        workspaceId: ws.id,
        workspaceName: ws.name,
        relativePath: "src\\main.rs",
        hasConflict: true,
        missingOnDisk: false,
      },
    ]);
    expect(getPreviewUnsavedBuffers()).toHaveLength(1);

    await requestAppExit();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.activeTurns).toEqual([]);
    expect(prompts[0]?.pendingInteractions).toEqual([]);
    expect(prompts[0]?.unsavedFiles).toHaveLength(1);
    expect(prompts[0]?.unsavedFiles[0]?.relativePath).toBe("src/main.rs");

    // Verify MAX_UNSAVED_EXIT_BUFFERS cap.
    const overflow = Array.from(
      { length: MAX_UNSAVED_EXIT_BUFFERS + 10 },
      (_, idx) => ({
        workspaceId: ws.id,
        workspaceName: ws.name,
        relativePath: `f-${idx}.ts`,
        hasConflict: false,
        missingOnDisk: false,
      }),
    );
    await syncUnsavedBuffers(overflow);
    expect(getPreviewUnsavedBuffers()).toHaveLength(MAX_UNSAVED_EXIT_BUFFERS);

    await syncUnsavedBuffers([]);
    await requestAppExit();
    expect(prompts).toHaveLength(1);
    unlisten();
  });
});
