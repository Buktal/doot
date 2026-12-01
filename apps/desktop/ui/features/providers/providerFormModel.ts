/**
 * Pure form state models, validation rules, and secret-safe patch compilers for Provider Instances.
 * Guarantees zero secret plaintext echo: stored secrets only expose boolean presence and compile
 * into explicit `keep | set | clear` SecretFieldPatch instructions.
 */

import type {
  AntigravityAuthMethod,
  CreateProviderInstanceInput,
  ProviderAccentColor,
  ProviderDriverConfig,
  ProviderDriverKind,
  ProviderEnvVarEntry,
  ProviderEnvVarPatch,
  ProviderInstanceConfig,
  SecretFieldPatch,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { normalizePathInput } from "@/agent/shell";
import {
  createDefaultDriverConfig,
  MAX_PROVIDER_INSTANCES,
  PROVIDER_DRIVER_CATALOG,
} from "./providerCatalog";

export interface SecretFieldDraft {
  hasStoredSecret: boolean;
  mode: "keep" | "set" | "clear";
  inputValue: string;
}

export interface EnvVarDraftRow {
  rowId: string;
  name: string;
  sensitive: boolean;
  value: string;
  hasStoredSecret: boolean;
  secretMode: "keep" | "set" | "clear";
}

export interface ProviderInstanceFormDraft {
  displayName: string;
  accentColor: ProviderAccentColor;
  enabled: boolean;
  binaryPath: string;
  homePath: string;
  shadowHomePath: string;
  authMethod: AntigravityAuthMethod;
  apiKey: SecretFieldDraft;
  gcpProject: string;
  gcpLocation: string;
  serverUrl: string;
  serverPassword: SecretFieldDraft;
  launchArgs: string;
  commandPath: string;
  commandArgs: string[];
  authMethodId: string;
  customModels: string[];
  environment: EnvVarDraftRow[];
}

export interface AddInstanceDraft {
  driver: ProviderDriverKind;
  displayName: string;
  accentColor: ProviderAccentColor;
  commandPath: string;
  commandArgs: string[];
  serverUrl: string;
  homePath: string;
}

export type AddInstanceValidationError =
  | "provider.limitReachedError"
  | "provider.displayNameRequired"
  | "provider.acpCommandRequired"
  | "provider.invalidServerUrl";

// Initializes a zero-echo SecretFieldDraft from a secret-free opaque reference.
export function createSecretFieldDraft(
  secretRef: string | null | undefined,
): SecretFieldDraft {
  return {
    hasStoredSecret: Boolean(secretRef && secretRef.trim().length > 0),
    mode: "keep",
    inputValue: "",
  };
}

// Compiles a SecretFieldDraft into a 3-state SecretFieldPatch (`keep | set | clear`) without echoing stored values.
export function compileSecretFieldPatch(
  draft: SecretFieldDraft,
): SecretFieldPatch {
  if (draft.mode === "clear") {
    return { action: "clear" };
  }
  if (draft.mode === "set") {
    const value = draft.inputValue.trim();
    if (value.length > 0) {
      return { action: "set", value };
    }
    return draft.hasStoredSecret ? { action: "keep" } : { action: "clear" };
  }
  return { action: "keep" };
}

// Initializes UI draft rows from persisted secret-free ProviderEnvVarEntry items (never echoes secret values).
export function createEnvVarDraftRows(
  entries: readonly ProviderEnvVarEntry[],
): EnvVarDraftRow[] {
  return entries.map((entry, index) => ({
    rowId: `env-${index}-${entry.name}`,
    name: entry.name,
    sensitive: entry.sensitive,
    // Sensitive rows ALWAYS start with an empty value buffer so plaintext is never echoed.
    value: entry.sensitive ? "" : (entry.value ?? ""),
    hasStoredSecret: entry.sensitive && Boolean(entry.secretRef),
    secretMode: "keep",
  }));
}

// Compiles UI env-var draft rows into ProviderEnvVarPatch[] with strict redaction for sensitive entries.
export function compileEnvVarPatches(
  rows: readonly EnvVarDraftRow[],
): ProviderEnvVarPatch[] {
  const seen = new Set<string>();
  const patches: ProviderEnvVarPatch[] = [];
  for (const row of rows) {
    const name = row.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    if (!row.sensitive) {
      patches.push({
        name,
        sensitive: false,
        value: row.value,
        secret: null,
      });
      continue;
    }
    const secretPatch = compileSecretFieldPatch({
      hasStoredSecret: row.hasStoredSecret,
      mode: row.secretMode,
      inputValue: row.value,
    });
    patches.push({
      name,
      sensitive: true,
      value: null,
      secret: secretPatch,
    });
  }
  return patches;
}

// Creates a complete editable form draft from a persisted ProviderInstanceConfig without touching stored secrets.
export function createInstanceFormDraft(
  instance: ProviderInstanceConfig,
): ProviderInstanceFormDraft {
  const { config } = instance;
  return {
    displayName: instance.displayName,
    accentColor:
      instance.accentColor ??
      PROVIDER_DRIVER_CATALOG[instance.driver].defaultAccentColor,
    enabled: instance.enabled,
    binaryPath: config.driver === "acp" ? "" : (config.binaryPath ?? ""),
    homePath:
      config.driver === "claude" || config.driver === "codex"
        ? (config.homePath ?? "")
        : "",
    shadowHomePath:
      config.driver === "codex" ? (config.shadowHomePath ?? "") : "",
    authMethod:
      config.driver === "antigravity" ? config.authMethod : "oauth-personal",
    apiKey: createSecretFieldDraft(
      config.driver === "antigravity" ? config.apiKeySecretRef : null,
    ),
    gcpProject:
      config.driver === "antigravity" ? (config.gcpProject ?? "") : "",
    gcpLocation:
      config.driver === "antigravity" ? (config.gcpLocation ?? "") : "",
    serverUrl: config.driver === "opencode" ? (config.serverUrl ?? "") : "",
    serverPassword: createSecretFieldDraft(
      config.driver === "opencode" ? config.serverPasswordSecretRef : null,
    ),
    launchArgs: config.driver === "pi" ? (config.launchArgs ?? "") : "",
    commandPath: config.driver === "acp" ? (config.commandPath ?? "") : "",
    commandArgs: config.driver === "acp" ? [...config.commandArgs] : [],
    authMethodId: config.driver === "acp" ? (config.authMethodId ?? "") : "",
    customModels: [...config.customModels],
    environment: createEnvVarDraftRows(instance.environment),
  };
}

// Normalizes and deduplicates a custom models string list while preserving user order.
export function normalizeCustomModels(models: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of models) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

// Checks whether an optional OpenCode server URL has an explicit http:// or https:// scheme.
export function isValidOptionalServerUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

// Rebuilds the strongly typed ProviderDriverConfig from a form draft while keeping opaque secret refs intact.
export function buildDriverConfigFromDraft(
  existing: ProviderInstanceConfig,
  draft: ProviderInstanceFormDraft,
): ProviderDriverConfig {
  const customModels = normalizeCustomModels(draft.customModels);
  switch (existing.config.driver) {
    case "claude":
      return {
        driver: "claude",
        binaryPath: normalizePathInput(draft.binaryPath),
        homePath: normalizePathInput(draft.homePath),
        customModels,
      };
    case "codex":
      return {
        driver: "codex",
        binaryPath: normalizePathInput(draft.binaryPath),
        homePath: normalizePathInput(draft.homePath),
        shadowHomePath: normalizePathInput(draft.shadowHomePath),
        customModels,
      };
    case "antigravity":
      return {
        driver: "antigravity",
        binaryPath: normalizePathInput(draft.binaryPath),
        authMethod: draft.authMethod,
        apiKeySecretRef: existing.config.apiKeySecretRef,
        gcpProject: draft.gcpProject.trim() || null,
        gcpLocation: draft.gcpLocation.trim() || null,
        customModels,
      };
    case "opencode":
      return {
        driver: "opencode",
        binaryPath: normalizePathInput(draft.binaryPath),
        serverUrl: draft.serverUrl.trim() || null,
        serverPasswordSecretRef: existing.config.serverPasswordSecretRef,
        customModels,
      };
    case "pi":
      return {
        driver: "pi",
        binaryPath: normalizePathInput(draft.binaryPath),
        launchArgs: draft.launchArgs.trim() || null,
        customModels,
      };
    case "acp":
      return {
        driver: "acp",
        source: existing.config.source,
        agentId: existing.config.agentId,
        commandPath: normalizePathInput(draft.commandPath),
        // Preserve each literal argument line verbatim (never shell-split!).
        commandArgs: draft.commandArgs.filter((arg) => arg.length > 0),
        authMethodId: draft.authMethodId.trim() || null,
        distribution: existing.config.distribution,
        customModels,
      };
  }
}

// Compiles a form draft into a validated UpdateProviderInstanceInput payload for host IPC.
export function compileUpdateInstanceInput(
  existing: ProviderInstanceConfig,
  draft: ProviderInstanceFormDraft,
): UpdateProviderInstanceInput {
  const config = buildDriverConfigFromDraft(existing, draft);
  return {
    id: existing.id,
    displayName: draft.displayName.trim() || existing.displayName,
    accentColor: draft.accentColor,
    enabled: draft.enabled,
    environment: compileEnvVarPatches(draft.environment),
    config,
    apiKey:
      existing.driver === "antigravity"
        ? compileSecretFieldPatch(draft.apiKey)
        : null,
    serverPassword:
      existing.driver === "opencode"
        ? compileSecretFieldPatch(draft.serverPassword)
        : null,
  };
}

// Returns whether the local form draft differs from the persisted ProviderInstanceConfig (including pending secret edits).
export function isInstanceDraftDirty(
  existing: ProviderInstanceConfig,
  draft: ProviderInstanceFormDraft,
): boolean {
  const compiled = compileUpdateInstanceInput(existing, draft);
  if (compiled.displayName !== existing.displayName) return true;
  if (
    (compiled.accentColor ?? null) !==
    (existing.accentColor ??
      PROVIDER_DRIVER_CATALOG[existing.driver].defaultAccentColor)
  ) {
    return true;
  }
  if (compiled.enabled !== existing.enabled) return true;
  if (compiled.apiKey && compiled.apiKey.action !== "keep") return true;
  if (compiled.serverPassword && compiled.serverPassword.action !== "keep") {
    return true;
  }
  if (JSON.stringify(compiled.config) !== JSON.stringify(existing.config)) {
    return true;
  }

  const patches = compiled.environment ?? [];
  if (patches.length !== existing.environment.length) return true;
  for (let i = 0; i < patches.length; i += 1) {
    const patch = patches[i];
    const prev = existing.environment[i];
    if (!patch || !prev) return true;
    if (patch.name !== prev.name || patch.sensitive !== prev.sensitive) {
      return true;
    }
    if (patch.sensitive) {
      if (patch.secret && patch.secret.action !== "keep") return true;
    } else if ((patch.value ?? "") !== (prev.value ?? "")) {
      return true;
    }
  }
  return false;
}

// Persists unsaved draft changes before invoking an Antigravity host action (Sign In / Refresh Models);
// returns false if persistence failed so callers never invoke backend actions with stale config.
export async function persistDraftBeforeAction(params: {
  existing: ProviderInstanceConfig;
  draft: ProviderInstanceFormDraft;
  onUpdate: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  onSaved?: (saved: ProviderInstanceConfig) => void;
}): Promise<boolean> {
  if (!isInstanceDraftDirty(params.existing, params.draft)) {
    return true;
  }
  const payload = compileUpdateInstanceInput(params.existing, params.draft);
  const saved = await params.onUpdate(payload);
  if (!saved) {
    return false;
  }
  params.onSaved?.(saved);
  return true;
}

// Validates a new provider instance dialog submission including the strict 64-instance ceiling.
export function validateAddInstanceDraft(
  draft: AddInstanceDraft,
  existingInstanceCount: number,
): AddInstanceValidationError | null {
  if (existingInstanceCount >= MAX_PROVIDER_INSTANCES) {
    return "provider.limitReachedError";
  }
  if (draft.displayName.trim().length === 0) {
    return "provider.displayNameRequired";
  }
  if (draft.driver === "acp" && !normalizePathInput(draft.commandPath)) {
    return "provider.acpCommandRequired";
  }
  if (
    draft.driver === "opencode" &&
    !isValidOptionalServerUrl(draft.serverUrl)
  ) {
    return "provider.invalidServerUrl";
  }
  return null;
}

// Builds a CreateProviderInstanceInput payload from a validated AddInstanceDraft.
export function compileCreateInstanceInput(
  draft: AddInstanceDraft,
): CreateProviderInstanceInput {
  const baseConfig = createDefaultDriverConfig(draft.driver);
  let config: ProviderDriverConfig = baseConfig;

  if (baseConfig.driver === "claude") {
    config = {
      ...baseConfig,
      homePath: normalizePathInput(draft.homePath),
    };
  } else if (baseConfig.driver === "codex") {
    config = {
      ...baseConfig,
      homePath: normalizePathInput(draft.homePath),
    };
  } else if (baseConfig.driver === "opencode") {
    config = {
      ...baseConfig,
      serverUrl: draft.serverUrl.trim() || null,
    };
  } else if (baseConfig.driver === "acp") {
    config = {
      ...baseConfig,
      source: "local",
      commandPath: normalizePathInput(draft.commandPath),
      commandArgs: draft.commandArgs.filter((arg) => arg.length > 0),
    };
  }

  return {
    driver: draft.driver,
    displayName: draft.displayName.trim(),
    accentColor: draft.accentColor,
    enabled: true,
    environment: [],
    config,
    apiKey: null,
    serverPassword: null,
  };
}
