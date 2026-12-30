import { CLIENT_CAPABILITIES } from "@openteam/contracts/capabilities";
import { emptySidebarPreferences } from "@openteam/contracts/client-preferences";
import { OPENTEAM_API_PROTOCOL_VERSION } from "@openteam/contracts/version-compatibility";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { mobileFixture } from "../../../ios/scripts/fixtures/snapshot";
import { api, openTeamClient } from "../../src/renderer/client/openteam-api";
import { setToastInset } from "../../src/renderer/lib/toast-inset";
import { installWindowVisibility } from "../../src/renderer/lib/window-visibility";
import "../../src/renderer/styles.css";

// The whole signed-in app with an incompatible server. Updates, the server and the clipboard are
// synthetic: nothing is downloaded, installed or updated.
if (window.openteam) throw new Error("Synthetic fixture requires an isolated window");
const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "light";
const theme = document.documentElement.dataset.theme;
localStorage.setItem("openteam:theme", theme);

type Listener = (status: OpenTeamUpdateStatus) => void;
const listeners = new Set<Listener>();
const app = params.get("app") ?? "0.0.22";
let desktop: OpenTeamUpdateStatus = {
  currentVersion: app, latestVersion: "0.1.0", status: "available", progress: null,
  message: null, failureKind: null, track: "stable", downloadUrl: "https://example.invalid",
};
let server = {
  serverUrl: "https://openteam.example", currentVersion: params.get("server") ?? "0.1.0",
  targetVersion: null, updaterAvailable: !params.has("manual"), status: "ready", phase: null as string | null,
  message: null as string | null, manualCommand: "openteam update", jobId: null, safeToCloseDesktop: false,
};
const emit = (next: Partial<OpenTeamUpdateStatus>) => {
  desktop = { ...desktop, ...next };
  for (const listener of listeners) listener(desktop);
};
const fixture = {
  ready: false,
  checks: 0, downloads: 0, installs: 0, serverUpdates: [] as string[], polls: 0,
  copied: [] as string[], checkDelay: 0,
  failDownload: null as string | null, failServer: null as string | null,
  /** Builds that can't install their own updates open a page and stay "available". */
  browserDownload: false,
  emit, toast, setToastInset,
  server(next: Partial<typeof server>) {
    server = { ...server, ...next };
    window.dispatchEvent(new Event("focus"));
  },
  inference(value: "ready" | "missing") {
    inference = value;
    window.dispatchEvent(new Event("openteam:runtime-refresh"));
  },
};
let inference = params.has("no-model") ? "missing" : "ready";
let windowActive: (active: boolean) => void = () => {};
Object.assign(window, { fixture, setWindowActive: (active: boolean) => windowActive(active) });
let focused = true;
windowActive = (active) => {
  focused = active;
  window.dispatchEvent(new Event(active ? "focus" : "blur"));
};
Object.defineProperty(document, "hidden", { configurable: true, value: false });
Object.defineProperty(document, "hasFocus", { configurable: true, value: () => focused });
Object.defineProperty(navigator, "clipboard", {
  value: { writeText: async (value: string) => { fixture.copied.push(value); } },
});
Object.assign(window, {
  openteam: {
    versions: { app },
    onNotificationClick: () => () => {},
    notifications: { setVisibleChannel: () => {}, sync: () => {} },
    updates: {
      status: async () => desktop,
      check: async () => {
        fixture.checks++;
        await new Promise((resolve) => setTimeout(resolve, fixture.checkDelay));
        if (desktop.status === "error" || desktop.status === "idle") emit({ status: "available", message: null });
        return desktop;
      },
      onClientProgress(listener: Listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async openDownload() {
        fixture.downloads++;
        if (fixture.browserDownload) return;
        emit({ status: "downloading", progress: 0 });
        // Like the real updater: this settles only once the download has finished or failed.
        await new Promise<void>((resolve, reject) => {
          const listen: Listener = (next) => {
            if (next.status === "downloading") return;
            listeners.delete(listen);
            if (next.status === "error") reject(new Error(`Error invoking remote method 'openteam:updates:open-download': Error: ${next.message}`));
            else setTimeout(resolve, 500);
          };
          listeners.add(listen);
        });
      },
      async installClient() { fixture.installs++; emit({ status: "installing" }); },
    },
    auth: {},
    computer: { get: async () => null },
    tailscale: { request: async () => ({ canManage: true, status: null, message: null }) },
  },
});

const channel = mobileFixture.channels[0]!;
localStorage.setItem("openteam:selected-channel", channel.id);
window.fetch = async () => Response.json({});
openTeamClient.listenForEvents = async (_after, handlers, signal) => {
  handlers.onOpen?.();
  await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
};
const runtime = () => ({ ...mobileFixture.runtime, inference });
const messages = ["The comparison is underway, starting with off-peak two-night dates.", "I’ll prioritize refundable rates and include taxes and mandatory fees."].map((content, index) => ({
  id: `m${index}`, sequence: String(10 + index), channelId: channel.id, sender: "assistant",
  senderBotId: mobileFixture.bots[0]!.id, sourceRunId: null, metadata: {}, content,
  createdAt: `2026-12-09T13:00:0${index}.000Z`,
}));
Object.assign(api, {
  bootstrap: async () => ({ ...mobileFixture, runtime: runtime(), cursor: "1", capabilities: CLIENT_CAPABILITIES, latestMessages: messages, activeRuns: [] }),
  runtime: async () => ({ runtime: runtime() }),
  rootSettings: async () => ({ valid: true, settings: { sidebarPreferences: emptySidebarPreferences() } }),
  activeAgent: async () => ({ activeAgentId: null }),
  setActiveAgent: async () => ({}),
  updateUserTimeZone: async () => ({}),
  pluginComposer: async () => ({ items: [] }),
  plugins: async () => [],
  routines: async () => [],
  routineExecutions: async () => [],
  search: async (query: string) => ({ query, results: [] }),
  systemVersion: async () => ({
    releaseVersion: server.currentVersion, apiProtocolVersion: OPENTEAM_API_PROTOCOL_VERSION,
  }),
  serverUpdateStatus: async () => { fixture.polls++; return { ...server }; },
  updateServer: async (version: string) => {
    fixture.serverUpdates.push(version);
    if (fixture.failServer) throw new Error(fixture.failServer);
    return (server = { ...server, status: "updating", phase: "pulling", safeToCloseDesktop: true });
  },
  channelState: async (id: string) => ({
    channelId: id, revision: "1", channelRounds: [], runs: [], runItems: [], subagents: [],
    truncated: { runs: false, runItems: false, subagents: false, channelRounds: false },
  }),
  channelHistory: async (id: string) => ({
    channelId: id, revision: "1", messages: id === channel.id ? messages : [],
    threadContext: [], threadContextTruncated: false, hasMore: false, beforeSequence: null,
  }),
});

installWindowVisibility();
// Imported late: the renderer reads window.openteam while its modules load.
const [{ default: App }, { DesktopUpdateDialog }, { AppToaster }] = await Promise.all([
  import("../../src/renderer/App"),
  import("../../src/renderer/components/openteam/desktop-update-dialog"),
  import("../../src/renderer/components/ui/app-toaster"),
]);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppToaster />
    <DesktopUpdateDialog />
    <App />
  </StrictMode>
);
fixture.ready = true;
