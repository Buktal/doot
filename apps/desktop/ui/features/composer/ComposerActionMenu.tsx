/**
 * ZCode-style `+` quick action menu shared by HomeView and ThreadComposerArea.
 * Consolidates native multi-file attachment picking, `@` workspace reference insertion,
 * `/` slash command insertion, and a compact bottom shortcut hint strip (`@` / `/`).
 */
import { AtSign, Paperclip, Plus, Terminal } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export interface ComposerActionMenuBodyProps {
  workspaceAvailable: boolean;
  extraItems?: ReactNode;
  onPickAttachments: () => void;
  onInsertMention: () => void;
  onInsertSlash: () => void;
  asMenuItems?: boolean;
}

// Renders the interior action rows and bottom `@` / `/` quick-trigger hint strip.
export function ComposerActionMenuBody({
  workspaceAvailable,
  extraItems,
  onPickAttachments,
  onInsertMention,
  onInsertSlash,
  asMenuItems = false,
}: ComposerActionMenuBodyProps) {
  const { t } = useTranslation();

  const itemClass =
    "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-ui-control text-popover-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

  const renderActionRow = (
    testId: string,
    icon: ReactNode,
    label: string,
    onClick: () => void,
    disabled = false,
  ) => {
    if (asMenuItems) {
      return (
        <DropdownMenuItem
          data-testid={testId}
          disabled={disabled}
          onClick={onClick}
          className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-ui-control"
        >
          {icon}
          <span className="truncate">{label}</span>
        </DropdownMenuItem>
      );
    }
    return (
      <button
        type="button"
        data-testid={testId}
        disabled={disabled}
        onClick={onClick}
        className={itemClass}
      >
        {icon}
        <span className="truncate">{label}</span>
      </button>
    );
  };

  return (
    <>
      {renderActionRow(
        "composer-plus-add-attachments",
        <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />,
        t("composer.plusAddAttachments"),
        onPickAttachments,
      )}
      {renderActionRow(
        "composer-plus-insert-mention",
        <AtSign className="size-3.5 shrink-0 text-muted-foreground" />,
        t("composer.plusInsertMention"),
        onInsertMention,
        !workspaceAvailable,
      )}
      {renderActionRow(
        "composer-plus-insert-slash",
        <Terminal className="size-3.5 shrink-0 text-muted-foreground" />,
        t("composer.plusInsertSlash"),
        onInsertSlash,
      )}
      {extraItems}
      {asMenuItems ? (
        <DropdownMenuSeparator className="my-1 bg-border-subtle" />
      ) : (
        <div className="my-1 h-px bg-border-subtle" />
      )}
      <div
        data-testid="composer-plus-shortcut-hints"
        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2.5 py-1.5 text-ui-xs text-muted-foreground"
      >
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <kbd className="inline-flex size-4 items-center justify-center rounded-sm border border-border-subtle bg-surface font-mono text-ui-xs text-foreground">
            @
          </kbd>
          <span>{t("composer.plusHintMention")}</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <kbd className="inline-flex size-4 items-center justify-center rounded-sm border border-border-subtle bg-surface font-mono text-ui-xs text-foreground">
            /
          </kbd>
          <span>{t("composer.plusHintSlash")}</span>
        </span>
      </div>
    </>
  );
}

export interface ComposerActionMenuProps {
  disabled?: boolean;
  workspaceAvailable: boolean;
  triggerTestId?: string;
  extraItems?: ReactNode;
  onPickAttachments: () => void;
  onInsertMention: () => void;
  onInsertSlash: () => void;
}

// Renders the left `+` quick-action dropdown menu button for both HomeView and ThreadComposerArea.
export function ComposerActionMenu({
  disabled = false,
  workspaceAvailable,
  triggerTestId = "composer-plus-menu-trigger",
  extraItems,
  onPickAttachments,
  onInsertMention,
  onInsertSlash,
}: ComposerActionMenuProps) {
  const { t } = useTranslation();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        render={
          <button
            type="button"
            disabled={disabled}
            data-testid={triggerTestId}
            aria-label={t("composer.plusMenuLabel")}
            title={t("composer.plusMenuLabel")}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          />
        }
      >
        <Plus className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="top"
        sideOffset={6}
        data-testid="composer-plus-menu-content"
        className="w-60 rounded-lg border border-border bg-popover p-1 text-popover-foreground"
      >
        <ComposerActionMenuBody
          asMenuItems
          workspaceAvailable={workspaceAvailable}
          extraItems={extraItems}
          onPickAttachments={onPickAttachments}
          onInsertMention={onInsertMention}
          onInsertSlash={onInsertSlash}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
