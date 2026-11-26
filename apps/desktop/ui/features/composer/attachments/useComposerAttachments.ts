/**
 * React hook orchestrating attachment picking, Tauri native OS drag-drop, HTML5 drop fallback,
 * clipboard image/file paste, >= 15 KiB oversized text conversion, and provider inline-limit warnings.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listProviders } from "@/agent/client";
import { pickAttachments, subscribeDragDrop } from "@/agent/shell";
import type { ProviderCapabilities, WorkspaceReference } from "@/agent/types";
import { resolveDroppedWorkspacePaths } from "../editor/tokenTriggers";
import {
  type ComposerAttachmentItem,
  evaluateAttachmentSubmissionGuard,
  evaluateProviderAttachmentWarnings,
  fallbackProviderCapabilities,
  isImageAttachmentMime,
  shouldConvertPastedTextToAttachment,
  sortComposerAttachments,
  toTurnAttachmentMetas,
} from "./attachmentModel";
import { useComposerAttachmentStore } from "./composerAttachmentStore";

const EMPTY_ATTACHMENTS: ComposerAttachmentItem[] = [];

// Cached provider capability map loaded once from Rust `agent_providers`.
let cachedCapabilitiesByProvider: Record<string, ProviderCapabilities> | null =
  null;
let capabilitiesPromise: Promise<Record<string, ProviderCapabilities>> | null =
  null;

// Loads and caches authoritative `ProviderCapabilities` from the runtime once per session.
function loadProviderCapabilities(): Promise<
  Record<string, ProviderCapabilities>
> {
  if (cachedCapabilitiesByProvider) {
    return Promise.resolve(cachedCapabilitiesByProvider);
  }
  if (!capabilitiesPromise) {
    capabilitiesPromise = listProviders()
      .then((providers) => {
        const map: Record<string, ProviderCapabilities> = {};
        for (const provider of providers) {
          map[provider.id] = provider.capabilities;
        }
        cachedCapabilitiesByProvider = map;
        return map;
      })
      .catch(() => ({}));
  }
  return capabilitiesPromise;
}

// Encodes a browser File/Blob to base64 without the `data:...;base64,` prefix.
function readFileAsBase64(file: Blob): Promise<string> {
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
function isPointInsideElement(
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

export interface UseComposerAttachmentsOptions {
  scopeKey: string;
  providerId: string;
  workspacePath?: string | null;
  onDropWorkspaceReferences?: (references: WorkspaceReference[]) => void;
  disabled?: boolean;
}

// Coordinates composer attachment inputs (picker, OS drag-drop, paste) and submission readiness.
export function useComposerAttachments({
  scopeKey,
  providerId,
  workspacePath = null,
  onDropWorkspaceReferences,
  disabled = false,
}: UseComposerAttachmentsOptions) {
  const rawItems = useComposerAttachmentStore(
    (state) => state.scopes[scopeKey] ?? EMPTY_ATTACHMENTS,
  );
  const scopeError = useComposerAttachmentStore(
    (state) => state.scopeErrors[scopeKey] ?? null,
  );
  const enqueueLocalPaths = useComposerAttachmentStore(
    (state) => state.enqueueLocalPaths,
  );
  const enqueueInlineFile = useComposerAttachmentStore(
    (state) => state.enqueueInlineFile,
  );
  const enqueueOversizedText = useComposerAttachmentStore(
    (state) => state.enqueueOversizedText,
  );
  const removeAttachment = useComposerAttachmentStore(
    (state) => state.removeAttachment,
  );
  const retryAttachment = useComposerAttachmentStore(
    (state) => state.retryAttachment,
  );
  const clearScope = useComposerAttachmentStore((state) => state.clearScope);
  const setScopeError = useComposerAttachmentStore(
    (state) => state.setScopeError,
  );

  const [capabilitiesMap, setCapabilitiesMap] = useState<
    Record<string, ProviderCapabilities>
  >(() => cachedCapabilitiesByProvider ?? {});
  const [isDragOver, setIsDragOver] = useState(false);
  const dropZoneRef = useRef<HTMLDivElement | null>(null);
  const htmlDragDepthRef = useRef(0);
  const onDropWorkspaceReferencesRef = useRef(onDropWorkspaceReferences);
  onDropWorkspaceReferencesRef.current = onDropWorkspaceReferences;

  useEffect(() => {
    let mounted = true;
    void loadProviderCapabilities().then((map) => {
      if (mounted) setCapabilitiesMap(map);
    });
    return () => {
      mounted = false;
    };
  }, []);

  // Subscribes to native Tauri OS file drag-drop events: in-workspace drops route to `@` references when handled, others stage as attachments.
  useEffect(() => {
    if (disabled) {
      setIsDragOver(false);
      return;
    }
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeDragDrop((event) => {
      if (!active) return;
      if (event.type === "leave") {
        setIsDragOver(false);
        return;
      }
      if (event.type === "enter" || event.type === "over") {
        setIsDragOver(
          isPointInsideElement(dropZoneRef.current, event.position),
        );
        return;
      }
      if (event.type === "drop") {
        const inside = isPointInsideElement(
          dropZoneRef.current,
          event.position,
        );
        setIsDragOver(false);
        if (inside && event.paths.length > 0) {
          const workspaceHandler = onDropWorkspaceReferencesRef.current;
          if (workspacePath && workspaceHandler) {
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
            if (workspaceRefs.length > 0) {
              workspaceHandler(workspaceRefs);
            }
            if (externalPaths.length > 0) {
              enqueueLocalPaths(scopeKey, externalPaths, "drop");
            }
          } else {
            enqueueLocalPaths(scopeKey, event.paths, "drop");
          }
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
  }, [disabled, enqueueLocalPaths, scopeKey, workspacePath]);

  const sortedItems = useMemo(
    () => sortComposerAttachments(rawItems),
    [rawItems],
  );
  const guard = useMemo(
    () => evaluateAttachmentSubmissionGuard(rawItems),
    [rawItems],
  );
  const capabilities = useMemo(
    () =>
      capabilitiesMap[providerId] ?? fallbackProviderCapabilities(providerId),
    [capabilitiesMap, providerId],
  );
  const providerWarnings = useMemo(
    () => evaluateProviderAttachmentWarnings(rawItems, capabilities),
    [capabilities, rawItems],
  );

  // Opens the native multi-file picker dialog and stages every selected local file.
  const handlePickAttachments = useCallback(async () => {
    if (disabled) return;
    try {
      const selected = await pickAttachments();
      if (selected.length > 0) {
        enqueueLocalPaths(scopeKey, selected, "picker");
      }
    } catch {
      setScopeError(scopeKey, "attachments.pickFailed");
    }
  }, [disabled, enqueueLocalPaths, scopeKey, setScopeError]);

  // Stages browser File objects (from clipboard paste or HTML5 drag-drop) via base64 inline staging.
  const stageBrowserFiles = useCallback(
    async (files: readonly File[], source: "paste" | "drop") => {
      for (const file of files) {
        try {
          const dataBase64 = await readFileAsBase64(file);
          const mimeType = file.type || "application/octet-stream";
          const fallbackName = isImageAttachmentMime(mimeType)
            ? `clipboard-image-${Date.now()}.${mimeType.split("/")[1] ?? "png"}`
            : `clipboard-file-${Date.now()}`;
          const previewUrl =
            isImageAttachmentMime(mimeType) && file.size <= 2 * 1024 * 1024
              ? `data:${mimeType};base64,${dataBase64}`
              : null;
          enqueueInlineFile(scopeKey, {
            fileName: file.name || fallbackName,
            mimeType,
            dataBase64,
            sizeBytes: file.size,
            source,
            previewUrl,
          });
        } catch {
          setScopeError(scopeKey, "attachments.pasteReadFailed");
        }
      }
    },
    [enqueueInlineFile, scopeKey, setScopeError],
  );

  // Stages a DOM FileList (e.g. from ComposerEditor's onDropNonWorkspaceFiles) via inline base64 staging.
  const stageFileList = useCallback(
    (files: FileList, source: "paste" | "drop") => {
      if (disabled) return;
      const list = Array.from(files);
      if (list.length > 0) {
        void stageBrowserFiles(list, source);
      }
    },
    [disabled, stageBrowserFiles],
  );

  // Extracts clipboard files/images or >= 15 KiB plain text from either React or native ClipboardEvent payloads.
  const processClipboardData = useCallback(
    (clipboard: DataTransfer | null): boolean => {
      if (disabled || !clipboard) return false;

      const files: File[] = [];
      if (clipboard.files && clipboard.files.length > 0) {
        for (const file of Array.from(clipboard.files)) {
          files.push(file);
        }
      } else if (clipboard.items) {
        for (const item of Array.from(clipboard.items)) {
          if (item.kind === "file") {
            const file = item.getAsFile();
            if (file) files.push(file);
          }
        }
      }
      if (files.length > 0) {
        void stageBrowserFiles(files, "paste");
        return true;
      }

      const plainText = clipboard.getData("text/plain");
      if (plainText && shouldConvertPastedTextToAttachment(plainText)) {
        enqueueOversizedText(scopeKey, plainText);
        return true;
      }
      return false;
    },
    [disabled, enqueueOversizedText, scopeKey, stageBrowserFiles],
  );

  // Handles React clipboard paste: images/files stage as attachments; >= 15 KiB plain text auto-converts to `.txt`.
  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLElement>) => {
      if (processClipboardData(event.clipboardData)) {
        event.preventDefault();
      }
    },
    [processClipboardData],
  );

  // Handles native capture-phase clipboard paste from Lexical ComposerEditor before raw text insertion occurs.
  const handleNativePaste = useCallback(
    (event: ClipboardEvent) => {
      if (processClipboardData(event.clipboardData)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    [processClipboardData],
  );

  // Attaches HTML5 drag-and-drop listeners to `dropZoneRef` for browser preview and DOM test parity.
  useEffect(() => {
    const node = dropZoneRef.current;
    if (!node || disabled) return;

    const onDragEnter = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      htmlDragDepthRef.current += 1;
      setIsDragOver(true);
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
        setIsDragOver(false);
      }
    };
    const onDrop = (event: DragEvent) => {
      htmlDragDepthRef.current = 0;
      setIsDragOver(false);
      if (event.defaultPrevented) return;
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      void stageBrowserFiles(files, "drop");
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
  }, [disabled, stageBrowserFiles]);

  const readyMetas = useMemo(() => toTurnAttachmentMetas(rawItems), [rawItems]);

  return {
    dropZoneRef,
    items: sortedItems,
    hasAttachments: sortedItems.length > 0,
    guard,
    scopeError,
    providerWarnings,
    isDragOver,
    readyMetas,
    handlePickAttachments,
    handlePaste,
    handleNativePaste,
    stageFileList,
    removeAttachment: useCallback(
      (id: string) => removeAttachment(scopeKey, id),
      [removeAttachment, scopeKey],
    ),
    retryAttachment: useCallback(
      (id: string) => retryAttachment(scopeKey, id),
      [retryAttachment, scopeKey],
    ),
    dismissError: useCallback(
      () => setScopeError(scopeKey, null),
      [scopeKey, setScopeError],
    ),
    clearSubmittedAttachments: useCallback(
      () => clearScope(scopeKey, { cancelRemote: false }),
      [clearScope, scopeKey],
    ),
  };
}
