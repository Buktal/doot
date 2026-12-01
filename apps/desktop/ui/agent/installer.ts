/**
 * Built-in provider one-click install and in-place upgrade entry points bound to `desktopTransport`.
 * The runtime event guards are re-exported from `./eventGuards` so installer consumers keep a single import surface.
 */
import { desktopTransport } from "./desktop";
import {
  isManualUpdateGuidance,
  isProviderInstallProgressEvent,
  isTerminalInstallStage,
} from "./eventGuards";

export {
  isManualUpdateGuidance,
  isProviderInstallProgressEvent,
  isTerminalInstallStage,
};

export const {
  inspectProviderInstallPlan,
  startProviderInstall,
  startProviderUpgrade,
  cancelProviderInstall,
  getProviderInstallStatus,
  subscribeProviderInstallProgress,
} = desktopTransport;
