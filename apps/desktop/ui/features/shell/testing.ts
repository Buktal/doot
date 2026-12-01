/**
 * Test-only seam for the module-global `useShellStore`.
 * Imported exclusively by `*.test.ts` suites and never by production code; keeps the between-case
 * reset shape in one place so a store field rename breaks a single call site instead of every suite.
 */
import {
  createDefaultBuiltinInstances,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/agent/shell";
import { resetTestTransports } from "@/agent/testing";
import { useShellStore } from "./shellStore";

// Clears per-test transport overrides and restores the hydrated default store: built-in provider instances, "claude" selected, no error.
export function resetShellStoreForTests(): void {
  resetTestTransports();
  useShellStore.setState({
    hydrated: true,
    selectedSettingsInstanceId: "claude",
    settings: {
      ...DEFAULT_DESKTOP_SETTINGS,
      providerInstances: createDefaultBuiltinInstances(),
    },
    errorKey: null,
    errorMessage: null,
  });
}
