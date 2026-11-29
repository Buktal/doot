/**
 * Browser-preview attachment staging, cancellation, and preview lookup mirror.
 */
import {
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  type StageAttachmentInput,
  type StagedAttachment,
} from "@doot/contracts";
import { CommandFailure } from "../errors";
import { currentPreviewQuotaStatus, previewStore } from "./store";

// Infers a simple MIME type from a filename extension for browser-preview attachment staging.
function inferPreviewMime(fileName: string, explicit?: string | null): string {
  if (explicit?.trim()) return explicit.trim().toLowerCase();
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "pdf":
      return "application/pdf";
    case "md":
      return "text/markdown";
    case "json":
      return "application/json";
    case "txt":
    case "log":
      return "text/plain";
    default:
      return "application/octet-stream";
  }
}

// Stages one attachment in browser-preview memory enforcing quota and 50 MiB limits.
export function previewStageAttachment(params: {
  scopeKey: string;
  stagingId?: string | null;
  input: StageAttachmentInput;
}): StagedAttachment {
  if (currentPreviewQuotaStatus().readOnly) {
    throw new CommandFailure({
      code: "storage_quota_exceeded",
      message: "本地历史存储已达上限",
    });
  }
  const rawId = params.stagingId?.trim();
  const id = rawId
    ? rawId.startsWith("pending-")
      ? rawId
      : `pending-${rawId}`
    : `pending-${crypto.randomUUID()}`;

  let fileName: string;
  let mimeType: string;
  let sizeBytes: number;
  let source = params.input.source;
  let thumbnailDataUrl: string | null = null;

  if (params.input.kind === "localFile") {
    const parts = params.input.path.split(/[\\/]/).filter(Boolean);
    fileName = parts[parts.length - 1] ?? "attachment";
    mimeType = inferPreviewMime(fileName);
    sizeBytes = 1024;
  } else if (params.input.kind === "inlineBytes") {
    fileName = params.input.fileName || "clipboard-attachment";
    mimeType = inferPreviewMime(fileName, params.input.mimeType);
    const cleaned = params.input.dataBase64.replace(/\s+/g, "");
    sizeBytes = Math.floor((cleaned.length * 3) / 4);
    if (mimeType.startsWith("image/") && sizeBytes <= 32 * 1024) {
      thumbnailDataUrl = `data:${mimeType};base64,${cleaned}`;
    }
    if (mimeType.startsWith("image/")) {
      previewStore.claimedPreviews.set(
        id,
        `data:${mimeType};base64,${cleaned}`,
      );
    }
  } else {
    fileName = params.input.fileName?.trim() || `pasted-text-${Date.now()}.txt`;
    if (!fileName.toLowerCase().endsWith(".txt")) fileName += ".txt";
    mimeType = "text/plain";
    sizeBytes = new TextEncoder().encode(params.input.text).byteLength;
    source = params.input.source;
  }

  if (sizeBytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES) {
    throw new CommandFailure({
      code: "attachment_size_limit_exceeded",
      message: "单次提交附件合计体积超过 50 MiB 上限",
    });
  }

  const staged: StagedAttachment = {
    id,
    fileName,
    mimeType,
    sizeBytes,
    source,
    thumbnailDataUrl,
  };
  previewStore.stagedAttachments.set(id, staged);
  return staged;
}

// Cancels or removes a staged attachment from browser-preview memory.
export function previewCancelStagedAttachment(attachmentId: string): void {
  previewStore.stagedAttachments.delete(attachmentId);
  previewStore.claimedPreviews.delete(attachmentId);
}

// Reads a staged or claimed image preview data URL in browser-preview memory.
export function previewGetAttachmentPreview(params: {
  threadId: string | null;
  attachmentId: string;
}): string | null {
  const key = params.threadId
    ? `${params.threadId}:${params.attachmentId}`
    : params.attachmentId;
  return (
    previewStore.claimedPreviews.get(key) ??
    previewStore.claimedPreviews.get(params.attachmentId) ??
    previewStore.stagedAttachments.get(params.attachmentId)?.thumbnailDataUrl ??
    null
  );
}
