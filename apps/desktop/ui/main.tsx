import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { reportUiFailure, watchUiFailures } from "./agent/startup";
// Local variable fonts for body and monospace text; Chinese glyphs fall back to the system font stack.
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";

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
