/**
 * On-demand React hook querying `listProviderCatalog` for one `(ProviderSettings, workspacePath)` pair.
 * Never probes on cold startup (`enabled` stays false until a popover opens or the user refreshes),
 * shares a bounded renderer-side mirror cache across HomeView and ThreadView, and preserves previous
 * non-empty models/commands during refresh or failure.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { listProviderCatalog } from "@/agent/client";
import type { ProviderCatalogSnapshot, ProviderSettings } from "@/agent/types";
import { extractErrorMessage } from "@/lib/utils";

const EMPTY_CATALOG_SNAPSHOT: ProviderCatalogSnapshot = {
  models: [],
  slashCommands: [],
  fetchedAt: null,
  stale: false,
  error: null,
};

const MAX_RENDERER_CATALOG_KEYS = 32;

const rendererCatalogCache = new Map<string, ProviderCatalogSnapshot>();

// Builds a normalized renderer cache key for one provider instance and workspace path.
function buildRendererCatalogKey(
  settings: ProviderSettings,
  workspacePath: string | null,
): string {
  const provider = settings.provider.trim().toLowerCase();
  const exe = settings.executablePath?.trim().toLowerCase() ?? "";
  const url = settings.serverUrl?.trim().toLowerCase() ?? "";
  const ws =
    workspacePath
      ?.trim()
      .replace(/[\\/]+$/, "")
      .toLowerCase() ?? "";
  return `${provider}|${exe}|${url}|${ws}`;
}

// Stores a catalog snapshot in the bounded renderer mirror cache with LRU eviction.
function rememberRendererCatalog(
  key: string,
  snapshot: ProviderCatalogSnapshot,
): void {
  if (rendererCatalogCache.has(key)) {
    rendererCatalogCache.delete(key);
  }
  rendererCatalogCache.set(key, snapshot);
  while (rendererCatalogCache.size > MAX_RENDERER_CATALOG_KEYS) {
    const oldest = rendererCatalogCache.keys().next().value;
    if (oldest === undefined) break;
    rendererCatalogCache.delete(oldest);
  }
}

// Clears the renderer-side catalog mirror cache (used by unit tests between cases).
export function clearRendererCatalogCache(): void {
  rendererCatalogCache.clear();
}

export interface UseProviderCatalogParams {
  settings: ProviderSettings;
  workspacePath: string | null;
  enabled: boolean;
}

export interface UseProviderCatalogResult {
  snapshot: ProviderCatalogSnapshot;
  isLoading: boolean;
  isRefreshing: boolean;
  refresh: () => Promise<void>;
}

// Loads a provider's models and native slash commands strictly on demand when enabled or refreshed.
export function useProviderCatalog({
  settings,
  workspacePath,
  enabled,
}: UseProviderCatalogParams): UseProviderCatalogResult {
  const cacheKey = buildRendererCatalogKey(settings, workspacePath);
  const [snapshot, setSnapshot] = useState<ProviderCatalogSnapshot>(
    () => rendererCatalogCache.get(cacheKey) ?? EMPTY_CATALOG_SNAPSHOT,
  );
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const requestSeqRef = useRef(0);

  // Sync local state immediately when switching provider or workspace without triggering a CLI probe.
  useEffect(() => {
    setSnapshot(rendererCatalogCache.get(cacheKey) ?? EMPTY_CATALOG_SNAPSHOT);
    setIsLoading(false);
    setIsRefreshing(false);
  }, [cacheKey]);

  const fetchCatalog = useCallback(
    async (forceRefresh: boolean) => {
      const targetWorkspace = workspacePath?.trim();
      if (!targetWorkspace) return;
      const requestSeq = ++requestSeqRef.current;
      if (forceRefresh) {
        setIsRefreshing(true);
      } else {
        setIsLoading(true);
      }
      try {
        const next = await listProviderCatalog({
          settings,
          workspacePath: targetWorkspace,
          forceRefresh,
        });
        if (requestSeqRef.current !== requestSeq) return;
        const previous = rendererCatalogCache.get(cacheKey);
        const merged: ProviderCatalogSnapshot = {
          models:
            next.models.length > 0
              ? next.models
              : (previous?.models ?? next.models),
          slashCommands:
            next.slashCommands.length > 0
              ? next.slashCommands
              : (previous?.slashCommands ?? next.slashCommands),
          fetchedAt: next.fetchedAt ?? previous?.fetchedAt ?? null,
          stale: next.stale,
          error: next.error,
        };
        rememberRendererCatalog(cacheKey, merged);
        setSnapshot(merged);
      } catch (error) {
        if (requestSeqRef.current !== requestSeq) return;
        const previous =
          rendererCatalogCache.get(cacheKey) ?? EMPTY_CATALOG_SNAPSHOT;
        const failed: ProviderCatalogSnapshot = {
          ...previous,
          stale: true,
          error: extractErrorMessage(error) || "Catalog refresh failed",
        };
        rememberRendererCatalog(cacheKey, failed);
        setSnapshot(failed);
      } finally {
        if (requestSeqRef.current === requestSeq) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    [cacheKey, settings, workspacePath],
  );

  // Trigger an on-demand fetch only when the caller activates the popover (`enabled === true`).
  useEffect(() => {
    if (!enabled || !workspacePath?.trim()) return;
    void fetchCatalog(false);
  }, [enabled, fetchCatalog, workspacePath]);

  const refresh = useCallback(async () => {
    await fetchCatalog(true);
  }, [fetchCatalog]);

  return {
    snapshot,
    isLoading,
    isRefreshing,
    refresh,
  };
}
