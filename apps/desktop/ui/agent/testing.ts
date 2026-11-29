/**
 * Test-only scoped transport injection seam and scripted stub builders for `ui/agent/`.
 * Imported exclusively by `*.test.ts` suites; never imported by production runtime code.
 * Every unmocked transport method fails loudly with the exact transport and method name
 * so tests stay isolated without sharing any global mutable fake backend state.
 */
import type { CommandFailureCode } from "@doot/contracts";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { CommandFailure } from "./errors";
import {
  type AgentTransport,
  type ShellTransport,
  setAgentTransportOverride,
  setShellTransportOverride,
} from "./transport";

const TEST_STUB_MARKER = Symbol("doot.testTransportStub");

/** Typed per-test event channel supporting transport subscriptions and deterministic emissions. */
export interface TestEventChannel<T> {
  subscribe: (listener: (payload: T) => void) => Promise<UnlistenFn>;
  emit: (payload: T) => void;
  listenerCount: () => number;
}

/** Options accepted by `installTestTransports` to scope narrow transport overrides for one test. */
export interface TestTransportOverrides {
  agent?: Partial<AgentTransport>;
  shell?: Partial<ShellTransport>;
}

// Wraps partial transport method overrides in a fail-loud Proxy naming any unexpected method call.
function createFailLoudTransportStub<T extends object>(
  transportName: "AgentTransport" | "ShellTransport",
  overrides: Partial<T> = {},
): T {
  // Reuse already-wrapped stubs directly to avoid double-proxying.
  if (Reflect.get(overrides, TEST_STUB_MARKER) === true) {
    return overrides as T;
  }

  return new Proxy(overrides as Record<PropertyKey, unknown>, {
    get(target, prop, receiver) {
      if (prop === TEST_STUB_MARKER) return true;
      // Preserve standard JS protocol/inspection properties (Promise resolution, JSON, symbols).
      if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") {
        return Reflect.get(target, prop, receiver);
      }
      if (prop in target && target[prop] !== undefined) {
        return target[prop];
      }
      return () => {
        throw new Error(
          `Unexpected ${transportName}.${prop}() call in test; provide an explicit stub override.`,
        );
      };
    },
  }) as T;
}

// Builds a fail-loud `AgentTransport` test stub honoring only the provided scripted overrides.
export function createStubAgentTransport(
  overrides: Partial<AgentTransport> = {},
): AgentTransport {
  return createFailLoudTransportStub<AgentTransport>(
    "AgentTransport",
    overrides,
  );
}

// Builds a fail-loud `ShellTransport` test stub honoring only the provided scripted overrides.
export function createStubShellTransport(
  overrides: Partial<ShellTransport> = {},
): ShellTransport {
  return createFailLoudTransportStub<ShellTransport>(
    "ShellTransport",
    overrides,
  );
}

// Installs per-test AgentTransport and ShellTransport stubs and returns a restore callback.
export function installTestTransports(
  overrides: TestTransportOverrides = {},
): () => void {
  const prevAgent = setAgentTransportOverride(
    createStubAgentTransport(overrides.agent),
  );
  const prevShell = setShellTransportOverride(
    createStubShellTransport(overrides.shell),
  );

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    setAgentTransportOverride(prevAgent);
    setShellTransportOverride(prevShell);
  };
}

// Clears both active per-test transport overrides so tests leave zero residual hooks behind.
export function resetTestTransports(): void {
  setAgentTransportOverride(null);
  setShellTransportOverride(null);
}

// Creates an isolated per-test event channel compatible with `Promise<UnlistenFn>` transport listeners.
export function createEventChannel<T>(): TestEventChannel<T> {
  const listeners = new Set<(payload: T) => void>();
  return {
    subscribe: async (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: (payload) => {
      for (const listener of [...listeners]) {
        listener(payload);
      }
    },
    listenerCount: () => listeners.size,
  };
}

// Builds a typed `CommandFailure` error with a stable Rust-exported `CommandFailureCode` for test stubs.
export function createCommandFailure(
  code: CommandFailureCode,
  message: string = code,
  errorId: string | null = null,
): CommandFailure {
  return new CommandFailure({ code, message, errorId });
}
