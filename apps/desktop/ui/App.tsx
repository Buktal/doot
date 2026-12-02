/**
 * Desktop app root shell implementing ZCode's framed floating-canvas layout.
 * Pure layout and view-mounting shell; startup hydration, host subscriptions, shortcut dispatch,
 * theme watching, notice banners, canvas split panes, and global dialogs live in `state/` and `features/shell/`.
 */
import "./App.css";
import type { Thread } from "@pamu/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useThreadProjection } from "@/agent/projection";
import { TooltipProvider } from "@/components/ui/tooltip";
import { GitBranchSwitcher, useWorkspaceGitSync } from "@/features/git";
import {
  isInitialOnboardingProbing,
  shouldShowFirstLaunchOnboarding,
  useProviderInstances,
} from "@/features/providers";
import { SettingsSidebar } from "@/features/settings/SettingsSidebar";
import {
  HomeView,
  ShellDialogsHost,
  ShellHorizontalCanvas,
  ShellNoticeBanners,
  ShellWorkspaceBody,
  Sidebar,
  TitleBar,
  type TitleBarThreadChrome,
  useShellRuntime,
} from "@/features/shell";
import { StorageQuotaBanner } from "@/features/storage";
import { useTerminalStore } from "@/features/terminal";
import { ThreadExportMenu, ThreadView } from "@/features/threads";
import { useStartupUpdateCheck, useUpdaterStore } from "@/features/updater";
import {
  useUnsavedBuffersHostSync,
  useWorkspaceFileExternalSync,
} from "@/features/workspace-pane";
import {
  relocateWorkspaceWithPicker,
  restoreWorkspaceThread,
  truncatePathMiddle,
  useActiveThread,
  useActiveWorkspaceSync,
  useArchivedThreadsQuery,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspaces";
import { cn } from "@/lib/utils";
import {
  computeShellPaneVisibility,
  useLayoutStore,
  useNavigationStore,
  useSettingsStore,
  useThreadNavigationStore,
} from "@/state";

// Root desktop shell mounting the full-height sidebar, floating workspace canvas, and orthogonal panes.
function App() {
  const { t } = useTranslation();
  const hydrated = useSettingsStore((state) => state.hydrated);
  const autoCheckUpdates = useSettingsStore(
    (state) => state.settings.autoCheckUpdates,
  );
  const onboardingDismissed = useSettingsStore(
    (state) => state.settings.onboardingDismissed,
  );
  const activeView = useNavigationStore((state) => state.activeView);
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const sidebarOpen = useLayoutStore((state) => state.sidebarOpen);
  const sidePaneOpen = useLayoutStore((state) => state.sidePaneOpen);
  const terminalDrawerOpen = useTerminalStore((state) => state.drawerOpen);
  const toggleTerminalDrawer = useTerminalStore(
    (state) => state.toggleDrawerForWorkspace,
  );
  const updaterStatus = useUpdaterStore((state) => state.state.status);
  const threadSearchOpen = useThreadNavigationStore(
    (state) => state.searchOpen,
  );
  const toggleThreadSearch = useThreadNavigationStore(
    (state) => state.toggleSearch,
  );

  const { orderedConfigs, readinessMap } = useProviderInstances();
  const { workspaces } = useWorkspacesQuery();
  const { threads } = useThreadsQuery();
  const { archivedThreads } = useArchivedThreadsQuery();
  const activeThread = useActiveThread(threads, archivedThreads);
  useActiveWorkspaceSync(workspaces);

  const [onboardingEngaged, setOnboardingEngaged] = useState(false);
  const [pendingBannerDelete, setPendingBannerDelete] = useState<Thread | null>(
    null,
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
  const { canShowSidePane, showRightSidePane, showTerminalDrawer } =
    computeShellPaneVisibility({
      activeView,
      showOnboarding,
      initialProbing,
      onboardingEngaged,
      sidePaneOpen,
      terminalDrawerOpen,
    });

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

  const activeWorkspaceRef = useRef(activeSidePaneWorkspace);
  activeWorkspaceRef.current = activeSidePaneWorkspace;
  const canShowTerminalRef = useRef(canShowSidePane);
  canShowTerminalRef.current = canShowSidePane;

  // Toggles the bottom integrated terminal drawer for the active workspace.
  const handleToggleTerminal = useCallback(() => {
    if (!canShowTerminalRef.current) return;
    void toggleTerminalDrawer(activeWorkspaceRef.current);
  }, [toggleTerminalDrawer]);

  // Mounts startup hydration, host event subscriptions, shortcut registry, and sync bridges.
  useShellRuntime({
    activeWorkspace: activeSidePaneWorkspace,
    canShowTerminal: canShowSidePane,
  });
  const { gitStatusByPath } = useWorkspaceGitSync(activeSidePaneWorkspace);
  useStartupUpdateCheck({ hydrated, autoCheckUpdates, updaterStatus });
  useUnsavedBuffersHostSync();
  useWorkspaceFileExternalSync(activeSidePaneWorkspace?.id ?? null);

  // Aligns the single active runtime thread projection with the visible workspace stage.
  const stageForceClear = activeView !== "home" || showOnboarding;
  const subscribedThreadId =
    !stageForceClear && activeThread ? activeThread.id : null;
  useEffect(() => {
    useThreadNavigationStore
      .getState()
      .syncStageThread(subscribedThreadId, { forceClear: stageForceClear });
  }, [stageForceClear, subscribedThreadId]);

  const activeThreadProjection = useThreadProjection(subscribedThreadId);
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
          gitBranchSlot: <GitBranchSwitcher variant="titlebar" />,
          isArchived: projectedActiveThread.archivedAt !== null,
          isRecovering: activeThreadProjection?.status === "recovering",
          searchOpen: threadSearchOpen,
          onToggleSearch: toggleThreadSearch,
          extraActions: (
            <ThreadExportMenu
              thread={projectedActiveThread}
              variant="icon"
              testId="titlebar-thread-export"
            />
          ),
        }
      : null;

  const workspaceStageContent = activeThread ? (
    <ThreadView
      key={activeThread.id}
      thread={activeThread}
      workspace={activeThreadWorkspace}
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
      <ShellNoticeBanners />
      <ShellWorkspaceBody
        activeView={activeView}
        initialProbing={initialProbing}
        onboardingEngaged={onboardingEngaged}
        showOnboarding={showOnboarding}
        showTerminalDrawer={showTerminalDrawer}
        activeWorkspace={activeSidePaneWorkspace}
        stageContent={workspaceStageContent}
      />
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
          <ShellHorizontalCanvas
            showRightSidePane={showRightSidePane}
            activeWorkspace={activeSidePaneWorkspace}
            gitStatusByPath={gitStatusByPath}
            mainSheet={mainWorkspaceSheet}
          />
        </div>

        <ShellDialogsHost
          pendingBannerDelete={pendingBannerDelete}
          onCloseBannerDelete={() => setPendingBannerDelete(null)}
        />
      </div>
    </TooltipProvider>
  );
}

export default App;
