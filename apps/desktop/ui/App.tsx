/**
 * Desktop app root shell. Keeps the theme entry (App.css) wired into the
 * render tree and holds the top-level layout slot for production screens.
 */
import "./App.css";
import { useEffect } from "react";
import { notifyMainWindowReady } from "./agent/startup";

// Root component mounting the app; production screens will fill this shell.
function App() {
  useEffect(notifyMainWindowReady, []);
  return <main className="app-root" />;
}

export default App;
