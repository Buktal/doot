/**
 * ZCode-styled confirmation dialog guarding against silent data loss when closing a dirty file tab,
 * switching away from a workspace with unsaved buffers, or removing a workspace holding unsaved edits.
 */
import { cva } from "class-variance-authority";
import { AlertTriangle, FilePenLine, Save } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { UnsavedFileBufferSummary } from "@/agent/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import {
  type UnsavedGuardPrompt,
  useUnsavedGuardStore,
} from "./unsavedGuardStore";

const unsavedFileBadgeVariants = cva(
  "h-5 shrink-0 rounded-md border px-1.5 text-ui-xs font-normal",
  {
    variants: {
      tone: {
        modified:
          "border-warning bg-warning-surface text-warning-surface-foreground",
        alert:
          "border-destructive bg-destructive-surface text-destructive-surface-foreground",
      },
    },
  },
);

export interface UnsavedChangesDialogBodyProps {
  prompt: UnsavedGuardPrompt;
  saving: boolean;
  onSaveAndContinue: () => void;
  onDiscardAndContinue: () => void;
  onCancel: () => void;
}

// Extracts the leaf filename from a workspace-relative POSIX path for concise dialog headings.
function extractLeafFileName(relativePath: string): string {
  const parts = relativePath.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? relativePath;
}

// Resolves localized title, description, and button copy for the active guard prompt variant.
function resolveGuardCopy(prompt: UnsavedGuardPrompt): {
  titleKey: string;
  titleParams: Record<string, string | number>;
  descriptionKey: string;
  descriptionParams: Record<string, string | number>;
  discardKey: string;
  saveKey: string;
  files: UnsavedFileBufferSummary[];
} {
  if (prompt.kind === "close_tab") {
    return {
      titleKey: "files.unsavedGuardCloseTabTitle",
      titleParams: { name: extractLeafFileName(prompt.file.relativePath) },
      descriptionKey: "files.unsavedGuardCloseTabDescription",
      descriptionParams: {},
      discardKey: "files.unsavedGuardDiscardAndClose",
      saveKey: "files.unsavedGuardSaveAndClose",
      files: [prompt.file],
    };
  }
  if (prompt.kind === "remove_workspace") {
    return {
      titleKey: "files.unsavedGuardRemoveWorkspaceTitle",
      titleParams: {},
      descriptionKey: "files.unsavedGuardRemoveWorkspaceDescription",
      descriptionParams: { count: prompt.files.length },
      discardKey: "files.unsavedGuardDiscardAndContinue",
      saveKey: "files.unsavedGuardSaveAllAndContinue",
      files: prompt.files,
    };
  }
  return {
    titleKey: "files.unsavedGuardSwitchWorkspaceTitle",
    titleParams: {},
    descriptionKey: "files.unsavedGuardSwitchWorkspaceDescription",
    descriptionParams: { count: prompt.files.length },
    discardKey: "files.unsavedGuardDiscardAndContinue",
    saveKey: "files.unsavedGuardSaveAllAndContinue",
    files: prompt.files,
  };
}

// Pure dialog body shared between the portal modal and static-markup tests across locales.
export function UnsavedChangesDialogBody({
  prompt,
  saving,
  onSaveAndContinue,
  onDiscardAndContinue,
  onCancel,
}: UnsavedChangesDialogBodyProps) {
  const { t } = useTranslation();
  const copy = resolveGuardCopy(prompt);

  return (
    <>
      <DialogHeader>
        <div className="flex items-center gap-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-warning bg-warning-surface text-warning">
            {saving ? (
              <Spinner className="size-4" />
            ) : (
              <AlertTriangle className="size-4" />
            )}
          </div>
          <DialogTitle className="text-ui-xl font-semibold text-foreground">
            {t(copy.titleKey, copy.titleParams)}
          </DialogTitle>
        </div>
        <DialogDescription className="text-ui-sm text-muted-foreground">
          {t(copy.descriptionKey, copy.descriptionParams)}
        </DialogDescription>
      </DialogHeader>

      <div
        data-testid="unsaved-guard-files-list"
        className="flex max-h-60 flex-col gap-2 overflow-y-auto py-1"
      >
        <div className="flex items-center gap-1.5">
          <FilePenLine className="size-3.5 text-warning" />
          <span className="text-ui-xs font-medium text-muted-foreground">
            {t("files.unsavedGuardFilesHeading", { count: copy.files.length })}
          </span>
        </div>

        <div className="flex flex-col gap-1.5">
          {copy.files.map((file) => {
            const statusTone =
              file.hasConflict || file.missingOnDisk ? "alert" : "modified";
            const statusKey = file.hasConflict
              ? "files.unsavedGuardStatusConflict"
              : file.missingOnDisk
                ? "files.unsavedGuardStatusMissing"
                : "files.unsavedGuardStatusModified";
            return (
              <div
                key={`${file.workspaceId}:${file.relativePath}`}
                data-testid={`unsaved-guard-file-${file.relativePath}`}
                className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span
                    title={file.relativePath}
                    className="truncate font-mono text-ui-control font-medium text-card-foreground"
                  >
                    {file.relativePath}
                  </span>
                  {file.workspaceName && (
                    <span className="truncate text-ui-xs text-muted-foreground">
                      {file.workspaceName}
                    </span>
                  )}
                </div>
                <Badge
                  variant="secondary"
                  className={unsavedFileBadgeVariants({ tone: statusTone })}
                >
                  {t(statusKey)}
                </Badge>
              </div>
            );
          })}
        </div>
      </div>

      <DialogFooter className="flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          data-testid="unsaved-guard-cancel"
          disabled={saving}
          onClick={onCancel}
          className="text-ui-control"
        >
          {t("files.unsavedGuardCancel")}
        </Button>
        <Button
          type="button"
          variant="outline"
          data-testid="unsaved-guard-discard"
          disabled={saving}
          onClick={onDiscardAndContinue}
          className="border-destructive bg-destructive-surface text-ui-control text-destructive-surface-foreground hover:bg-surface-hover"
        >
          {t(copy.discardKey)}
        </Button>
        <Button
          type="button"
          data-testid="unsaved-guard-save"
          disabled={saving}
          onClick={onSaveAndContinue}
          className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
        >
          {saving ? (
            <>
              <Spinner className="size-3.5" />
              <span>{t("files.unsavedGuardSaving")}</span>
            </>
          ) : (
            <>
              <Save data-icon="inline-start" />
              <span>{t(copy.saveKey)}</span>
            </>
          )}
        </Button>
      </DialogFooter>
    </>
  );
}

// Store-connected confirmation modal mounted at the root shell level for tab-close and workspace navigation guards.
export function UnsavedChangesDialog() {
  const prompt = useUnsavedGuardStore((state) => state.prompt);
  const saving = useUnsavedGuardStore((state) => state.saving);
  const saveAndContinue = useUnsavedGuardStore(
    (state) => state.saveAndContinue,
  );
  const discardAndContinue = useUnsavedGuardStore(
    (state) => state.discardAndContinue,
  );
  const cancel = useUnsavedGuardStore((state) => state.cancel);

  // Prevents dismissing the modal while a sequential save is actively writing to disk.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !saving) {
      cancel();
    }
  };

  return (
    <Dialog open={prompt !== null} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={!saving}
        data-testid="unsaved-guard-dialog"
        className="rounded-2xl sm:max-w-lg"
      >
        {prompt && (
          <UnsavedChangesDialogBody
            prompt={prompt}
            saving={saving}
            onSaveAndContinue={() => void saveAndContinue()}
            onDiscardAndContinue={() => void discardAndContinue()}
            onCancel={cancel}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
