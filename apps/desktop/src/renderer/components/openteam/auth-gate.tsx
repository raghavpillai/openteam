import type { ReactNode } from "react";
import { lazy, Suspense, useEffect, useState } from "react";
import { forceLogOut, refreshAuthSession } from "../../client/auth";
import { useAuthSession } from "../../hooks/use-auth-session";
import { WORKSPACE_OPEN_KEY } from "../../lib/workspace-open";
import { LoadingOrb } from "../ui/loading-orb";
import { FirstRunShell, isFirstRun } from "./first-run-shell";
import { WorkspaceSkeleton } from "./workspace-skeleton";

// Sign-in screens load only when someone is signed out, keeping them out of every launch.
const SignInFlow = lazy(() => import("./sign-in-flow"));

function Checking({ signedIn = false }: { signedIn?: boolean }) {
  // A first run shows setup's frame, so what comes next fades in on a frame that is already
  // there: the server check when someone is signed in, otherwise the sign-in screens.
  // A returning launch that was signed in last time shows the workspace's frame, which the
  // workspace then fills in place; anyone else gets the plain spinner.
  if (isFirstRun()) return <FirstRunShell serverCheck={signedIn} />;
  if (signedIn) return <WorkspaceSkeleton />;
  return (
    <main
      aria-live="polite"
      className="grid h-screen place-items-center bg-background text-muted-foreground"
      role="status"
    >
      <div className="electron-window-drag-strip" />
      <LoadingOrb label="Checking session" size={20} />
    </main>
  );
}

export function AuthGate({ children }: { children: ReactNode }) {
  const auth = useAuthSession();
  // Once shown, the sign-in screens stay mounted while a new session is being verified.
  const [signingIn, setSigningIn] = useState(false);

  useEffect(() => {
    const unsubscribe = window.openteam?.onMenuAction?.((action) => {
      if (action === "force-logout") forceLogOut();
    });
    void refreshAuthSession();
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (auth.status !== "signed-out") return;
    setSigningIn(true);
    // The workspace didn't open this launch (its unmount clears the mark otherwise), so
    // the next signed-out launch shouldn't load the workspace code early.
    localStorage.removeItem(WORKSPACE_OPEN_KEY);
  }, [auth.status]);

  if (auth.status === "authenticated") return children;
  if (!signingIn) return <Checking signedIn={Boolean(auth.user)} />;
  return (
    <Suspense fallback={<Checking />}>
      <SignInFlow auth={auth} />
    </Suspense>
  );
}
