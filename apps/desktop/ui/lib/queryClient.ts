/**
 * Shared React Query client lookup helper that honors the app root `QueryClientProvider`
 * while providing a clean bounded fallback client for standalone `renderToStaticMarkup` unit tests.
 */
import { QueryClient, QueryClientContext } from "@tanstack/react-query";
import { useContext } from "react";

const fallbackQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

// Returns the active context QueryClient when mounted inside QueryClientProvider, else the fallback client.
export function useSafeQueryClient(): QueryClient {
  return useContext(QueryClientContext) ?? fallbackQueryClient;
}

// Clears cached entries on the fallback QueryClient between isolated unit tests.
export function clearFallbackQueryClient(): void {
  fallbackQueryClient.clear();
}
