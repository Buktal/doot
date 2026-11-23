/**
 * Resolves and applies the active light/dark theme class on documentElement.
 * Keeps system theme synchronized with prefers-color-scheme changes at runtime.
 */
import type { ThemePreference } from "@/agent/shell";

const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

// Evaluates whether dark mode should be active for the given theme preference.
export function resolveIsDark(preference: ThemePreference): boolean {
  if (preference === "dark") return true;
  if (preference === "light") return false;
  return window.matchMedia(DARK_MEDIA_QUERY).matches;
}

// Toggles the .dark class on <html> so semantic CSS variables and Tailwind dark: utilities align.
export function applyThemePreference(preference: ThemePreference): void {
  const isDark = resolveIsDark(preference);
  document.documentElement.classList.toggle("dark", isDark);
  document.documentElement.style.colorScheme = isDark ? "dark" : "light";
}

// Subscribes to OS color-scheme changes while the user has "system" selected.
export function watchSystemTheme(
  preference: ThemePreference,
  onChange: () => void,
): () => void {
  if (preference !== "system") return () => {};
  const media = window.matchMedia(DARK_MEDIA_QUERY);
  const handleChange = () => {
    applyThemePreference("system");
    onChange();
  };
  media.addEventListener("change", handleChange);
  return () => media.removeEventListener("change", handleChange);
}
