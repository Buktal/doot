import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { installDevPreviewBridge } from "./agent/previewBridge";
import { reportUiFailure, watchUiFailures } from "./agent/startup";
import "./lib/i18n";
// Local variable fonts for UI body, monospace code, and brand wordmark; Chinese falls back to system fonts.
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/source-serif-4";
import "katex/dist/katex.min.css";

// Shared query client for request/response runtime queries (provider discovery and probing).
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

if (import.meta.env.DEV) {
  installDevPreviewBridge();
}
watchUiFailures();
const root = document.getElementById("root");
if (root) {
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
} else {
  reportUiFailure("render");
}
