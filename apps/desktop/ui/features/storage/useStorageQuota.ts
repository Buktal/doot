/**
 * React Query hooks for live SQLite history storage quota status and single-thread export actions.
 * Keeps UI banners, settings cards, and composer gates synchronized with Rust runtime events.
 */

import type {
  StorageQuotaStatus,
  Thread,
  ThreadExportFormat,
  ThreadExportResult,
} from "@pamu/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  exportThread,
  getStorageQuota,
  subscribeStorageQuota,
} from "@/agent/client";
import { useShellStore } from "@/features/shell/shellStore";
import { extractErrorMessage } from "@/lib/utils";

/** Shared React Query cache key for live local history storage quota metrics. */
export const STORAGE_QUOTA_QUERY_KEY = ["storage-quota"] as const;

// Subscribes to live SQLite storage quota updates and exposes derived warning/read-only flags.
export function useStorageQuota() {
  const queryClient = useQueryClient();

  const query = useQuery<StorageQuotaStatus>({
    queryKey: STORAGE_QUOTA_QUERY_KEY,
    queryFn: getStorageQuota,
    staleTime: 10_000,
    refetchOnWindowFocus: true,
  });

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeStorageQuota((nextStatus) => {
      if (active) {
        queryClient.setQueryData(STORAGE_QUOTA_QUERY_KEY, nextStatus);
      }
    }).then((dispose) => {
      if (active) {
        unlisten = dispose;
      } else {
        dispose();
      }
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [queryClient]);

  const refreshQuota = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: STORAGE_QUOTA_QUERY_KEY });
  }, [queryClient]);

  const status = query.data ?? null;
  const isReadOnly = status?.readOnly ?? false;
  const isWarning = status?.level === "warning";

  return {
    status,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError,
    isWarning,
    isReadOnly,
    refreshQuota,
  };
}

// Dispatches single-thread Markdown/JSON export via host Save dialog and surfaces controlled feedback.
export function useThreadExport() {
  const { t } = useTranslation();
  const setNoticeMessage = useShellStore((state) => state.setNoticeMessage);
  const setErrorMessage = useShellStore((state) => state.setErrorMessage);
  const setErrorKey = useShellStore((state) => state.setErrorKey);
  const [exportingThreadId, setExportingThreadId] = useState<string | null>(
    null,
  );

  const runExport = useCallback(
    async (
      thread: Thread,
      format: ThreadExportFormat,
    ): Promise<ThreadExportResult | null> => {
      if (exportingThreadId !== null) return null;
      setExportingThreadId(thread.id);
      try {
        const result = await exportThread({ threadId: thread.id, format });
        if (result.saved) {
          const formatLabel = format === "markdown" ? "Markdown" : "JSON";
          setNoticeMessage(
            t("export.savedSuccess", {
              format: formatLabel,
              turns: result.turnCount,
            }),
          );
        }
        return result;
      } catch (error) {
        const message = extractErrorMessage(error);
        if (message) {
          setErrorMessage(message);
        } else {
          setErrorKey("errors.exportThreadFailed");
        }
        return null;
      } finally {
        setExportingThreadId(null);
      }
    },
    [exportingThreadId, setErrorKey, setErrorMessage, setNoticeMessage, t],
  );

  return {
    exportingThreadId,
    isExporting: exportingThreadId !== null,
    runExport,
  };
}
