import { StrictMode, useEffect, useState, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import { AuthGate } from "./components/openteam/auth-gate";
import { DesktopUpdateDialog } from "./components/openteam/desktop-update-dialog";
import { FirstRunShell, isFirstRun } from "./components/openteam/first-run-shell";
import { WorkspaceSkeleton } from "./components/openteam/workspace-skeleton";
import { installPerformanceMonitoring } from "./lib/performance";
import { initializeTheme } from "./lib/theme";
import { installWindowVisibility } from "./lib/window-visibility";
import { WORKSPACE_OPEN_KEY } from "./lib/workspace-open";
import { WindowResourceActivity } from "./hooks/resource-activity";
import "./styles.css";

// The signed-out window needs authentication UI, not the transcript, sidebar,
// drag-and-drop engine and workspace state. Load the workspace after auth, except
// when the window last closed on the workspace: this launch almost always opens it
// again, so its code loads while the server confirms the sign-in. Signing out
// unmounts the workspace and clears the mark.
const loadWorkspace = () => import("./App");
if (localStorage.getItem(WORKSPACE_OPEN_KEY)) void loadWorkspace().catch(() => undefined);

function Workspace() {
  const [loaded, setLoaded] = useState<{ component: ComponentType } | { error: unknown }>();
  useEffect(() => {
    let active = true;
    // Commit as soon as the module resolves. Suspense retries can deliberately
    // retain a just-shown fallback for 300 ms, delaying the workspace bootstrap.
    let stopScreenBot: (() => void) | undefined;
    void loadWorkspace().then(
      ({ default: component }) => { if (active) setLoaded({ component }); },
      (error: unknown) => { if (active) setLoaded({ error }); }
    );
    // ScreenBot (the floating screenshot composer) send through this signed-in window.
    if (window.openteam?.screenbot) {
      void import("./lib/screenbot-bridge").then(({ startScreenBotBridge }) => {
        if (active) stopScreenBot = startScreenBotBridge();
      });
    }
    localStorage.setItem(WORKSPACE_OPEN_KEY, "1");
    return () => {
      active = false;
      stopScreenBot?.();
      localStorage.removeItem(WORKSPACE_OPEN_KEY);
    };
  }, []);
  if (loaded && "error" in loaded) throw loaded.error;
  // A first run keeps setup's empty frame up while the workspace loads (first-run-shell.tsx).
  if (!loaded && isFirstRun()) return <FirstRunShell serverCheck />;
  if (!loaded) return <WorkspaceSkeleton />;
  const App = loaded.component;
  return <App />;
}

installPerformanceMonitoring();
initializeTheme();
const disposeVisibility = installWindowVisibility();
if (import.meta.hot) import.meta.hot.dispose(disposeVisibility);

const root = document.getElementById("root");
if (!root) throw new Error("OpenTeam renderer root is missing");

createRoot(root).render(
  <StrictMode>
    {/* App sets --toast-inset-right so toasts stay clear of the open details panel. */}
    <Toaster
      closeButton
      offset={{ right: "calc(var(--toast-inset-right, 0px) + 24px)" }}
      position="bottom-right"
      richColors
      theme="system"
    />
    <DesktopUpdateDialog />
    <AuthGate>
      <WindowResourceActivity>
        <Workspace />
      </WindowResourceActivity>
    </AuthGate>
  </StrictMode>
);
