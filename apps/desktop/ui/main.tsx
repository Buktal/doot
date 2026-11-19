import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
// 本地可变字体：正文与等宽，中文回退系统字体栈
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
