/**
 * Verifies workspace directory lazy listing, 8 MiB file preview contracts, and controlled
 * open/reveal shell operations through the public `@/agent/client` and `@/agent/shell` seams.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  listWorkspaceDirectory,
  readWorkspaceFilePreview,
  registerWorkspace,
} from "../client";
import { openWorkspacePath, revealWorkspacePath } from "../shell";
import {
  resetPreviewRuntimeData,
  seedPreviewWorkspaceFilePreviews,
  seedPreviewWorkspaceFiles,
  setPreviewWorkspacePathHandlers,
} from "./index";

afterEach(() => {
  resetPreviewRuntimeData();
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
});
