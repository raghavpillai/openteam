import type { ChildProcess } from "node:child_process";
import type { SavedTabLease } from "./restore-tabs";

type ScreenState = "starting" | "ready" | "failed";

export interface ScreenSession {
  width?:number;
  height?:number;
  botId: string;
  cwd: string;
  slot: number;
  display: number;
  rfbPort: number;
  viewerPort: number;
  viewerPassword: string;
  browserDebugPort: number;
  profileDirectory: string;
  runtimeDirectory: string;
  state: ScreenState;
  error: string | null;
  controlPending?: boolean;
  controlSession?: { id: string; generation: number } | null;
  humanTakeoverUntil: number;
  /** Last time the user operated the computer; the lease lapses after HUMAN_IDLE_RELEASE_MS without it. */
  humanActiveAt: number;
  agentInputPaused: boolean;
  destroyed: boolean;
  stopping: boolean;
  processes: ChildProcess[];
  browserProcess: ChildProcess | null;
  startPromise: Promise<void> | null;
  lastHealthCheckAt: number;
  healthCheckPromise: Promise<boolean> | null;
  /** x11vnc and its noVNC proxy. Started when someone opens the screen; bots never use them. */
  viewerProcesses?: ChildProcess[];
  viewerStartPromise?: Promise<void> | null;
  /** Last agent or human use of this desktop or its browser; idle ones are closed to free memory. */
  lastUsedAt?: number;
  /** The desktop's own processes (X server, window manager, panel, settings, D-Bus), not apps opened on it. */
  coreProcesses?: ChildProcess[];
  /** Resolves once the last launched browser's window is on screen; agent desktop input waits for it. */
  browserWindow?: Promise<void>;
  /** After a relaunch that reopens tabs: confirms the bot got its own tabs back. */
  restoreCheck?: Promise<void>;
  /** The agent's tab IDs saved at the idle close, for a connection that starts without them. */
  savedTabLease?: SavedTabLease;
  /** Box-writable copies of the image's browser extensions (ad and tracker blocking), loaded at every launch. */
  browserExtensions?: string[];
  /** An idle close stopping this desktop; ensure() waits for it before starting a fresh one. */
  closing?: Promise<void>;
}

export interface ScreenStatus {
  botId: string;
  state: ScreenState;
  width: number;
  height: number;
  display: number;
  viewerPort: number;
  viewerPassword: string;
  controlPending?: boolean;
  controlSession?: { id: string; generation: number } | null;
  humanTakeover: boolean;
  agentInputPaused: boolean;
  apps: Array<"chromium" | "thunar" | "terminal">;
  browserProfileScope: "computer";
  browserSessionScope: "computer";
  browserSessionMechanism: "shared-profiles";
  browserStateCoverage: Array<
    | "cookies"
    | "local-storage"
    | "indexed-db"
    | "service-workers"
    | "cache-storage"
    | "extensions"
    | "saved-passwords"
    | "client-certificates"
    | "settings"
    | "bookmarks"
    | "history"
  >;
  browserTargetRouting: "bot-owned-tabs";
  error: string | null;
}
