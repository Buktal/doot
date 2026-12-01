/**
 * Compact horizontal multi-file tab strip rendered at the top of the workspace file preview/editor pane.
 * Displays file icons, basenames, unsaved dirty dots, conflict/missing/error status markers, and sibling
 * accessible close controls so users can switch open files cleanly even with the file tree collapsed.
 */
import { AlertCircle, AlertTriangle, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { WorkspaceFileIcon } from "@/components/WorkspaceFileIcon";
import { cn } from "@/lib/utils";
import type { WorkspaceFileTabState } from "./fileEditorModel";

export interface WorkspaceFileTabBarProps {
  tabs: readonly WorkspaceFileTabState[];
  activeTabPath: string | null;
  onSelectTab: (relativePath: string) => void;
  onCloseTab: (relativePath: string) => void;
}

// Extracts the display basename from a normalized workspace-relative file path.
function fileBaseName(relativePath: string): string {
  const leaf = relativePath.split("/").pop();
  return leaf && leaf.length > 0 ? leaf : relativePath;
}

// Renders one accessible file tab item with sibling select button and close button.
function WorkspaceFileTabItem({
  tab,
  selected,
  onSelect,
  onClose,
}: {
  tab: WorkspaceFileTabState;
  selected: boolean;
  onSelect: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const name = fileBaseName(tab.relativePath);
  const hasConflictOrMissing =
    tab.conflict !== null || tab.missingOnDisk !== null;

  return (
    <div
      className={cn(
        "group flex h-7 max-w-48 shrink-0 items-center rounded-md pr-1 text-ui-sm transition-colors",
        selected
          ? "bg-selected font-medium text-foreground"
          : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
      )}
    >
      <button
        type="button"
        role="tab"
        tabIndex={selected ? 0 : -1}
        aria-selected={selected}
        title={tab.relativePath}
        data-testid={`file-tab-${tab.relativePath}`}
        onClick={onSelect}
        className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-l-md pl-2 pr-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <WorkspaceFileIcon
          name={name}
          kind="file"
          className="size-3.5 shrink-0"
        />
        <span className="truncate">{name}</span>
        {tab.saveError && (
          <AlertCircle
            aria-label={t("files.tabSaveErrorIndicator")}
            data-testid="file-tab-error-indicator"
            className="size-3 shrink-0 text-destructive"
          />
        )}
        {!tab.saveError && hasConflictOrMissing && (
          <AlertTriangle
            aria-label={
              tab.conflict
                ? t("files.tabConflictIndicator")
                : t("files.tabMissingIndicator")
            }
            data-testid={
              tab.conflict
                ? "file-tab-conflict-indicator"
                : "file-tab-missing-indicator"
            }
            className="size-3 shrink-0 text-warning"
          />
        )}
        {tab.dirty && (
          <>
            <span
              aria-hidden="true"
              title={t("files.tabUnsavedIndicator")}
              data-testid="file-tab-dirty-dot"
              className="size-1.5 shrink-0 rounded-full bg-info"
            />
            <span className="sr-only">{t("files.tabUnsavedIndicator")}</span>
          </>
        )}
      </button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid={`file-tab-close-${tab.relativePath}`}
        aria-label={t("files.closeFileTab", { name })}
        onClick={onClose}
        className="size-4 shrink-0 rounded-sm text-subtle-foreground hover:bg-surface-hover hover:text-foreground"
      >
        <X className="size-3" />
      </Button>
    </div>
  );
}

// Horizontal scrollable strip listing all currently open workspace file tabs.
export function WorkspaceFileTabBar({
  tabs,
  activeTabPath,
  onSelectTab,
  onCloseTab,
}: WorkspaceFileTabBarProps) {
  const { t } = useTranslation();

  if (tabs.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="workspace-file-tab-bar"
      className="flex h-9 shrink-0 items-center border-b border-border-subtle bg-panel px-2 select-none"
    >
      <div
        role="tablist"
        aria-label={t("files.openTabsAriaLabel")}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
      >
        {tabs.map((tab) => (
          <WorkspaceFileTabItem
            key={tab.relativePath}
            tab={tab}
            selected={tab.relativePath === activeTabPath}
            onSelect={() => onSelectTab(tab.relativePath)}
            onClose={() => onCloseTab(tab.relativePath)}
          />
        ))}
      </div>
    </div>
  );
}
