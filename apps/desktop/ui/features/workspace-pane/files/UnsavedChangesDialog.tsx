/**
 * ZCode-styled confirmation dialog guarding against silent data loss when closing a dirty file tab,
 * switching away from a workspace with unsaved buffers, or removing a workspace holding unsaved edits.
 */

import type { UnsavedFileBufferSummary } from "@pamu/contracts";
import { AlertTriangle, Save } from "lucide-react";
import { useTranslation } from "react-i18next";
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
import type { TranslationKey, TranslationParams } from "@/lib/i18n";
import { UnsavedFileList } from "./UnsavedFileList";
import {
  type UnsavedGuardPrompt,
  useUnsavedGuardStore,
} from "./unsavedGuardStore";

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
  titleKey: TranslationKey;
  titleParams: TranslationParams;
  descriptionKey: TranslationKey;
  descriptionParams: TranslationParams;
  discardKey: TranslationKey;
  saveKey: TranslationKey;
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

      <UnsavedFileList
        files={copy.files}
        headingText={t("files.unsavedGuardFilesHeading", {
          count: copy.files.length,
        })}
        statusKeys={{
          modified: "files.unsavedGuardStatusModified",
          conflict: "files.unsavedGuardStatusConflict",
          missing: "files.unsavedGuardStatusMissing",
        }}
        sectionTestId="unsaved-guard-files-list"
        getItemTestId={(file) => `unsaved-guard-file-${file.relativePath}`}
        className="flex max-h-60 flex-col gap-2 overflow-y-auto py-1"
      />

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
