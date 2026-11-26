/**
 * Accessible semantic-token toggle switch following ZCode's calm neutral pill styling.
 * Lives under `components/` so `components/ui/` remains strictly owned by `bunx shadcn`.
 */
import { cn } from "@/lib/utils";

export interface ToggleSwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel: string;
  id?: string;
  testId?: string;
  className?: string;
}

// Renders a keyboard-accessible switch button using strictly DESIGN.md semantic tokens.
export function ToggleSwitch({
  checked,
  onCheckedChange,
  disabled = false,
  ariaLabel,
  id,
  testId,
  className,
}: ToggleSwitchProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-testid={testId}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        if (!disabled) onCheckedChange(!checked);
      }}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "border-primary bg-primary" : "border-border bg-secondary",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none block size-3.5 rounded-full transition-transform",
          checked
            ? "translate-x-4 bg-primary-foreground"
            : "translate-x-0.5 bg-foreground",
        )}
      />
    </button>
  );
}
