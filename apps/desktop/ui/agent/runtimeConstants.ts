/**
 * Temporary browser-preview sentinel constant awaiting removal in Ticket #82 (C1 preview retirement).
 * All shared capacity bounds, thresholds, interruption reasons, IPC event channel names, and
 * structured `CommandFailureCode` definitions live directly in Rust-generated `@doot/contracts`.
 */

/** Sentinel reason returned outside the desktop WebView so UI renders a localized message. */
export const BROWSER_PREVIEW_UNAVAILABLE_REASON = "DESKTOP_HOST_REQUIRED";
