import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { reportUiFailure, watchUiFailures } from "./agent/startup";
import "./lib/i18n";
// Local variable fonts for UI body, monospace code, and brand wordmark; Chinese falls back to system fonts.
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/source-serif-4";

watchUiFailures();
const root = document.getElementById("root");
if (root) {
  ReactDOM.createRoot(root, {
    onCaughtError: () => reportUiFailure("recoverable"),
    onRecoverableError: () => reportUiFailure("recoverable"),
    onUncaughtError: () => reportUiFailure("render"),
  }).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
} else {
  reportUiFailure("render");
}
