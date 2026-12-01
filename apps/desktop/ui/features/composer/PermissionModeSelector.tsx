/**
 * ZCode-inspired 1+3 permission mode selector for HomeView and ThreadComposerArea.
 * Groups Read-only above a hairline divider and Ask / Auto-edit / Full access below,
 * guards Full access behind `FullAccessConfirmDialog`, and supports `Ctrl+Shift+M` cycling.
 */

import type { PermissionMode } from "@pamu/contracts";
import {
  Check,
  ChevronDown,
  Eye,
  PencilLine,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useShellStore } from "@/features/shell/shellStore";
import { matchAppShortcut } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { FullAccessConfirmDialog } from "./FullAccessConfirmDialog";
import {
  getNextPermissionMode,
  getPermissionModeSpec,
  MUTATING_PERMISSION_SPECS,
  type PermissionModeSpec,
  READ_ONLY_PERMISSION_SPEC,
} from "./permissionModes";

export interface PermissionModeSelectorProps {
  value: PermissionMode;
  disabled?: boolean;
  shortcutEnabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onChange: (nextMode: PermissionMode) => void;
}

// Renders the semantic icon corresponding to each permission mode.
function PermissionModeIcon({
  mode,
  className,
}: {
  mode: PermissionMode;
  className?: string;
}) {
  switch (mode) {
    case "read_only":
      return <Eye className={className} />;
    case "ask":
      return <ShieldCheck className={className} />;
    case "auto_edit":
      return <PencilLine className={className} />;
    case "full_access":
      return <ShieldAlert className={className} />;
  }
}

// Renders the composer permission selector popover (1+3 layout) and its Full Access confirmation modal.
export function PermissionModeSelector({
  value,
  disabled = false,
  shortcutEnabled = true,
  open,
  onOpenChange,
  onChange,
}: PermissionModeSelectorProps) {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const [confirmFullAccessOpen, setConfirmFullAccessOpen] = useState(false);

  const activeSpec = getPermissionModeSpec(value);

  // Intercepts transitions into full_access so explicit risk confirmation is always required.
  const requestModeChange = useCallback(
    (nextMode: PermissionMode) => {
      if (disabled || nextMode === value) return;
      if (nextMode === "full_access") {
        setConfirmFullAccessOpen(true);
        return;
      }
      onChange(nextMode);
    },
    [disabled, onChange, value],
  );

  // Handles Ctrl+Shift+M (Cmd+Shift+M on macOS) to cycle modes while respecting IME and modal dialogs.
  useEffect(() => {
    if (!shortcutEnabled || disabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (confirmFullAccessOpen) return;
      if (document.querySelector('[data-slot="dialog-content"]')) return;
      if (matchAppShortcut(event, platform) !== "cycle-permission-mode") return;
      event.preventDefault();
      requestModeChange(getNextPermissionMode(value));
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    confirmFullAccessOpen,
    disabled,
    platform,
    requestModeChange,
    shortcutEnabled,
    value,
  ]);

  const renderOption = (spec: PermissionModeSpec) => {
    const isSelected = spec.id === value;
    return (
      <DropdownMenuItem
        key={spec.id}
        data-testid={`permission-option-${spec.id}`}
        onClick={() => requestModeChange(spec.id)}
        className="flex items-start justify-between gap-2.5 rounded-lg px-2.5 py-2 text-ui-control"
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <PermissionModeIcon
            mode={spec.id}
            className={cn("mt-0.5 size-4 shrink-0", spec.iconClassName)}
          />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className={cn("font-medium", spec.titleClassName)}>
              {t(spec.titleKey)}
            </span>
            <span className="text-ui-xs leading-snug text-muted-foreground">
              {t(spec.descriptionKey)}
            </span>
          </div>
        </div>
        {isSelected && (
          <Check className="mt-0.5 size-3.5 shrink-0 text-foreground" />
        )}
      </DropdownMenuItem>
    );
  };

  return (
    <>
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger
          disabled={disabled}
          render={
            <button
              type="button"
              disabled={disabled}
              data-testid="permission-mode-trigger"
              data-permission-mode={value}
              data-composer-collapse-priority="0"
              aria-label={`${t("permission.selectorLabel")}: ${t(activeSpec.titleKey)}`}
              title={t(activeSpec.titleKey)}
              className={cn(
                "group/perm inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-ui-sm font-medium transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 data-[composer-compact=true]:w-7 data-[composer-compact=true]:justify-center data-[composer-compact=true]:gap-0 data-[composer-compact=true]:px-0",
                activeSpec.triggerClassName,
              )}
            />
          }
        >
          <PermissionModeIcon mode={value} className="size-3.5 shrink-0" />
          <span className="whitespace-nowrap group-data-[composer-compact=true]/perm:hidden">
            {t(activeSpec.titleKey)}
          </span>
          <ChevronDown className="size-3 shrink-0 text-subtle-foreground group-data-[composer-compact=true]/perm:hidden" />
        </DropdownMenuTrigger>

        <DropdownMenuContent
          align="start"
          side="top"
          sideOffset={6}
          data-testid="permission-mode-popover"
          className="w-72 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground"
        >
          {renderOption(READ_ONLY_PERMISSION_SPEC)}
          <DropdownMenuSeparator
            data-testid="permission-mode-divider"
            className="my-1 bg-border-subtle"
          />
          {MUTATING_PERMISSION_SPECS.map(renderOption)}
        </DropdownMenuContent>
      </DropdownMenu>

      <FullAccessConfirmDialog
        open={confirmFullAccessOpen}
        onCancel={() => setConfirmFullAccessOpen(false)}
        onConfirm={() => {
          setConfirmFullAccessOpen(false);
          onChange("full_access");
        }}
      />
    </>
  );
}
