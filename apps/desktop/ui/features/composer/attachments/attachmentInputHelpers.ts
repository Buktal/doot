/**
 * Focused helper utilities and sub-hooks supporting `useComposerAttachments`:
 * React Query provider capabilities lookup, FileReader base64 encoding, clipboard extraction,
 * Tauri native OS drag-drop routing, and HTML5 drop-zone listeners.
 */

import type {
  ProviderCapabilities,
  TurnAttachmentSource,
  WorkspaceReference,
} from "@doot/contracts";
import { useQuery } from "@tanstack/react-query";
import { type RefObject, useEffect, useRef } from "react";
import { listProviders } from "@/agent/client";
import { subscribeDragDrop } from "@/agent/shell";
import { useSafeQueryClient } from "@/lib/queryClient";
import { resolveDroppedWorkspacePaths } from "../editor/tokenTriggers";

/** Shared React Query cache key for runtime-declared provider attachment capabilities. */
export const PROVIDER_CAPABILITIES_QUERY_KEY = [
  "agent-provider-capabilities",
] as const;

const EMPTY_CAPABILITIES_MAP: Record<string, ProviderCapabilities> = {};

// Queries authoritative `ProviderCapabilities` from Rust `agent_providers` via React Query.
export function useProviderCapabilitiesMap(): Record<
  string,
  ProviderCapabilities
> {
  const queryClient = useSafeQueryClient();
  const query = useQuery<Record<string, ProviderCapabilities>>(
    {
      queryKey: PROVIDER_CAPABILITIES_QUERY_KEY,
      queryFn: async () => {
        const providers = await listProviders();
        const map: Record<string, ProviderCapabilities> = {};
        for (const provider of providers) {
          map[provider.id] = provider.capabilities;
        }
        return map;
      },
      staleTime: Number.POSITIVE_INFINITY,
      gcTime: 30 * 60 * 1000,
      retry: false,
      refetchOnMount: false,
      refetchOnWindowFocus: false,
    },
    queryClient,
  );
  return query.data ?? EMPTY_CAPABILITIES_MAP;
}

// Encodes a browser File/Blob to base64 without the `data:...;base64,` prefix.
export function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("无法读取剪贴板文件"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIndex = result.indexOf(",");
      resolve(commaIndex >= 0 ? result.slice(commaIndex + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

// Checks whether a Tauri physical/logical drop point lies inside a composer DOM container.
export function isPointInsideElement(
  element: HTMLElement | null,
  position: { x: number; y: number },
): boolean {
  if (!element) return true;
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const fitsLogical =
    position.x >= rect.left &&
    position.x <= rect.right &&
    position.y >= rect.top &&
    position.y <= rect.bottom;
  if (fitsLogical) return true;
  const scaledX = position.x / dpr;
  const scaledY = position.y / dpr;
  return (
    scaledX >= rect.left &&
    scaledX <= rect.right &&
    scaledY >= rect.top &&
    scaledY <= rect.bottom
  );
}

// Extracts File instances from a clipboard DataTransfer object across browser/WebView variants.
export function extractClipboardFiles(clipboard: DataTransfer): File[] {
  const files: File[] = [];
  if (clipboard.files && clipboard.files.length > 0) {
    for (const file of Array.from(clipboard.files)) {
      files.push(file);
    }
    return files;
  }
  if (clipboard.items) {
    for (const item of Array.from(clipboard.items)) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  return files;
}

// Subscribes to native Tauri OS drag-drop events, routing in-workspace paths to `@` mentions and external paths to staging.
export function useNativeComposerDragDrop(params: {
  disabled: boolean;
  scopeKey: string;
  workspacePath: string | null;
  dropZoneRef: RefObject<HTMLDivElement | null>;
  onDropWorkspaceReferences?: (references: WorkspaceReference[]) => void;
  onDragOverChange: (dragOver: boolean) => void;
  enqueueLocalPaths: (
    scopeKey: string,
    paths: readonly string[],
    source: TurnAttachmentSource,
  ) => void;
}): void {
  const {
    disabled,
    scopeKey,
    workspacePath,
    dropZoneRef,
    onDropWorkspaceReferences,
    onDragOverChange,
    enqueueLocalPaths,
  } = params;
  const onDropRefsRef = useRef(onDropWorkspaceReferences);
  onDropRefsRef.current = onDropWorkspaceReferences;

  useEffect(() => {
    if (disabled) {
      onDragOverChange(false);
      return;
    }
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeDragDrop((event) => {
      if (!active) return;
      if (event.type === "leave") {
        onDragOverChange(false);
        return;
      }
      if (event.type === "enter" || event.type === "over") {
        onDragOverChange(
          isPointInsideElement(dropZoneRef.current, event.position),
        );
        return;
      }
      if (event.type === "drop") {
        const inside = isPointInsideElement(
          dropZoneRef.current,
          event.position,
        );
        onDragOverChange(false);
        if (!inside || event.paths.length === 0) return;
        const workspaceHandler = onDropRefsRef.current;
        if (!workspacePath || !workspaceHandler) {
          enqueueLocalPaths(scopeKey, event.paths, "drop");
          return;
        }
        const workspaceRefs: WorkspaceReference[] = [];
        const externalPaths: string[] = [];
        for (const rawPath of event.paths) {
          const matched = resolveDroppedWorkspacePaths(
            [rawPath],
            workspacePath,
          );
          if (matched.length > 0) {
            workspaceRefs.push(...matched);
          } else {
            externalPaths.push(rawPath);
          }
        }
        if (workspaceRefs.length > 0) workspaceHandler(workspaceRefs);
        if (externalPaths.length > 0) {
          enqueueLocalPaths(scopeKey, externalPaths, "drop");
        }
      }
    }).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [
    disabled,
    dropZoneRef,
    enqueueLocalPaths,
    onDragOverChange,
    scopeKey,
    workspacePath,
  ]);
}

// Attaches HTML5 drag-and-drop listeners to `dropZoneRef` for browser preview and DOM test parity.
export function useHtmlComposerDropZone(params: {
  disabled: boolean;
  dropZoneRef: RefObject<HTMLDivElement | null>;
  onDragOverChange: (dragOver: boolean) => void;
  onDropFiles: (files: readonly File[]) => void;
}): void {
  const { disabled, dropZoneRef, onDragOverChange, onDropFiles } = params;
  const htmlDragDepthRef = useRef(0);

  useEffect(() => {
    const node = dropZoneRef.current;
    if (!node || disabled) return;

    const onDragEnter = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      htmlDragDepthRef.current += 1;
      onDragOverChange(true);
    };
    const onDragOver = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      htmlDragDepthRef.current = Math.max(0, htmlDragDepthRef.current - 1);
      if (htmlDragDepthRef.current === 0) {
        onDragOverChange(false);
      }
    };
    const onDrop = (event: DragEvent) => {
      htmlDragDepthRef.current = 0;
      onDragOverChange(false);
      if (event.defaultPrevented) return;
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      onDropFiles(files);
    };

    node.addEventListener("dragenter", onDragEnter);
    node.addEventListener("dragover", onDragOver);
    node.addEventListener("dragleave", onDragLeave);
    node.addEventListener("drop", onDrop);
    return () => {
      node.removeEventListener("dragenter", onDragEnter);
      node.removeEventListener("dragover", onDragOver);
      node.removeEventListener("dragleave", onDragLeave);
      node.removeEventListener("drop", onDrop);
    };
  }, [disabled, dropZoneRef, onDragOverChange, onDropFiles]);
}
