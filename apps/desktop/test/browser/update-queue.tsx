import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { OPENTEAM_API_PROTOCOL_VERSION } from "@openteam/contracts/version-compatibility";
import "../../src/renderer/styles.css";

// Real Settings components, isolated native/API fakes. Never downloads or installs a release.
if (window.openteam) throw new Error("Update demo requires an isolated browser window");
localStorage.setItem("openteam:server-url", "https://demo-server.example");
const parameters = new URLSearchParams(location.search);
const desktopOnly = parameters.get("scenario") === "desktop";
if (!parameters.has("resume")) {
  for (const key of Object.keys(localStorage))
    if (key.startsWith("openteam:update-queue:") || key.startsWith("openteam:server-update:"))
      localStorage.removeItem(key);
}
const listeners = new Set<(next: OpenTeamUpdateStatus) => void>();
let desktop: OpenTeamUpdateStatus = {
  currentVersion: "0.0.18",
  latestVersion: "0.0.19",
  status: "available",
  progress: null,
  message: null,
  failureKind: null,
  track: "stable",
  downloadUrl: "https://example.invalid/demo",
};
let server = {
  currentVersion: desktopOnly ? "0.0.19" : "0.0.18",
  targetVersion: null as string | null,
  updaterAvailable: true,
  status: "ready",
  phase: null as string | null,
  message: "Updates this connected server",
  jobId: null as string | null,
  safeToCloseDesktop: false,
};
const demo = {
  busy: false,
  offline: false,
  hangDownload: false,
  clockOffset: 0,
  downloads: 0,
  downloadTargets: [] as Array<string | null>,
  installs: 0,
  posts: [] as string[],
  holdBusy: false,
  busyHeld: false,
  releaseBusy: () => {},
  signIn: async (_account: string) => {},
  signOut: async () => {},
  events: [] as string[],
  emit(next: Partial<OpenTeamUpdateStatus>) {
    desktop = { ...desktop, ...next };
    for (const listener of listeners) listener(desktop);
  },
  server(next: Partial<typeof server>) {
    server = { ...server, ...next };
    window.dispatchEvent(new Event("focus"));
  },
  state: () => ({ desktop, server }),
};
if (parameters.get("resume") === "accepted")
  server = { ...server, status: "updating", targetVersion: "0.0.19", phase: "verifying", jobId: "accepted-job" };
(window as unknown as { updateDemo: typeof demo }).updateDemo = demo;
const realNow = Date.now;
Date.now = () => realNow() + demo.clockOffset;
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    location.href
  );
  if (demo.offline) throw new Error("Server restarting");
  if (url.pathname === "/api/auth/config") return Response.json({ mode: "required" });
  if (url.pathname === "/api/auth/login") {
    const { username } = JSON.parse(String(init?.body));
    return Response.json({ user: { id: username, username, name: username, email: `${username}@example.invalid`, image: null } },
      { headers: { "set-auth-token": `synthetic-${username}` } });
  }
  if (url.pathname === "/api/auth/get-session") {
    const account = new Headers(init?.headers).get("authorization")?.slice("Bearer synthetic-".length) ?? "A";
    return Response.json({ session: { id: account }, user: { id: account, username: account, name: account, email: `${account}@example.invalid`, image: null } });
  }
  if (url.pathname === "/api/auth/sign-out") return new Response(null, { status: 204 });
  if (url.pathname === "/api/v0/system/version")
    return Response.json({
      releaseVersion: server.currentVersion,
      apiProtocolVersion: OPENTEAM_API_PROTOCOL_VERSION,
    });
  if (url.pathname === "/api/v0/system/busy-bots") {
    if (demo.holdBusy) {
      demo.holdBusy = false;
      demo.busyHeld = true;
      await new Promise<void>((resolve) => { demo.releaseBusy = resolve; });
    }
    return Response.json({
      bots: demo.busy ? [{ botId: "scout", name: "Scout", runIds: ["demo"] }] : [],
    });
  }
  if (url.pathname === "/api/v0/system/update") {
    if (init?.method === "POST") {
      const { targetVersion } = JSON.parse(String(init.body));
      demo.posts.push(targetVersion);
      demo.events.push("server-start");
      demo.server({
        targetVersion,
        status: "updating",
        phase: "checking",
        message: "Checking the signed release…",
        jobId: "demo-job",
        safeToCloseDesktop: true,
      });
    }
    return Response.json(server);
  }
  throw new Error(`Network disabled in demo: ${url.pathname}`);
};
window.openteam = {
  versions: { app: "0.0.18" },
  updates: {
    status: async () => desktop,
    check: async () => {
      if (desktop.status === "error") demo.emit({ status: "available", message: null });
      return desktop;
    },
    onClientProgress(listener: (next: OpenTeamUpdateStatus) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async openDownload(expectedVersion?: string) {
      if (expectedVersion && expectedVersion !== desktop.latestVersion)
        throw new Error("The desktop release changed");
      demo.downloadTargets.push(expectedVersion ?? null);
      demo.downloads++;
      demo.events.push("desktop-download");
      demo.emit({ status: "downloading", progress: 0, message: "Starting desktop download…" });
      if (demo.hangDownload) return new Promise<void>(() => {});
      if (desktopOnly)
        demo.emit({ status: "downloaded", progress: 100, message: "Desktop is ready. Restart when you’re ready." });
    },
    async installClient() {
      demo.installs++;
      demo.events.push("desktop-restart");
      demo.emit({ status: "installing" });
    },
  },
} as unknown as NonNullable<Window["openteam"]>;
const [{ default: UpdatesSettings }, { DesktopUpdateDialog }] = await Promise.all([
  import("../../src/renderer/components/openteam/settings/updates"),
  import("../../src/renderer/components/openteam/desktop-update-dialog"),
]);
const auth = await import("../../src/renderer/client/auth");
demo.signIn = async (account) => { await auth.signIn(account, "synthetic-test-password"); };
demo.signOut = auth.signOut;
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DesktopUpdateDialog />
    <main className="mx-auto max-w-5xl p-6">
      <UpdatesSettings />
    </main>
  </StrictMode>
);
window.fixture = { ready: true };
