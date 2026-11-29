/**
 * Unit tests for workspace file edit eligibility (2 MiB cap, Markdown/SVG source-mode gate,
 * binary/image/truncated exclusions), UTF-8 byte sizing, line-ending equality, and save error ID parsing.
 */
import { describe, expect, test } from "bun:test";
import {
  WORKSPACE_EDIT_MAX_BYTES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFilePreview,
} from "@doot/contracts";
import {
  WORKSPACE_ENTRY_NOT_FOUND_ERROR_CODE,
  WORKSPACE_PATH_NOT_FILE_ERROR_CODE,
} from "@/agent/client";
import {
  areEditorContentsEquivalent,
  classifyPreviewPathChangeError,
  getFileEditEligibility,
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_WORKSPACE,
  MAX_OPEN_FILE_TABS_PER_WORKSPACE,
  measureUtf8ByteLength,
  parseFileSaveError,
} from "./fileEditorModel";

const BASE_TEXT_META = {
  revision: "a".repeat(64),
  modifiedUnixMs: 1_700_000_000_000,
  hasUtf8Bom: false,
  lineEnding: "lf" as const,
};

function makeTextPreview(
  overrides?: Partial<Extract<WorkspaceFilePreview, { kind: "text" }>>,
): Extract<WorkspaceFilePreview, { kind: "text" }> {
  return {
    kind: "text",
    relativePath: "src/app.ts",
    content: "export const ok = true;\n",
    byteLength: 24,
    lineCount: 1,
    truncated: false,
    limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    extension: "ts",
    ...BASE_TEXT_META,
    ...overrides,
  };
}

describe("fileEditorModel", () => {
  test("exports the Step 18 explicit capacity upper bounds", () => {
    expect(MAX_OPEN_FILE_TABS_PER_WORKSPACE).toBe(16);
    expect(MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_WORKSPACE).toBe(16 * 1024 * 1024);
    expect(WORKSPACE_EDIT_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  test("permits editing UTF-8 text files up to exact 2 MiB and blocks 2 MiB + 1 byte", () => {
    const exactLimit = makeTextPreview({
      relativePath: "src/exact-2m.ts",
      byteLength: WORKSPACE_EDIT_MAX_BYTES,
    });
    expect(getFileEditEligibility(exactLimit, "source")).toEqual({
      editable: true,
    });
    expect(getFileEditEligibility(exactLimit, "rendered")).toEqual({
      editable: true,
    });

    const overLimit = makeTextPreview({
      relativePath: "src/over-2m.ts",
      byteLength: WORKSPACE_EDIT_MAX_BYTES + 1,
    });
    expect(getFileEditEligibility(overLimit, "source")).toEqual({
      editable: false,
      reason: "exceeds_edit_limit",
    });
  });

  test("requires source view mode before editing Markdown and SVG files", () => {
    const markdown = makeTextPreview({
      relativePath: "docs/README.md",
      extension: "md",
      content: "# Doot\n",
      byteLength: 7,
    });
    expect(getFileEditEligibility(markdown, "rendered")).toEqual({
      editable: false,
      reason: "rendered_mode",
    });
    expect(getFileEditEligibility(markdown, "source")).toEqual({
      editable: true,
    });

    const svg = makeTextPreview({
      relativePath: "assets/icon.svg",
      extension: "svg",
      content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      byteLength: 45,
    });
    expect(getFileEditEligibility(svg, "rendered")).toEqual({
      editable: false,
      reason: "rendered_mode",
    });
    expect(getFileEditEligibility(svg, "source")).toEqual({
      editable: true,
    });
  });

  test("rejects truncated text, missing revision, binary, raster image, and oversized image previews", () => {
    expect(getFileEditEligibility(null, "source")).toEqual({
      editable: false,
      reason: "no_preview",
    });

    expect(
      getFileEditEligibility(
        makeTextPreview({ truncated: true, revision: null }),
        "source",
      ),
    ).toEqual({
      editable: false,
      reason: "truncated",
    });

    expect(
      getFileEditEligibility(makeTextPreview({ revision: null }), "source"),
    ).toEqual({
      editable: false,
      reason: "missing_revision",
    });

    expect(
      getFileEditEligibility(
        {
          kind: "binary",
          relativePath: "bin/app.wasm",
          byteLength: 1024,
          extension: "wasm",
          mimeType: "application/wasm",
        },
        "source",
      ),
    ).toEqual({
      editable: false,
      reason: "binary",
    });

    expect(
      getFileEditEligibility(
        {
          kind: "image",
          relativePath: "assets/logo.png",
          mimeType: "image/png",
          byteLength: 512,
          dataBase64: "iVBORw0KGgo=",
        },
        "source",
      ),
    ).toEqual({
      editable: false,
      reason: "image",
    });

    expect(
      getFileEditEligibility(
        {
          kind: "too_large_image",
          relativePath: "assets/huge.png",
          mimeType: "image/png",
          byteLength: WORKSPACE_PREVIEW_MAX_BYTES + 1,
          limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
        },
        "source",
      ),
    ).toEqual({
      editable: false,
      reason: "too_large_image",
    });
  });

  test("measures UTF-8 byte lengths accurately including multibyte CJK text and normalizes line-ending comparisons", () => {
    expect(measureUtf8ByteLength("abc")).toBe(3);
    expect(measureUtf8ByteLength("你好")).toBe(6);
    expect(areEditorContentsEquivalent("a\r\nb\r\n", "a\nb\n")).toBe(true);
    expect(areEditorContentsEquivalent("a\nb\n", "a\nc\n")).toBe(false);
  });

  test("extracts traceable Doot Error IDs, structured codes, and strips workspace paths from save errors", () => {
    const parsed = parseFileSaveError(
      new Error(
        "[DOOT_WORKSPACE_FILE_TOO_LARGE] 保存失败：D:\\Project\\Doot\\src\\big.ts 超出 2 MiB 上限\n错误编号：550e8400-e29b-41d4-a716-446655440000",
      ),
      "D:\\Project\\Doot",
    );
    expect(parsed.rawCode).toBe("[DOOT_WORKSPACE_FILE_TOO_LARGE]");
    expect(parsed.errorId).toBe("550e8400-e29b-41d4-a716-446655440000");
    expect(parsed.message).not.toContain("D:\\Project\\Doot");
    expect(parsed.message).not.toContain("[DOOT_WORKSPACE_FILE_TOO_LARGE]");
    expect(parsed.message).not.toContain(
      "550e8400-e29b-41d4-a716-446655440000",
    );
    expect(parsed.message).toContain("超出 2 MiB 上限");

    const plain = parseFileSaveError(new Error("Permission denied"));
    expect(plain.errorId).toBeNull();
    expect(plain.rawCode).toBeNull();
    expect(plain.message).toBe("Permission denied");
  });

  test("classifies preview path-change errors strictly via structured Rust error codes", () => {
    expect(
      classifyPreviewPathChangeError(
        new Error(
          `${WORKSPACE_PATH_NOT_FILE_ERROR_CODE} 目标路径不是文件\n错误编号：12345678`,
        ),
      ),
    ).toBe("replaced_by_directory");
    expect(
      classifyPreviewPathChangeError(
        new Error(
          `${WORKSPACE_ENTRY_NOT_FOUND_ERROR_CODE} 找不到指定的工作区文件或目录`,
        ),
      ),
    ).toBe("deleted");
    // Uncoded prose must not be heuristically misclassified as a path change.
    expect(
      classifyPreviewPathChangeError(new Error("目标路径不是文件")),
    ).toBeNull();
    expect(
      classifyPreviewPathChangeError(new Error("Permission denied")),
    ).toBeNull();
  });
});
