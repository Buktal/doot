/**
 * Lightweight runtime cache storing opaque CodeMirror 6 buffer snapshots (EditorState + scroll snapshot)
 * outside React component state so switching tabs, switching threads, or collapsing the side pane
 * preserves undo/redo history, cursor selection, and scroll position without statically importing CodeMirror.
 */

export interface CodeMirrorBufferEntry {
  state: unknown;
  scroll: unknown;
  resetNonce: number;
}

const bufferMap = new Map<string, CodeMirrorBufferEntry>();

// Builds the composite cache key identifying one open file buffer inside a workspace.
function makeBufferKey(workspaceId: string, relativePath: string): string {
  return `${workspaceId}\0${relativePath}`;
}

// Reads a cached CodeMirror buffer snapshot for one workspace file if present.
export function getCodeMirrorBuffer(
  workspaceId: string,
  relativePath: string,
): CodeMirrorBufferEntry | undefined {
  return bufferMap.get(makeBufferKey(workspaceId, relativePath));
}

// Stores or updates the cached CodeMirror buffer snapshot for one workspace file.
export function setCodeMirrorBuffer(
  workspaceId: string,
  relativePath: string,
  entry: CodeMirrorBufferEntry,
): void {
  bufferMap.set(makeBufferKey(workspaceId, relativePath), entry);
}

// Removes one cached CodeMirror buffer entry (e.g. on tab close, LRU eviction, or discard).
export function clearCodeMirrorBuffer(
  workspaceId: string,
  relativePath: string,
): void {
  bufferMap.delete(makeBufferKey(workspaceId, relativePath));
}

// Clears every cached CodeMirror buffer belonging to a workspace.
export function clearWorkspaceCodeMirrorBuffers(workspaceId: string): void {
  const prefix = `${workspaceId}\0`;
  for (const key of [...bufferMap.keys()]) {
    if (key.startsWith(prefix)) {
      bufferMap.delete(key);
    }
  }
}

// Clears all cached CodeMirror buffers globally (intended for unit test teardown).
export function clearAllCodeMirrorBuffers(): void {
  bufferMap.clear();
}
