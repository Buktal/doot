import "./App.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { isDesktopHost } from "./agent/desktop";
import { reportUiFailure, watchUiFailures } from "./agent/startup";
import { DesktopHostRequiredNotice } from "./features/shell/DesktopHostRequiredNotice";
import "./lib/i18n";
// Local variable fonts for UI body, monospace code, and brand wordmark; Chinese falls back to system fonts.
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/source-serif-4";
import "katex/dist/katex.min.css";

const root = document.getElementById("root");
if (!root) {
  reportUiFailure("render");
} else if (!isDesktopHost()) {
  // Outside the Tauri desktop WebView, render a calm desktop-only notice without mounting the workbench or invoking IPC.
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <DesktopHostRequiredNotice />
    </React.StrictMode>,
  );
} else {
  // Shared query client for request/response runtime queries (provider discovery and probing).
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
      },
    },
  });

  watchUiFailures();
  ReactDOM.createRoot(root, {
    onCaughtError: () => reportUiFailure("recoverable"),
    onRecoverableError: () => reportUiFailure("recoverable"),
    onUncaughtError: () => reportUiFailure("render"),
  }).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </React.StrictMode>,
  );
}
