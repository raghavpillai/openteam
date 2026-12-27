import { readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RESTORE_TABS_MARKER, SESSION_DIRECTORIES } from "../browser/profile-authority";
import { CdpConnection } from "../browser/cdp-connection";

/** The agent's tabs as its browser connection knew them: view ID and last URL, in tab order. */
export interface SavedTabLease {
  views: Array<[string, string]>;
  selected: string | null;
  nextId: number;
}

/** The agent's view of a browser's tabs at the idle close: its lease, and each tab's committed URL by target ID. */
export interface AgentTabs {
  lease: SavedTabLease;
  committed: ReadonlyMap<string, string>;
}

/** Written when the idle sweep closes a bot's browser: whose tabs they were, and their pages. */
export interface RestoreMarker {
  botId: string;
  tabs: string[];
  /** So an agent connecting after a computer restart still finds its tabs under the same IDs. */
  lease?: SavedTabLease;
}

const PAGE_URL = /^(https?|file):/;

/**
 * The browser's open web pages, in DevTools order: each tab's committed page, not a navigation
 * still loading (reopening that would send its request again). Empty when the browser doesn't answer.
 * `committed` is the agent's own record of tabs' committed URLs, by target ID.
 */
export async function openTabs(debugPort: number, committed: ReadonlyMap<string, string> = new Map(), timeoutMs = 2_000): Promise<string[]> {
  let targets: Array<{ id?: string; type?: string; url?: string; webSocketDebuggerUrl?: string }>;
  try {
    targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(timeoutMs) })).json() as typeof targets;
  } catch {
    return [];
  }
  // Pages are asked in parallel, each bounded (1 s to connect, 2 s to answer).
  const urls = await Promise.all(targets.map(async (target) => {
    if (target.type !== "page" || typeof target.url !== "string") return null;
    let url = target.url;
    if (target.webSocketDebuggerUrl) {
      const cdp = await CdpConnection.connect(target.webSocketDebuggerUrl, 1_000).catch(() => null);
      try {
        // The document the tab shows, not a navigation still pending (new or back/forward). A page
        // stuck in a script or a dialog falls back to its last committed history entry.
        const shown = await Promise.race([
          cdp?.call<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression: "location.href", returnByValue: true })
            .then((reply) => typeof reply.result?.value === "string" ? reply.result.value : undefined, () => undefined),
          new Promise<undefined>((resolve) => setTimeout(resolve, 2_000)),
        ]);
        const history = shown || (target.id && committed.has(target.id)) ? undefined : await cdp?.call<{ currentIndex: number; entries: Array<{ url: string }> }>("Page.getNavigationHistory").catch(() => undefined);
        // Otherwise the agent's record of the page, which changes only when a navigation commits. Else,
        // while a back or forward navigation is pending, the current history entry is its target and
        // DevTools still lists the page that shows; a new navigation's URL is listed but not in history.
        const known = target.id ? committed.get(target.id) : undefined;
        const fromHistory = history && (history.entries.some((entry) => entry.url === url) ? url : history.entries[history.currentIndex]?.url);
        url = shown ?? known ?? fromHistory ?? url;
      } catch { /* a page that doesn't answer keeps its listed URL */ } finally { cdp?.close(); }
    }
    return PAGE_URL.test(url) ? url : null;
  }));
  return urls.filter((url): url is string => url !== null);
}

export async function writeRestoreMarker(profileDirectory: string, marker: RestoreMarker): Promise<void> {
  const path = join(profileDirectory, RESTORE_TABS_MARKER);
  // A new file only ("wx" never follows a link a bot left there).
  await rm(path, { force: true });
  await writeFile(path, `${JSON.stringify(marker)}\n`, { flag: "wx" });
}

/**
 * Record the profile's last exit as clean before a browser starts in it. A profile marked as
 * crashed (a browser killed hard, or the shared profile copy taken from one) makes Chromium save no
 * session at all, so its tabs could never be reopened; the crash prompt is hidden anyway.
 */
export function markCleanExit(profileDirectory: string): void {
  const path = join(profileDirectory, "Default", "Preferences");
  let preferences: Record<string, unknown>;
  try {
    preferences = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return;
  }
  const profile = (preferences.profile && typeof preferences.profile === "object" ? preferences.profile : {}) as Record<string, unknown>;
  if (profile.exit_type === "Normal" && profile.exited_cleanly === true) return;
  preferences.profile = { ...profile, exit_type: "Normal", exited_cleanly: true };
  try { writeFileSync(path, JSON.stringify(preferences), { mode: 0o660 }); } catch { /* best effort */ }
}

/** The marker in a profile, or null when there is none or it is unreadable. */
export function readRestoreMarker(profileDirectory: string): RestoreMarker | null {
  try {
    const value = JSON.parse(readFileSync(join(profileDirectory, RESTORE_TABS_MARKER), "utf8")) as Partial<RestoreMarker>;
    if (typeof value.botId !== "string" || !Array.isArray(value.tabs)) return null;
    const marker: RestoreMarker = { botId: value.botId, tabs: value.tabs.filter((tab): tab is string => typeof tab === "string") };
    const lease = value.lease;
    if (lease && Array.isArray(lease.views) && Number.isInteger(lease.nextId) && (lease.selected === null || typeof lease.selected === "string") &&
      lease.views.every((view) => Array.isArray(view) && view.length === 2 && view.every((part) => typeof part === "string")))
      marker.lease = { views: lease.views, selected: lease.selected, nextId: lease.nextId };
    return marker;
  } catch {
    return null;
  }
}

const samePage = (a: string, b: string) => {
  try {
    const left = new URL(a), right = new URL(b);
    return left.origin === right.origin && left.pathname === right.pathname;
  } catch {
    return a === b;
  }
};

/**
 * A launch that doesn't restore removes the profile's old session files, so a later restore can
 * only bring back what this browser saved (a profile folder passes to a new bot when one is
 * archived, and the shared profile snapshot carries other bots' sessions). Recently closed tabs
 * (Tabs_ files) stay. Skipped while a browser holds the profile.
 */
export function clearOldSessions(profileDirectory: string): void {
  if (profileInUse(profileDirectory)) return;
  for (const directory of SESSION_DIRECTORIES) {
    const sessions = join(profileDirectory, directory);
    try {
      for (const name of readdirSync(sessions)) if (name.startsWith("Session_")) rmSync(join(sessions, name), { force: true });
    } catch { /* no sessions yet */ }
  }
}

/** Whether the profile holds a saved session Chromium could reopen. */
export function hasSavedSession(profileDirectory: string): boolean {
  return SESSION_DIRECTORIES.some((directory) => {
    try { return readdirSync(join(profileDirectory, directory)).some((name) => name.startsWith("Session_")); } catch { return false; }
  });
}

export const processAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

/**
 * The live Chromium on this computer that holds the profile, when its SingletonLock names one
 * started on that profile; null otherwise. The lock sits in a folder bots can write, so the
 * process's own command line has to agree.
 */
export function profileBrowserPid(profileDirectory: string): number | null {
  let lock: string;
  try { lock = readlinkSync(join(profileDirectory, "SingletonLock")); } catch { return null; }
  const pid = Number(lock.slice(lock.lastIndexOf("-") + 1));
  if (!Number.isInteger(pid) || pid <= 1 || lock.slice(0, lock.lastIndexOf("-")) !== hostname() || !processAlive(pid)) return null;
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(`--user-data-dir=${profileDirectory}`) ? pid : null;
  } catch {
    return null;
  }
}

/** Whether a live Chromium holds the profile: its SingletonLock ("<host>-<pid>") names a running process. */
function profileInUse(profileDirectory: string): boolean {
  let lock: string;
  try { lock = readlinkSync(join(profileDirectory, "SingletonLock")); } catch { return false; }
  const pid = Number(lock.slice(lock.lastIndexOf("-") + 1));
  // Chromium leaves the lock behind when it exits on SIGTERM; only a live owner counts.
  if (!Number.isInteger(pid) || pid <= 0 || lock.slice(0, lock.lastIndexOf("-")) !== hostname()) return true;
  return processAlive(pid);
}

/**
 * After a relaunch with --restore-last-session, make sure the bot got its own tabs back. Chromium
 * restores whatever session file is newest in the profile, which can be stale (a profile folder
 * passes to a new bot when one is archived, and Chromium does not always save a session before it
 * exits). If none of the recorded pages came back, open them and close what was restored instead.
 */
export async function ensureRestoredTabs(debugPort: number, expected: readonly string[], timeoutMs = 15_000, restoring = true): Promise<"restored" | "reopened" | "nothing"> {
  if (!expected.length) return "nothing";
  const base = `http://127.0.0.1:${debugPort}`;
  // A launch without a saved session to restore only needs DevTools to answer before reopening.
  const deadline = Date.now() + (restoring ? timeoutMs : 0);
  let pages: Array<{ id: string; url: string }> = [];
  // Restored tabs appear shortly after DevTools does; a blank window gets the whole deadline to fill.
  for (let first = true; first || Date.now() < deadline; first = false) {
    try {
      const targets = await (await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(1_000) })).json() as Array<{ id: string; type: string; url: string }>;
      pages = targets.filter((target) => target.type === "page");
      if (pages.some((page) => expected.some((url) => samePage(page.url, url)))) {
        // Chromium reopened the bot's session; open any recorded tab it left out.
        const missing = expected.filter((url) => !pages.some((page) => samePage(page.url, url)));
        for (const url of missing)
          await fetch(`${base}/json/new?${encodeURIComponent(url)}`, { method: "PUT", signal: AbortSignal.timeout(2_000) }).catch(() => undefined);
        return "restored";
      }
      if (pages.some((page) => PAGE_URL.test(page.url))) break;
    } catch { /* still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  // DevTools unescapes the query into the page URL.
  const opened = new Set<string>();
  for (const url of expected) {
    const created = await (await fetch(`${base}/json/new?${encodeURIComponent(url)}`, { method: "PUT", signal: AbortSignal.timeout(2_000) }))
      .json().catch(() => ({})) as { id?: string };
    if (created.id) opened.add(created.id);
  }
  // Close the stale or blank pages seen above, and blank pages that appeared since (a new-tab page
  // Chromium adds). A web page that appeared since may be a late restore, so it stays.
  const current = await (await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(2_000) })).json()
    .catch(() => []) as Array<{ id: string; type?: string; url?: string }>;
  const leftovers = new Set([...pages.map((page) => page.id),
    ...current.filter((target) => target.type === "page" && !PAGE_URL.test(target.url ?? "")).map((page) => page.id)]);
  for (const id of leftovers)
    if (!opened.has(id)) await fetch(`${base}/json/close/${id}`, { signal: AbortSignal.timeout(2_000) }).catch(() => undefined);
  return "reopened";
}
