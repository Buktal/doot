/**
 * Integration tests for the expanded-directory watcher transport seam and the composer `@` reference bridge.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  WorkspaceDirectoriesChangedEvent,
  WorkspaceReference,
} from "@doot/contracts";
import {
  onWorkspaceDirectoriesChanged,
  watchWorkspaceDirectories,
} from "@/agent/client";
import {
  emitPreviewWorkspaceDirectoriesChanged,
  getPreviewWatchedWorkspaceDirs,
  resetPreviewRuntimeData,
} from "@/agent/preview";
import {
  insertWorkspaceReferenceIntoActiveComposer,
  registerActiveComposerReferenceInserter,
} from "@/features/composer/composerReferenceBridge";

afterEach(() => {
  resetPreviewRuntimeData();
});

describe("expanded-directory watcher transport & composer bridge", () => {
  test("tracks watched expanded directories, rejects boundary violations, and delivers change events", async () => {
    const received: WorkspaceDirectoriesChangedEvent[] = [];
    const unlisten = await onWorkspaceDirectoriesChanged((event) => {
      received.push(event);
    });

    await watchWorkspaceDirectories({
      workspaceId: "ws-1",
      relativeDirs: ["", "src", "src/components", "src"],
    });
    expect(getPreviewWatchedWorkspaceDirs()).toEqual({
      workspaceId: "ws-1",
      relativeDirs: ["", "src", "src/components"],
    });

    emitPreviewWorkspaceDirectoriesChanged({
      workspaceId: "ws-1",
      relativeDirs: ["src"],
    });
    expect(received).toEqual([
      {
        workspaceId: "ws-1",
        relativeDirs: ["src"],
      },
    ]);

    await expect(
      watchWorkspaceDirectories({
        workspaceId: "ws-1",
        relativeDirs: ["../escape"],
      }),
    ).rejects.toThrow();

    await expect(
      watchWorkspaceDirectories({
        workspaceId: "ws-1",
        relativeDirs: [".git"],
      }),
    ).rejects.toThrow();

    await watchWorkspaceDirectories({
      workspaceId: null,
      relativeDirs: [],
    });
    expect(getPreviewWatchedWorkspaceDirs()).toEqual({
      workspaceId: null,
      relativeDirs: [],
    });

    unlisten();
  });

  test("routes inserted `@` workspace references to the active mounted composer and cleans up on unmount", () => {
    const ref = {
      relativePath: "src/App.tsx",
      label: "App.tsx",
      kind: "file" as const,
    };

    expect(insertWorkspaceReferenceIntoActiveComposer(ref)).toBe(false);

    const inserted: WorkspaceReference[] = [];
    const unregister = registerActiveComposerReferenceInserter((item) => {
      inserted.push(item);
    });

    expect(insertWorkspaceReferenceIntoActiveComposer(ref)).toBe(true);
    expect(inserted).toEqual([ref]);

    unregister();
    expect(insertWorkspaceReferenceIntoActiveComposer(ref)).toBe(false);
  });
});
