import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
// Local variable fonts for body and monospace text; Chinese glyphs fall back to the system font stack.
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
