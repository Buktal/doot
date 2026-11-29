/**
 * Browser-preview provider capability descriptors and model/slash-command catalog mirror.
 */
import type {
  ProviderCatalogSnapshot,
  ProviderDescription,
  ProviderSettings,
} from "@doot/contracts";
import { buildPreviewCatalogKey, previewStore } from "./store";

// Default sample catalogs exposed in browser preview when no explicit test catalog is seeded.
const DEFAULT_PREVIEW_CATALOGS: Record<string, ProviderCatalogSnapshot> = {
  claude: {
    models: [
      {
        id: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
        description: "Balanced reasoning and coding speed",
        supportsVision: true,
        effortLevels: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      {
        id: "claude-opus-4-6",
        displayName: "Claude Opus 4.6",
        description: "Deep reasoning for complex engineering tasks",
        supportsVision: true,
        effortLevels: ["low", "medium", "high", "max"],
        defaultEffort: "high",
      },
    ],
    slashCommands: [
      {
        name: "review",
        description: "Review local workspace changes",
        argumentHint: "[path]",
        source: "native",
      },
      {
        name: "init",
        description: "Initialize project guidance",
        argumentHint: null,
        source: "native",
      },
    ],
    fetchedAt: Date.now(),
    stale: false,
    error: null,
  },
  codex: {
    models: [
      {
        id: "gpt-5.4",
        displayName: "GPT-5.4",
        description: "Flagship coding model",
        supportsVision: true,
        effortLevels: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-5.4-mini",
        displayName: "GPT-5.4 Mini",
        description: "Fast lightweight coding model",
        supportsVision: false,
        effortLevels: ["low", "medium"],
        defaultEffort: "low",
      },
    ],
    slashCommands: [],
    fetchedAt: Date.now(),
    stale: false,
    error: null,
  },
  antigravity: {
    models: [
      {
        id: "gemini-2.5-pro",
        displayName: "Gemini 2.5 Pro",
        description: "High capability multimodal model",
        supportsVision: true,
        effortLevels: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      {
        id: "gemini-2.5-flash",
        displayName: "Gemini 2.5 Flash",
        description: "Low-latency coding assistant",
        supportsVision: true,
        effortLevels: ["low", "medium"],
        defaultEffort: "low",
      },
    ],
    slashCommands: [
      {
        name: "plan",
        description: "Create a structured execution plan",
        argumentHint: "<goal>",
        source: "native",
      },
    ],
    fetchedAt: Date.now(),
    stale: false,
    error: null,
  },
};

// Lists preview provider capability descriptors mirrored from the Rust adapters.
export function previewListProviders(): ProviderDescription[] {
  return previewStore.providers.map((entry) => ({
    ...entry,
    capabilities: { ...entry.capabilities },
  }));
}

// Returns a seeded, fetcher-produced, or default preview provider catalog snapshot.
export async function previewListProviderCatalog(params: {
  settings: ProviderSettings;
  workspacePath: string;
  forceRefresh?: boolean;
}): Promise<ProviderCatalogSnapshot> {
  const provider = params.settings.provider.trim().toLowerCase();
  if (previewStore.providerCatalogFetcher) {
    return previewStore.providerCatalogFetcher({
      provider,
      workspacePath: params.workspacePath,
      forceRefresh: Boolean(params.forceRefresh),
    });
  }
  const exact = previewStore.providerCatalogs.get(
    buildPreviewCatalogKey(provider, params.workspacePath),
  );
  if (exact) return { ...exact };
  const wildcard = previewStore.providerCatalogs.get(
    buildPreviewCatalogKey(provider, ""),
  );
  if (wildcard) return { ...wildcard };
  const fallback = DEFAULT_PREVIEW_CATALOGS[provider];
  if (fallback) {
    return {
      ...fallback,
      models: fallback.models.map((m) => ({
        ...m,
        effortLevels: [...m.effortLevels],
      })),
      slashCommands: fallback.slashCommands.map((c) => ({ ...c })),
    };
  }
  return {
    models: [],
    slashCommands: [],
    fetchedAt: Date.now(),
    stale: false,
    error: null,
  };
}
