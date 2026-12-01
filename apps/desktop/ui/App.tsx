/**
 * Desktop app root shell implementing ZCode's framed floating-canvas layout.
 * Pure layout and view-mounting shell; startup hydration, host subscriptions, shortcut dispatch,
 * theme watching, and notice auto-dismiss live in their dedicated `state/` and `shellRuntime` modules.
 */
import "./App.css";
import type { Thread, Workspace } from "@pamu/contracts";
import { AlertCircle, CheckCircle2, X } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { previewThreadDelete } from "@/agent/client";
import { useThreadProjection } from "@/agent/projection";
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
import { Sidebar } from "@/features/shell/Sidebar";
import { useShellRuntime } from "@/features/shell/shellRuntime";
import { ThreadDeleteDialog } from "@/features/shell/ThreadDeleteDialog";
import { ThreadSearchDialog } from "@/features/shell/ThreadSearchDialog";
import { TitleBar, type TitleBarThreadChrome } from "@/features/shell/TitleBar";
import { StorageQuotaBanner } from "@/features/storage/StorageQuotaBanner";
import { ThreadExportMenu } from "@/features/storage/ThreadExportMenu";
import {
  MAX_TERMINAL_DRAWER_SIZE,
  TerminalDrawer,
  useTerminalStore,
} from "@/features/terminal";
import { ThreadView } from "@/features/threads";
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
  useActiveThread,
  useActiveWorkspaceSync,
  useArchivedThreadsQuery,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/features/workspaces/useWorkspaces";
import {
  deleteWorkspaceThread,
  relocateWorkspaceWithPicker,
  restoreWorkspaceThread,
} from "@/features/workspaces/workspaceCommands";
import { truncatePathMiddle } from "@/features/workspaces/workspaceUtils";
import { cn } from "@/lib/utils";
import {
  computeShellPaneVisibility,
  useLayoutStore,
  useNavigationStore,
  useNoticeStore,
  useSettingsStore,
  useThreadNavigationStore,
  WORKSPACE_LAYOUT_CONSTRAINTS,
} from "@/state";

// Renders inline top-level confirmation notice and recoverable error banners from `noticeStore`.
function ShellNoticeBanners() {
  const { t } = useTranslation();
  const errorKey = useNoticeStore((state) => state.errorKey);
  const errorMessage = useNoticeStore((state) => state.errorMessage);
  const noticeMessage = useNoticeStore((state) => state.noticeMessage);
  const dismissError = useNoticeStore((state) => state.dismissError);
  const dismissNotice = useNoticeStore((state) => state.dismissNotice);
  const visibleError = errorMessage ?? (errorKey ? t(errorKey) : null);

  return (
    <>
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
    </>
  );
}

interface ShellWorkspaceBodyProps {
  activeView: "home" | "settings";
  initialProbing: boolean;
  onboardingEngaged: boolean;
  showOnboarding: boolean;
  showTerminalDrawer: boolean;
  activeWorkspace: Workspace | null;
  stageContent: ReactNode;
}

// Renders the main workspace body: Settings, first-launch Onboarding, or the Home/Thread stage with optional vertical terminal drawer.
function ShellWorkspaceBody({
  activeView,
  initialProbing,
  onboardingEngaged,
  showOnboarding,
  showTerminalDrawer,
  activeWorkspace,
  stageContent,
}: ShellWorkspaceBodyProps) {
  const { t } = useTranslation();
  const terminalDrawerSize = useTerminalStore((state) => state.drawerSize);
  const setTerminalDrawerSize = useTerminalStore(
    (state) => state.setDrawerSize,
  );
  const [isDraggingTerminalResize, setIsDraggingTerminalResize] =
    useState(false);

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

  if (activeView === "settings") {
    return <SettingsView />;
  }
  if (initialProbing && !onboardingEngaged) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 pb-12 text-muted-foreground">
        <Spinner className="size-5" />
        <span className="text-ui-control">{t("onboarding.checking")}</span>
      </div>
    );
  }
  if (showOnboarding) {
    return <OnboardingView />;
  }
  if (!showTerminalDrawer) {
    return stageContent;
  }

  return (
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
        minSize={WORKSPACE_LAYOUT_CONSTRAINTS.minStageHeight}
        className="flex min-h-0 min-w-0 flex-col"
      >
        {stageContent}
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
        minSize={WORKSPACE_LAYOUT_CONSTRAINTS.minTerminalHeight}
        maxSize={`${MAX_TERMINAL_DRAWER_SIZE}%`}
        className="flex min-h-0 min-w-0 flex-col"
      >
        <TerminalDrawer
          workspace={activeWorkspace}
          isResizing={isDraggingTerminalResize}
        />
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}

interface ShellHorizontalCanvasProps {
  showRightSidePane: boolean;
  activeWorkspace: Workspace | null;
  gitStatusByPath: ReturnType<typeof useWorkspaceGitSync>["gitStatusByPath"];
  mainSheet: ReactNode;
}

// Renders the floating main sheet optionally paired horizontally beside the sibling WorkspaceSidePane.
function ShellHorizontalCanvas({
  showRightSidePane,
  activeWorkspace,
  gitStatusByPath,
  mainSheet,
}: ShellHorizontalCanvasProps) {
  const { t } = useTranslation();
  const sidePaneSize = useLayoutStore((state) => state.sidePaneSize);
  const setSidePaneSize = useLayoutStore((state) => state.setSidePaneSize);
  const requestCloseFileTab = useUnsavedGuardStore(
    (state) => state.requestCloseTab,
  );

  if (!showRightSidePane) {
    return mainSheet;
  }

  return (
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
        minSize={WORKSPACE_LAYOUT_CONSTRAINTS.minMainWidth}
        className="flex min-h-0 min-w-0"
      >
        {mainSheet}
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
        minSize={WORKSPACE_LAYOUT_CONSTRAINTS.minSidePaneWidth}
        maxSize="65%"
        className="flex min-h-0 min-w-0"
      >
        <DiffWorkerPoolProvider>
          <WorkspaceSidePane
            workspace={activeWorkspace}
            filesSlot={
              <WorkspaceFilesPane
                workspace={activeWorkspace}
                gitStatusByPath={gitStatusByPath}
                onRequestCloseTab={requestCloseFileTab}
              />
            }
            changesSlot={<WorkspaceChangesPane workspace={activeWorkspace} />}
          />
        </DiffWorkerPoolProvider>
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}

// Mounts all shell-level modal hosts alongside the banner-triggered thread delete confirmation dialog.
function ShellGlobalDialogs({
  pendingBannerDelete,
  onInspectDeleteImpact,
  onConfirmBannerDelete,
  onCloseBannerDelete,
}: {
  pendingBannerDelete: Thread | null;
  onInspectDeleteImpact: typeof previewThreadDelete;
  onConfirmBannerDelete: (thread: Thread) => Promise<boolean>;
  onCloseBannerDelete: () => void;
}) {
  return (
    <>
      <AboutDialog />
      <UpdateStatusDialog />
      <DiagnosticBundleDialog />
      <ExitConfirmDialog />
      <UnsavedChangesDialog />
      <ThreadSearchDialog />
      <GitWorkflowHost />
      <ThreadDeleteDialog
        thread={pendingBannerDelete}
        onInspectImpact={onInspectDeleteImpact}
        onConfirmDelete={onConfirmBannerDelete}
        onClose={onCloseBannerDelete}
      />
    </>
  );
}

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

  // Confirms permanent deletion triggered from an archived thread's read-only banner.
  const handleConfirmBannerDelete = useCallback(
    async (thread: Thread): Promise<boolean> => {
      const result = await deleteWorkspaceThread(thread);
      return result !== null;
    },
    [],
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

        <ShellGlobalDialogs
          pendingBannerDelete={pendingBannerDelete}
          onInspectDeleteImpact={previewThreadDelete}
          onConfirmBannerDelete={handleConfirmBannerDelete}
          onCloseBannerDelete={() => setPendingBannerDelete(null)}
        />
      </div>
    </TooltipProvider>
  );
}

export default App;
