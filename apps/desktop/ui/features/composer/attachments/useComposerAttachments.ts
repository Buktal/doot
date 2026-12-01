/**
 * React hook orchestrating attachment picking, Tauri native OS drag-drop, HTML5 drop fallback,
 * clipboard image/file paste, >= 15 KiB oversized text conversion, and provider inline-limit warnings.
 */

import type { ProviderCapabilities, WorkspaceReference } from "@pamu/contracts";
import { useCallback, useMemo, useRef, useState } from "react";
import { pickAttachments } from "@/agent/shell";
import { getDefaultDriverCapabilities } from "@/features/providers/providerCapabilitiesModel";
import {
  extractClipboardFiles,
  readFileAsBase64,
  useHtmlComposerDropZone,
  useNativeComposerDragDrop,
  useProviderCapabilitiesMap,
} from "./attachmentInputHelpers";
import {
  type ComposerAttachmentItem,
  evaluateAttachmentSubmissionGuard,
  evaluateProviderAttachmentWarnings,
  isImageAttachmentMime,
  shouldConvertPastedTextToAttachment,
  sortComposerAttachments,
  toTurnAttachmentMetas,
} from "./attachmentModel";
import { useComposerAttachmentStore } from "./composerAttachmentStore";

const EMPTY_ATTACHMENTS: ComposerAttachmentItem[] = [];

export interface UseComposerAttachmentsOptions {
  scopeKey: string;
  providerId: string;
  capabilities?: ProviderCapabilities | null;
  workspacePath?: string | null;
  onDropWorkspaceReferences?: (references: WorkspaceReference[]) => void;
  disabled?: boolean;
}

// Coordinates composer attachment inputs (picker, OS drag-drop, paste) and submission readiness.
export function useComposerAttachments({
  scopeKey,
  providerId,
  capabilities: explicitCapabilities = null,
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

  const capabilitiesMap = useProviderCapabilitiesMap();
  const [isDragOver, setIsDragOver] = useState(false);
  const dropZoneRef = useRef<HTMLDivElement | null>(null);

  useNativeComposerDragDrop({
    disabled,
    scopeKey,
    workspacePath,
    dropZoneRef,
    onDropWorkspaceReferences,
    onDragOverChange: setIsDragOver,
    enqueueLocalPaths,
  });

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

  useHtmlComposerDropZone({
    disabled,
    dropZoneRef,
    onDragOverChange: setIsDragOver,
    onDropFiles: useCallback(
      (files: readonly File[]) => {
        void stageBrowserFiles(files, "drop");
      },
      [stageBrowserFiles],
    ),
  });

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
      const files = extractClipboardFiles(clipboard);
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
      explicitCapabilities ??
      capabilitiesMap[providerId] ??
      getDefaultDriverCapabilities(providerId),
    [capabilitiesMap, explicitCapabilities, providerId],
  );
  const providerWarnings = useMemo(
    () => evaluateProviderAttachmentWarnings(rawItems, capabilities),
    [capabilities, rawItems],
  );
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
    handlePaste: useCallback(
      (event: React.ClipboardEvent<HTMLElement>) => {
        if (processClipboardData(event.clipboardData)) {
          event.preventDefault();
        }
      },
      [processClipboardData],
    ),
    handleNativePaste: useCallback(
      (event: ClipboardEvent) => {
        if (processClipboardData(event.clipboardData)) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
      [processClipboardData],
    ),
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
