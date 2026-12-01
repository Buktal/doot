/**
 * Desktop app root shell implementing ZCode's framed floating-canvas layout.
 * Switches the left rail between workspace mode and settings mode while floating the main sheet.
 */
import "./App.css";
import type { Thread } from "@pamu/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { threadProjectionStore, useThreadProjection } from "@/agent/projection";
import {
  requestAppExit,
  subscribeExitPrompt,
  subscribeExitSettling,
  subscribeMenuActions,
} from "@/agent/shell";
import { notifyMainWindowReady } from "@/agent/startup";
import { DiffWorkerPoolProvider } from "@/components/code-view";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { Spinner } from "@/components/ui/spinner";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  GitBranchSwitcher,
  GitWorkflowHost,
  useWorkspaceGitSync,
} from "@/features/git";
import { OnboardingView } from "@/features/providers/OnboardingView";
import {
  isInitialOnboardingProbing,
  shouldShowFirstLaunchOnboarding,
} from "@/features/providers/providerReadiness";
import { useProviderInstances } from "@/features/providers/useProviderInstances";
import { SettingsSidebar } from "@/features/settings/SettingsSidebar";
import { SettingsView } from "@/features/settings/SettingsView";
import { AboutDialog } from "@/features/shell/AboutDialog";
import { DiagnosticBundleDialog } from "@/features/shell/DiagnosticBundleDialog";
import { ExitConfirmDialog } from "@/features/shell/ExitConfirmDialog";
import { HomeView } from "@/features/shell/HomeView";
import { useLifecycleStore } from "@/features/shell/lifecycleStore";
import { Sidebar } from "@/features/shell/Sidebar";
import { useShellStore } from "@/features/shell/shellStore";
import { ThreadDeleteDialog } from "@/features/shell/ThreadDeleteDialog";
import { ThreadSearchDialog } from "@/features/shell/ThreadSearchDialog";
import { TitleBar, type TitleBarThreadChrome } from "@/features/shell/TitleBar";
import { StorageQuotaBanner } from "@/features/storage/StorageQuotaBanner";
import { ThreadExportMenu } from "@/features/storage/ThreadExportMenu";
import { STORAGE_QUOTA_QUERY_KEY } from "@/features/storage/useStorageQuota";
import {
  MAX_TERMINAL_DRAWER_SIZE,
  TerminalDrawer,
  useTerminalStore,
} from "@/features/terminal";
import { type PrimedThreadSearch, ThreadView } from "@/features/threads";
import {
  UpdateStatusDialog,
  useStartupUpdateCheck,
  useUpdaterStore,
} from "@/features/updater";
import {
  UnsavedChangesDialog,
  useUnsavedBuffersHostSync,
  useUnsavedGuardStore,
  useWorkspaceFileExternalSync,
  WorkspaceChangesPane,
  WorkspaceFilesPane,
  WorkspaceSidePane,
} from "@/features/workspace-pane";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  THREADS_QUERY_KEY,
  useWorkspaces,
} from "@/features/workspaces/useWorkspaces";
import { truncatePathMiddle } from "@/features/workspaces/workspaceUtils";
import { matchAppShortcut } from "@/lib/shortcuts";
import { watchSystemTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

// Root desktop shell mounting the full-height sidebar and inset rounded work canvas.
function App() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const hydrated = useShellStore((state) => state.hydrated);
  const activeView = useShellStore((state) => state.activeView);
  const activeWorkspaceId = useShellStore((state) => state.activeWorkspaceId);
  const sidebarOpen = useShellStore((state) => state.sidebarOpen);
  const sidePaneOpen = useShellStore((state) => state.sidePaneOpen);
  const sidePaneSize = useShellStore((state) => state.sidePaneSize);
  const setSidePaneSize = useShellStore((state) => state.setSidePaneSize);
  const terminalDrawerOpen = useTerminalStore((state) => state.drawerOpen);
  const terminalDrawerSize = useTerminalStore((state) => state.drawerSize);
  const setTerminalDrawerSize = useTerminalStore(
    (state) => state.setDrawerSize,
  );
  const toggleTerminalDrawer = useTerminalStore(
    (state) => state.toggleDrawerForWorkspace,
  );
  const theme = useShellStore((state) => state.settings.theme);
  const autoCheckUpdates = useShellStore(
    (state) => state.settings.autoCheckUpdates,
  );
  const updaterStatus = useUpdaterStore((state) => state.state.status);
  const onboardingDismissed = useShellStore(
    (state) => state.settings.onboardingDismissed,
  );
  const platform = useShellStore((state) => state.hostInfo.platform);
  const errorKey = useShellStore((state) => state.errorKey);
  const errorMessage = useShellStore((state) => state.errorMessage);
  const noticeMessage = useShellStore((state) => state.noticeMessage);
  const bootstrap = useShellStore((state) => state.bootstrap);
  const dismissError = useShellStore((state) => state.dismissError);
  const dismissNotice = useShellStore((state) => state.dismissNotice);
  const { orderedConfigs, readinessMap } = useProviderInstances();
  const {
    workspaces,
    activeThread,
    relocateWorkspaceWithPicker,
    restoreWorkspaceThread,
    inspectThreadDeleteImpact,
    deleteWorkspaceThread,
  } = useWorkspaces();
  const [onboardingEngaged, setOnboardingEngaged] = useState(false);
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [threadSearchFocusNonce, setThreadSearchFocusNonce] = useState(0);
  const [primedThreadSearch, setPrimedThreadSearch] =
    useState<PrimedThreadSearch | null>(null);
  const [pendingBannerDelete, setPendingBannerDelete] = useState<Thread | null>(
    null,
  );
  const [isDraggingTerminalResize, setIsDraggingTerminalResize] =
    useState(false);
  const pendingSearchJump = useShellStore((state) => state.pendingSearchJump);
  const clearPendingSearchJump = useShellStore(
    (state) => state.clearPendingSearchJump,
  );

  // Confirms permanent deletion triggered from an archived thread's read-only banner.
  const handleConfirmBannerDelete = useCallback(
    async (thread: Thread): Promise<boolean> => {
      const result = await deleteWorkspaceThread(thread);
      return result !== null;
    },
    [deleteWorkspaceThread],
  );

  const initialProbing = isInitialOnboardingProbing({
    hydrated,
    onboardingDismissed,
    instances: orderedConfigs,
    readinessMap,
  });
  const needsOnboarding = shouldShowFirstLaunchOnboarding({
    hydrated,
    onboardingDismissed,
    instances: orderedConfigs,
    readinessMap,
  });

  useEffect(() => {
    if (onboardingDismissed) {
      setOnboardingEngaged(false);
    } else if (needsOnboarding) {
      setOnboardingEngaged(true);
    }
  }, [needsOnboarding, onboardingDismissed]);

  const showOnboarding =
    !onboardingDismissed && (needsOnboarding || onboardingEngaged);

  const activeThreadWorkspace = activeThread
    ? (workspaces.find(
        (ws) =>
          ws.id === activeThread.workspaceId ||
          ws.path === activeThread.workspace,
      ) ?? null)
    : null;
  const activeSidePaneWorkspace =
    activeThreadWorkspace ??
    workspaces.find((ws) => ws.id === activeWorkspaceId) ??
    null;
  const { gitStatusByPath, writeLeaseBusy } = useWorkspaceGitSync(
    activeSidePaneWorkspace,
  );
  const canShowSidePane =
    activeView === "home" &&
    !showOnboarding &&
    !(initialProbing && !onboardingEngaged);
  const showRightSidePane = canShowSidePane && sidePaneOpen;
  const showTerminalDrawer = canShowSidePane && terminalDrawerOpen;
  const activeWorkspaceRef = useRef(activeSidePaneWorkspace);
  activeWorkspaceRef.current = activeSidePaneWorkspace;
  const canShowTerminalRef = useRef(canShowSidePane);
  canShowTerminalRef.current = canShowSidePane;

  // Toggles the bottom integrated terminal drawer for the active workspace.
  const handleToggleTerminal = useCallback(() => {
    if (!canShowTerminalRef.current) return;
    void toggleTerminalDrawer(activeWorkspaceRef.current);
  }, [toggleTerminalDrawer]);

  // Releases drag-resizing throttle state as soon as the pointer releases anywhere on the window.
  useEffect(() => {
    if (!isDraggingTerminalResize) return;
    const handlePointerUp = () => setIsDraggingTerminalResize(false);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    return () => {
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [isDraggingTerminalResize]);
  const visibleError = errorMessage ?? (errorKey ? t(errorKey) : null);

  useEffect(() => {
    notifyMainWindowReady();
    void bootstrap();
    void useLifecycleStore.getState().loadStartupRecovery();
    void useUpdaterStore.getState().hydrate();
  }, [bootstrap]);

  // Subscribes to live desktop auto-updater state transitions and streaming progress events.
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void useUpdaterStore
      .getState()
      .subscribe()
      .then((dispose) => {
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
  }, []);

  // Performs a single 15-second delayed silent update check after startup settings hydrate.
  useStartupUpdateCheck({
    hydrated,
    autoCheckUpdates,
    updaterStatus,
  });

  // Keeps the host exit coordinator and auto-updater barrier synced with live unsaved editor buffers.
  useUnsavedBuffersHostSync();

  // Keeps open/dirty file watching and external rechecks active even when the right Files pane is hidden.
  useWorkspaceFileExternalSync(activeSidePaneWorkspace?.id ?? null);

  const requestCloseFileTab = useUnsavedGuardStore(
    (state) => state.requestCloseTab,
  );

  // Subscribes to desktop host exit confirmation and settling lifecycle events.
  useEffect(() => {
    let active = true;
    const unlisteners: Array<() => void> = [];
    void Promise.all([
      subscribeExitPrompt((summary) => {
        if (active) useLifecycleStore.getState().openExitPrompt(summary);
      }),
      subscribeExitSettling(() => {
        if (active) useLifecycleStore.getState().markExitSettling();
      }),
    ]).then((disposers) => {
      if (active) {
        unlisteners.push(...disposers);
      } else {
        for (const dispose of disposers) dispose();
      }
    });
    return () => {
      active = false;
      for (const dispose of unlisteners) dispose();
    };
  }, []);

  useEffect(() => watchSystemTheme(theme), [theme]);

  // Automatically dismisses transient export/status notices after 5 seconds.
  useEffect(() => {
    if (!noticeMessage) return;
    const timer = window.setTimeout(() => {
      dismissNotice();
    }, 5_000);
    return () => window.clearTimeout(timer);
  }, [dismissNotice, noticeMessage]);

  // Synchronizes the single active runtime stream subscription with the visible thread stage.
  const subscribedThreadId =
    activeView === "home" && !showOnboarding && activeThread
      ? activeThread.id
      : null;
  const activeThreadProjection = useThreadProjection(subscribedThreadId);

  const prevSubscribedThreadIdRef = useRef<string | null>(null);
  useEffect(() => {
    const matchingJump =
      subscribedThreadId !== null &&
      pendingSearchJump !== null &&
      pendingSearchJump.threadId === subscribedThreadId
        ? pendingSearchJump
        : null;

    if (matchingJump) {
      prevSubscribedThreadIdRef.current = subscribedThreadId;
      clearPendingSearchJump(matchingJump.nonce);
      void threadProjectionStore.getState().activateThread(subscribedThreadId, {
        anchorTurnId: matchingJump.turnId,
      });
      if (matchingJump.query.length > 0) {
        setPrimedThreadSearch({
          query: matchingJump.query,
          turnId: matchingJump.turnId,
          matchKind: matchingJump.matchKind,
          nonce: matchingJump.nonce,
        });
        setThreadSearchOpen(true);
      } else {
        setPrimedThreadSearch(null);
      }
      return;
    }

    if (prevSubscribedThreadIdRef.current === subscribedThreadId) {
      return;
    }
    prevSubscribedThreadIdRef.current = subscribedThreadId;
    void threadProjectionStore.getState().activateThread(subscribedThreadId);
    setThreadSearchOpen(false);
    setPrimedThreadSearch(null);
  }, [clearPendingSearchJump, pendingSearchJump, subscribedThreadId]);

  // Opens or closes the active thread search bar and bumps focus when opening.
  const setThreadSearchState = (open: boolean) => {
    setThreadSearchOpen(open);
    if (open) setThreadSearchFocusNonce((value) => value + 1);
  };

  const projectedActiveThread =
    activeThreadProjection?.snapshot?.thread ?? activeThread;
  const titleBarThreadChrome: TitleBarThreadChrome | null =
    subscribedThreadId && projectedActiveThread
      ? {
          title: projectedActiveThread.title ?? t("thread.untitled"),
          workspaceName:
            activeThreadWorkspace?.name ??
            truncatePathMiddle(projectedActiveThread.workspace, 24),
          workspacePath: projectedActiveThread.workspace,
          gitBranch: null,
          gitBranchSlot: (
            <GitBranchSwitcher
              variant="titlebar"
              writeLeaseBusy={writeLeaseBusy}
            />
          ),
          isArchived: projectedActiveThread.archivedAt !== null,
          isRecovering: activeThreadProjection?.status === "recovering",
          searchOpen: threadSearchOpen,
          onToggleSearch: () => setThreadSearchState(!threadSearchOpen),
          extraActions: (
            <ThreadExportMenu
              thread={projectedActiveThread}
              variant="icon"
              testId="titlebar-thread-export"
            />
          ),
        }
      : null;

  // Refreshes sidebar thread titles, recency order, storage quota, and native session bindings when turns start or finish.
  useEffect(() => {
    return threadProjectionStore.getState().subscribeMetadataChanges(() => {
      void queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
      void queryClient.invalidateQueries({
        queryKey: ARCHIVED_THREADS_QUERY_KEY,
      });
      void queryClient.invalidateQueries({ queryKey: STORAGE_QUOTA_QUERY_KEY });
    });
  }, [queryClient]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeMenuActions((action) => {
      if (!active) return;
      const store = useShellStore.getState();
      if (action === "open-settings") store.setActiveView("settings");
      if (action === "open-about") store.setAboutOpen(true);
      if (action === "toggle-sidebar") store.toggleSidebar();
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
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const matched = matchAppShortcut(event, platform);
      if (!matched) return;
      const store = useShellStore.getState();
      if (matched === "new-task") {
        event.preventDefault();
        store.startNewTask();
      } else if (matched === "search-threads") {
        event.preventDefault();
        store.setSearchDialogOpen(!store.searchDialogOpen);
      } else if (matched === "toggle-sidebar") {
        event.preventDefault();
        store.toggleSidebar();
      } else if (matched === "toggle-side-pane") {
        event.preventDefault();
        store.toggleSidePane();
      } else if (matched === "toggle-terminal") {
        if (!canShowTerminalRef.current) return;
        event.preventDefault();
        void useTerminalStore
          .getState()
          .toggleDrawerForWorkspace(activeWorkspaceRef.current);
      } else if (matched === "open-settings") {
        event.preventDefault();
        store.setActiveView("settings");
      } else if (matched === "quit-app") {
        event.preventDefault();
        void requestAppExit();
      } else if (
        matched === "close-view" &&
        !store.aboutOpen &&
        !store.diagnosticBundleOpen &&
        !store.searchDialogOpen &&
        !useUpdaterStore.getState().dialogOpen &&
        useLifecycleStore.getState().exitPrompt === null &&
        useUnsavedGuardStore.getState().prompt === null &&
        store.activeView === "settings"
      ) {
        event.preventDefault();
        store.setActiveView("home");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [platform]);

  const workspaceStageContent = activeThread ? (
    <ThreadView
      key={activeThread.id}
      thread={activeThread}
      workspace={activeThreadWorkspace}
      writeLeaseBusy={writeLeaseBusy}
      searchOpen={threadSearchOpen}
      searchFocusNonce={threadSearchFocusNonce}
      primedSearch={primedThreadSearch}
      onSearchOpenChange={setThreadSearchState}
      onRelocateWorkspace={relocateWorkspaceWithPicker}
      onRestoreThread={restoreWorkspaceThread}
      onRequestDeleteThread={setPendingBannerDelete}
      archivedBannerExtraActions={
        <ThreadExportMenu
          thread={projectedActiveThread ?? activeThread}
          buttonVariant="outline"
          testId="archived-banner-export"
        />
      }
    />
  ) : (
    <HomeView />
  );

  const mainWorkspaceSheet = (
    <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border-subtle bg-background text-foreground">
      <TitleBar
        threadChrome={titleBarThreadChrome}
        showSidePaneToggle={canShowSidePane}
        showTerminalToggle={canShowSidePane}
        terminalOpen={showTerminalDrawer}
        onToggleTerminal={handleToggleTerminal}
        hideWindowControls={showRightSidePane}
      />

      <StorageQuotaBanner activeThread={projectedActiveThread} />

      {noticeMessage && (
        <div
          data-testid="status-notice-banner"
          role="status"
          className="shrink-0 px-8 pt-2"
        >
          <div className="flex items-center justify-between gap-3 rounded-lg border border-success bg-success-surface px-3.5 py-2 text-ui-sm text-success-surface-foreground">
            <div className="flex min-w-0 items-center gap-2">
              <CheckCircle2 className="size-4 shrink-0 text-success" />
              <span className="min-w-0 truncate">{noticeMessage}</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("errors.dismiss")}
              onClick={dismissNotice}
              className="shrink-0 text-success-surface-foreground hover:bg-surface-hover"
            >
              <X />
            </Button>
          </div>
        </div>
      )}

      {visibleError && (
        <div className="shrink-0 px-8 pt-2">
          <Alert
            variant="destructive"
            className="flex items-start justify-between gap-3 rounded-lg border-destructive bg-destructive-surface text-destructive-surface-foreground"
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <div className="flex min-w-0 flex-col gap-0.5">
                <AlertTitle className="text-ui-control font-semibold">
                  {t("errors.title")}
                </AlertTitle>
                <AlertDescription className="text-ui-sm text-destructive-surface-foreground">
                  {visibleError}
                </AlertDescription>
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("errors.dismiss")}
              onClick={dismissError}
              className="shrink-0 text-destructive-surface-foreground hover:bg-surface-hover"
            >
              <X />
            </Button>
          </Alert>
        </div>
      )}

      {activeView === "settings" ? (
        <SettingsView />
      ) : initialProbing && !onboardingEngaged ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 pb-12 text-muted-foreground">
          <Spinner className="size-5" />
          <span className="text-ui-control">{t("onboarding.checking")}</span>
        </div>
      ) : showOnboarding ? (
        <OnboardingView />
      ) : showTerminalDrawer ? (
        <ResizablePanelGroup
          orientation="vertical"
          defaultLayout={{
            "workspace-stage": 100 - terminalDrawerSize,
            "workspace-terminal": terminalDrawerSize,
          }}
          onLayoutChanged={(layout, meta) => {
            const next = layout["workspace-terminal"];
            if (meta.isUserInteraction && typeof next === "number") {
              setTerminalDrawerSize(next);
            }
          }}
          className="min-h-0 min-w-0 flex-1"
        >
          <ResizablePanel
            id="workspace-stage"
            defaultSize={`${100 - terminalDrawerSize}%`}
            minSize={160}
            className="flex min-h-0 min-w-0 flex-col"
          >
            {workspaceStageContent}
          </ResizablePanel>

          <ResizableHandle
            aria-label={t("terminal.resizeHandleLabel")}
            onPointerDown={() => setIsDraggingTerminalResize(true)}
            className="group h-1.5 w-full bg-transparent after:h-2 hover:bg-transparent focus-visible:ring-1 focus-visible:ring-ring"
          >
            <div className="h-0.5 w-8 rounded-full bg-transparent transition-colors group-hover:bg-border-hover group-data-[separator=active]:bg-ring" />
          </ResizableHandle>

          <ResizablePanel
            id="workspace-terminal"
            defaultSize={`${terminalDrawerSize}%`}
            minSize={140}
            maxSize={`${MAX_TERMINAL_DRAWER_SIZE}%`}
            className="flex min-h-0 min-w-0 flex-col"
          >
            <TerminalDrawer
              workspace={activeSidePaneWorkspace}
              isResizing={isDraggingTerminalResize}
            />
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        workspaceStageContent
      )}
    </main>
  );

  return (
    <TooltipProvider delay={300}>
      <div className="flex h-screen w-screen overflow-hidden bg-sidebar text-foreground">
        {sidebarOpen &&
          (activeView === "settings" ? <SettingsSidebar /> : <Sidebar />)}

        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 p-1.5",
            sidebarOpen && "pl-0",
          )}
        >
          {showRightSidePane ? (
            <ResizablePanelGroup
              orientation="horizontal"
              defaultLayout={{
                "workspace-main": 100 - sidePaneSize,
                "workspace-side-pane": sidePaneSize,
              }}
              onLayoutChanged={(layout, meta) => {
                const next = layout["workspace-side-pane"];
                if (meta.isUserInteraction && typeof next === "number") {
                  setSidePaneSize(next);
                }
              }}
              className="min-h-0 min-w-0 flex-1"
            >
              <ResizablePanel
                id="workspace-main"
                defaultSize={`${100 - sidePaneSize}%`}
                minSize={280}
                className="flex min-h-0 min-w-0"
              >
                {mainWorkspaceSheet}
              </ResizablePanel>

              <ResizableHandle
                aria-label={t("sidePane.resizeHandleLabel")}
                className="group w-1.5 bg-transparent after:w-2 hover:bg-transparent focus-visible:ring-1 focus-visible:ring-ring"
              >
                <div className="h-7 w-0.5 rounded-full bg-transparent transition-colors group-hover:bg-border-hover group-data-[separator=active]:bg-ring" />
              </ResizableHandle>

              <ResizablePanel
                id="workspace-side-pane"
                defaultSize={`${sidePaneSize}%`}
                minSize={240}
                maxSize="65%"
                className="flex min-h-0 min-w-0"
              >
                <DiffWorkerPoolProvider>
                  <WorkspaceSidePane
                    workspace={activeSidePaneWorkspace}
                    filesSlot={
                      <WorkspaceFilesPane
                        workspace={activeSidePaneWorkspace}
                        gitStatusByPath={gitStatusByPath}
                        onRequestCloseTab={requestCloseFileTab}
                      />
                    }
                    changesSlot={
                      <WorkspaceChangesPane
                        workspace={activeSidePaneWorkspace}
                        writeLeaseBusy={writeLeaseBusy}
                      />
                    }
                  />
                </DiffWorkerPoolProvider>
              </ResizablePanel>
            </ResizablePanelGroup>
          ) : (
            mainWorkspaceSheet
          )}
        </div>

        <AboutDialog />
        <UpdateStatusDialog />
        <DiagnosticBundleDialog />
        <ExitConfirmDialog />
        <UnsavedChangesDialog />
        <ThreadSearchDialog />
        <GitWorkflowHost writeLeaseBusy={writeLeaseBusy} />
        <ThreadDeleteDialog
          thread={pendingBannerDelete}
          onInspectImpact={inspectThreadDeleteImpact}
          onConfirmDelete={handleConfirmBannerDelete}
          onClose={() => setPendingBannerDelete(null)}
        />
      </div>
    </TooltipProvider>
  );
}

export default App;
