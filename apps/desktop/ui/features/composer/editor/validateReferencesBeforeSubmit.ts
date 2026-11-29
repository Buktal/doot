/**
 * Shared pre-submit validator for structured `@` workspace references across HomeView and ThreadView.
 * Plain text `@everyone`, emails, or code decorators are not structured references and pass immediately;
 * structured tokens are validated by Rust Runtime before submit and marked red in place on failure.
 */

import type {
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@doot/contracts";
import { validateWorkspaceReferences } from "@/agent/client";
import { normalizeWorkspaceRelativePath } from "./referenceMarkdown";

export interface PreSubmitReferenceValidationParams {
  workspacePath: string | null;
  references: readonly WorkspaceReference[];
  applyValidations: (
    validations: readonly WorkspaceReferenceValidation[],
  ) => number;
  validator?: (params: {
    workspacePath: string;
    references: WorkspaceReference[];
  }) => Promise<WorkspaceReferenceValidation[]>;
}

export type PreSubmitReferenceValidationResult =
  | {
      ok: true;
      references: WorkspaceReference[];
    }
  | {
      ok: false;
      invalidCount: number;
      validations: WorkspaceReferenceValidation[];
    };

// Validates structured workspace references before turn submission, blocking silent send on any invalid entry.
export async function validateReferencesBeforeSubmit({
  workspacePath,
  references,
  applyValidations,
  validator = validateWorkspaceReferences,
}: PreSubmitReferenceValidationParams): Promise<PreSubmitReferenceValidationResult> {
  if (references.length === 0) {
    return { ok: true, references: [] };
  }

  if (!workspacePath || workspacePath.trim().length === 0) {
    const validations: WorkspaceReferenceValidation[] = references.map(
      (ref) => ({
        relativePath: ref.relativePath,
        valid: false,
        kind: null,
        issue: "out_of_workspace",
      }),
    );
    const invalidCount = applyValidations(validations);
    return {
      ok: false,
      invalidCount: Math.max(invalidCount, validations.length),
      validations,
    };
  }

  const validations = await validator({
    workspacePath,
    references: references.map((ref) => ({ ...ref })),
  });
  const markedInvalid = applyValidations(validations);
  const failedCount = validations.filter((item) => !item.valid).length;

  if (failedCount > 0 || markedInvalid > 0) {
    return {
      ok: false,
      invalidCount: Math.max(failedCount, markedInvalid),
      validations,
    };
  }

  const kindByPath = new Map(
    validations.map((item) => [
      normalizeWorkspaceRelativePath(item.relativePath),
      item.kind,
    ]),
  );

  return {
    ok: true,
    references: references.map((ref) => ({
      relativePath: normalizeWorkspaceRelativePath(ref.relativePath),
      label: ref.label,
      kind:
        kindByPath.get(normalizeWorkspaceRelativePath(ref.relativePath)) ??
        ref.kind,
    })),
  };
}
