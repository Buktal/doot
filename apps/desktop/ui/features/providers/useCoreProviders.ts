/**
 * React Query hook coordinating parallel probing, custom path overrides, and host actions across core providers.
 * Uses bounded caching (`staleTime`) so view switches never redundantly respawn local CLI processes.
 */
import { useQueries } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { probeProvider } from "@/agent/client";
import {
  getInstanceExecutablePath,
  isDesktopHost,
  normalizePathInput,
  openProviderDocs,
  pickProviderExecutable,
} from "@/agent/shell";
import { useShellStore } from "@/features/shell/shellStore";
import {
  CORE_PROVIDER_CATALOG,
  CORE_PROVIDER_IDS,
  type CoreProviderId,
  type CoreProviderMeta,
} from "./providerCatalog";
import {
  type CoreReadinessMap,
  deriveProviderReadiness,
  hasAnyWorkbenchReadyProvider,
  type ProviderReadiness,
  resolveActiveProviderId,
} from "./providerReadiness";

// Keeps probe snapshots warm across view switches; manual Re-check or path changes still force fresh probes.
const PROBE_CACHE_STALE_MS = 60_000;

export interface CoreProviderState {
  meta: CoreProviderMeta;
  configuredPath: string | null;
  readiness: ProviderReadiness;
  isProbing: boolean;
}

// Probes Codex, Claude Code, and Google Antigravity in parallel and exposes shared setup actions.
export function useCoreProviders() {
  const hydrated = useShellStore((state) => state.hydrated);
  const providerInstances = useShellStore(
    (state) => state.settings.providerInstances,
  );
  const defaultProvider = useShellStore(
    (state) => state.settings.defaultProviderInstanceId,
  );
  const setProviderExecutablePath = useShellStore(
    (state) => state.setProviderExecutablePath,
  );
  const setDefaultProvider = useShellStore((state) => state.setDefaultProvider);
  const setErrorKey = useShellStore((state) => state.setErrorKey);

  const probeQueries = useQueries({
    queries: CORE_PROVIDER_IDS.map((id) => {
      const configuredPath = getInstanceExecutablePath(providerInstances[id]);
      return {
        queryKey: ["agent-probe", id, configuredPath ?? ""] as const,
        queryFn: () =>
          probeProvider({
            provider: id,
            instanceId: id,
            executablePath: configuredPath,
            serverUrl: null,
          }),
        enabled: hydrated,
        staleTime: PROBE_CACHE_STALE_MS,
        refetchOnMount: false,
      };
    }),
  });

  const providers: CoreProviderState[] = useMemo(
    () =>
      CORE_PROVIDER_IDS.map((id, index) => {
        const query = probeQueries[index];
        const configuredPath = getInstanceExecutablePath(providerInstances[id]);
        const probeError =
          query.error instanceof Error
            ? query.error.message
            : query.error
              ? String(query.error)
              : null;
        return {
          meta: CORE_PROVIDER_CATALOG[id],
          configuredPath,
          readiness: deriveProviderReadiness({
            status: query.data,
            isFetching: query.isFetching,
            configuredPath,
            probeError,
          }),
          isProbing: query.isFetching,
        };
      }),
    [probeQueries, providerInstances],
  );

  const readinessMap: CoreReadinessMap = useMemo(
    () => ({
      codex: providers[0].readiness,
      claude: providers[1].readiness,
      antigravity: providers[2].readiness,
    }),
    [providers],
  );

  const activeProviderId = useMemo(
    () => resolveActiveProviderId(defaultProvider, readinessMap),
    [defaultProvider, readinessMap],
  );

  const activeProvider = useMemo(
    () =>
      providers.find((entry) => entry.meta.id === activeProviderId) ??
      providers[0],
    [activeProviderId, providers],
  );

  const recheckProvider = useCallback(
    async (id: CoreProviderId) => {
      const index = CORE_PROVIDER_IDS.indexOf(id);
      if (index >= 0) await probeQueries[index].refetch();
    },
    [probeQueries],
  );

  const recheckAll = useCallback(async () => {
    await Promise.all(probeQueries.map((query) => query.refetch()));
  }, [probeQueries]);

  const saveCustomPath = useCallback(
    async (id: CoreProviderId, rawPath: string) => {
      const current = getInstanceExecutablePath(providerInstances[id]);
      const normalized = normalizePathInput(rawPath);
      const saved = await setProviderExecutablePath(id, normalized);
      if (saved && normalized === current) await recheckProvider(id);
      return saved;
    },
    [providerInstances, recheckProvider, setProviderExecutablePath],
  );

  const resetToAutoDetect = useCallback(
    async (id: CoreProviderId) => {
      const hadCustomPath = Boolean(
        getInstanceExecutablePath(providerInstances[id]),
      );
      const saved = await setProviderExecutablePath(id, null);
      if (saved && !hadCustomPath) await recheckProvider(id);
      return saved;
    },
    [providerInstances, recheckProvider, setProviderExecutablePath],
  );

  const selectProvider = useCallback(
    async (id: CoreProviderId) => {
      await setDefaultProvider(id);
    },
    [setDefaultProvider],
  );

  const browseExecutable = useCallback(async (): Promise<string | null> => {
    try {
      return await pickProviderExecutable();
    } catch {
      setErrorKey("errors.pickExecutableFailed");
      return null;
    }
  }, [setErrorKey]);

  const openDocs = useCallback(
    async (id: CoreProviderId) => {
      try {
        await openProviderDocs(id);
      } catch {
        setErrorKey("errors.openDocsFailed");
      }
    },
    [setErrorKey],
  );

  return {
    providers,
    readinessMap,
    activeProviderId,
    activeProvider,
    anyProbing: providers.some((entry) => entry.isProbing),
    anyCanEnterWorkbench: hasAnyWorkbenchReadyProvider(readinessMap),
    hostActionsAvailable: isDesktopHost(),
    selectProvider,
    recheckProvider,
    recheckAll,
    saveCustomPath,
    resetToAutoDetect,
    browseExecutable,
    openDocs,
  };
}
