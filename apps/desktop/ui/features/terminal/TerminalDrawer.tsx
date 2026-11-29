/**
 * ZCode-style bottom integrated terminal drawer composing `TerminalTabBar`,
 * `TerminalStatusBanner`, and `TerminalViewport` for the active workspace.
 */

import type { Workspace } from "@doot/contracts";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import { useShellStore } from "@/features/shell/shellStore";
import {
  TerminalEmptyBody,
  TerminalInlineNoticeBanner,
  TerminalReconnectingBanner,
  TerminalSessionFooter,
} from "./TerminalStatusBanner";
import { TerminalTabBar } from "./TerminalTabBar";
import { TerminalViewport } from "./TerminalViewport";
import {
  getWorkspaceTerminalState,
  type TerminalStoreState,
  useTerminalStore,
} from "./terminalStore";
import type { TerminalConnectionState } from "./terminalViewportController";

export interface TerminalDrawerProps {
  workspace: Workspace | null;
  isResizing?: boolean;
  terminalStore?: UseBoundStore<StoreApi<TerminalStoreState>>;
}

// Bottom integrated terminal drawer scoped to the active workspace without overlapping the right side pane.
export function TerminalDrawer({
  workspace,
  isResizing = false,
  terminalStore = useTerminalStore,
}: TerminalDrawerProps) {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const byWorkspace = terminalStore((state) => state.byWorkspace);
  const setDrawerOpen = terminalStore((state) => state.setDrawerOpen);
  const syncWorkspaceTerminals = terminalStore(
    (state) => state.syncWorkspaceTerminals,
  );
  const createTab = terminalStore((state) => state.createTab);
  const selectTab = terminalStore((state) => state.selectTab);
  const closeTab = terminalStore((state) => state.closeTab);
  const stopSession = terminalStore((state) => state.stopSession);
  const restartSession = terminalStore((state) => state.restartSession);
  const clearSession = terminalStore((state) => state.clearSession);
  const reportWriteError = terminalStore((state) => state.reportWriteError);
  const applySessionUpdate = terminalStore((state) => state.applySessionUpdate);
  const handleSessionClosed = terminalStore(
    (state) => state.handleSessionClosed,
  );
  const dismissNotice = terminalStore((state) => state.dismissNotice);

  const [connectionState, setConnectionState] =
    useState<TerminalConnectionState>("idle");
  const [attachError, setAttachError] = useState<string | null>(null);

  const workspaceId = workspace?.id ?? null;
  const slice = getWorkspaceTerminalState(byWorkspace, workspaceId);
  const activeSession =
    slice.tabs.find((tab) => tab.terminalId === slice.activeTerminalId) ??
    slice.tabs[0] ??
    null;
  const activeTerminalId = activeSession?.terminalId ?? null;

  // Read-only sync when switching workspaces while the drawer is open; never auto-spawns a PTY.
  useEffect(() => {
    if (!workspaceId) return;
    void syncWorkspaceTerminals(workspaceId);
  }, [syncWorkspaceTerminals, workspaceId]);

  // Reset per-viewport transient connection state only when switching to a different terminal tab.
  useEffect(() => {
    setConnectionState(activeTerminalId ? "connecting" : "idle");
    setAttachError(null);
  }, [activeTerminalId]);

  const handleConnectionStateChange = useCallback(
    (
      nextState: TerminalConnectionState,
      detail?: { droppedBytes?: number; errorMessage?: string },
    ) => {
      setConnectionState(nextState);
      setAttachError(
        nextState === "error" ? (detail?.errorMessage ?? null) : null,
      );
    },
    [],
  );

  const handleClosed = useCallback(
    (closedTerminalId: string) => {
      if (workspaceId) handleSessionClosed(workspaceId, closedTerminalId);
    },
    [handleSessionClosed, workspaceId],
  );

  const handleWriteError = useCallback(
    (error: unknown) => {
      if (workspaceId) reportWriteError(workspaceId, error);
    },
    [reportWriteError, workspaceId],
  );

  const handleCreateTab = useCallback(() => {
    if (workspace) void createTab(workspace);
  }, [createTab, workspace]);

  const handleClearActive = useCallback(() => {
    if (workspaceId && activeSession) {
      void clearSession(workspaceId, activeSession.terminalId);
    }
  }, [activeSession, clearSession, workspaceId]);

  const handleStopActive = useCallback(() => {
    if (workspaceId && activeSession) {
      void stopSession(workspaceId, activeSession.terminalId);
    }
  }, [activeSession, stopSession, workspaceId]);

  const handleRestartActive = useCallback(() => {
    if (workspaceId && activeSession) {
      void restartSession(workspaceId, activeSession.terminalId);
    }
  }, [activeSession, restartSession, workspaceId]);

  const handleCloseActive = useCallback(() => {
    if (workspaceId && activeSession) {
      void closeTab(workspaceId, activeSession.terminalId);
    }
  }, [activeSession, closeTab, workspaceId]);

  const sessionError =
    activeSession?.status === "error"
      ? (activeSession.error ?? attachError)
      : attachError;

  return (
    <section
      data-testid="terminal-drawer"
      aria-label={t("terminal.drawerLabel")}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-border-subtle bg-terminal-background text-foreground"
    >
      <TerminalTabBar
        workspace={workspace}
        tabs={slice.tabs}
        activeSession={activeSession}
        creating={slice.creating}
        connectionState={connectionState}
        onSelectTab={(id) => {
          if (workspaceId) selectTab(workspaceId, id);
        }}
        onCloseTab={(id) => {
          if (workspaceId) void closeTab(workspaceId, id);
        }}
        onCreateTab={handleCreateTab}
        onStopActive={handleStopActive}
        onRestartActive={handleRestartActive}
        onClearActive={handleClearActive}
        onCollapseDrawer={() => setDrawerOpen(false)}
      />

      {slice.notice && workspaceId && (
        <TerminalInlineNoticeBanner
          notice={slice.notice}
          onRetryCreate={workspace ? handleCreateTab : undefined}
          onDismiss={() => dismissNotice(workspaceId)}
        />
      )}

      {connectionState === "reconnecting" && <TerminalReconnectingBanner />}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {!workspace || slice.tabs.length === 0 || !activeSession ? (
          <TerminalEmptyBody
            hasWorkspace={workspace !== null}
            creating={slice.creating}
            creationError={slice.creationError}
            onCreateTab={handleCreateTab}
          />
        ) : (
          <>
            <TerminalViewport
              terminalId={activeSession.terminalId}
              session={activeSession}
              platform={platform}
              isResizing={isResizing}
              onSessionChange={applySessionUpdate}
              onConnectionStateChange={handleConnectionStateChange}
              onClosed={handleClosed}
              onWriteError={handleWriteError}
              onClear={handleClearActive}
              onStop={handleStopActive}
              onRestart={handleRestartActive}
            />
            <TerminalSessionFooter
              session={activeSession}
              sessionError={sessionError}
              onRestart={handleRestartActive}
              onClear={handleClearActive}
              onClose={handleCloseActive}
            />
          </>
        )}
      </div>
    </section>
  );
}
