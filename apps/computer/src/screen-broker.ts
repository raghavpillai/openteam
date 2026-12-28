import { ComputerControlStore, type ComputerControl } from "./screen/control-store";
import { desktopMemoryGroup, desktopProcessIds, removeDesktopMemory } from "./desktop-memory";
import { type ChildProcess } from "node:child_process";
import { closeSync, openSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import type { Readable } from "node:stream";
import { managedBrowserNetworkArguments } from "./browser-network";
import { randomBytes } from "node:crypto";
import { chmod, chown, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ComputerUseActionInput, ScreenActionInput, ScreenClipboardInput, ScreenClipboardView } from "@openteam/contracts";
import { performClipboardOperation } from "./screen/clipboard";
import { spawnAgentProcess as spawn, agentProcessIdentity, AGENT_SEARCH_PATHS, assignAgentOwnership } from "./agent-process";
import { clearStoppedBrowserCaches } from "./browser/cache-maintenance";
import { BrowserBroker } from "./browser/broker";
import { BrowserProfileAuthority, RESTORE_TABS_MARKER } from "./browser/profile-authority";
import { computerMemoryShare, EMERGENCY_AT, memoryShare, noteFrontTabs, refreshUnloadedTabs, TAB_UNLOAD_FEATURE, UNLOAD_AT, unloadTabs } from "./screen/tab-unload";
import { unloadedTabIds } from "./browser/unloaded-tabs";
import { clearOldSessions, ensureRestoredTabs, hasSavedSession, markCleanExit, openTabs, processAlive, profileBrowserPid, readRestoreMarker, writeRestoreMarker, type AgentTabs, type SavedTabLease } from "./screen/restore-tabs";
import { prepareDownloadPreferences } from "./browser/download-preferences";
import { prepareOfficeProfile } from "./screen/office-profile";
import { prepareBrowserExtensions } from "./screen/browser-extensions";
import { performComputerUseAction, performComputerUseBatch } from "./screen/actions";
import {
  environment,
  exists,
  failSession,
  processHasExited,
  refreshSessionHealth,
  removeProcess,
  run,
  stopProcesses,
  tcpPortAccepts,
  viewerHttpResponds,
  stopViewer,
  viewerRunning,
  waitForProcessExit,
} from "./screen/processes";
import type { ScreenSession, ScreenStatus } from "./screen/types";
import { activeFrameViewers, streamScreenFrames } from "./screen/frame-stream";
import { downloadOpen, drivenBy, establishedSockets, ownedByDesktop, processTree, receivedRecently, tcpClientsConnected } from "./screen/idle";
import { captureDesktop } from "./screen/capture";

const WIDTH = 1280;

const HEIGHT = 800;

const MAX_SCREENS = 100;

const DISPLAY_BASE = 100;

const RFB_PORT_BASE = 5900;

const VIEWER_PORT_BASE = 6200;

const BROWSER_DEBUG_PORT_BASE = 9300;

const TAKEOVER_TTL_MS = 45_000;
/** A held lease with no user operation for this long is released so the bot can work again. */
const HUMAN_IDLE_RELEASE_MS = 5 * 60_000;

/**
 * The user holds the input lease while heartbeats keep it alive and they operated the computer
 * within HUMAN_IDLE_RELEASE_MS. Heartbeats alone never keep a forgotten viewer in control.
 */
const humanHoldsLease = (session: Pick<ScreenSession, "humanTakeoverUntil" | "humanActiveAt" | "controlSession" | "controlPending">): boolean => {
  const now = Date.now();
  return Boolean(session.controlPending || session.controlSession) || session.humanTakeoverUntil > now && now - session.humanActiveAt < HUMAN_IDLE_RELEASE_MS;
};
const COMPUTER_SETTLE_MS = 500;

const ENDPOINT_STARTUP_TIMEOUT_MS = 10_000;
// The desktop paints while its renderer wait runs. Before the viewer started on demand, that
// wait began only after x11vnc and noVNC were up (10 s each), which gave a slow desktop more time.
const DESKTOP_RENDER_TIMEOUT_MS = 30_000;
/** How long a restored browser's pages get to load before the next bot's restore starts. */
const RESTORE_SETTLE_MS = 10_000;

const DESKTOP_CONFIG_ROOT = "/usr/share/openteam-desktop/config";
/** The browser is running, or was just started, and its DevTools port answers nothing. */
export const BROWSER_ENDPOINT_UNANSWERED = "Chromium did not expose its page-control endpoint";

/**
 * Chromium features bots' browsers run without; docker/openteam-screen-launch passes the same list.
 * Agents navigate one tab many times, and the back/forward cache kept up to six earlier pages of
 * each tab alive for ten minutes: about 17% of a browser's memory after six sites. Going back now
 * reloads the page.
 */
export const BROWSER_DISABLED_FEATURES = ["Translate", "BackForwardCache"];

// Classic VNC authentication uses only the first eight password characters.
// Six random bytes encode to eight base64url characters, preserving all 48 bits.
export const createViewerPassword = (): string => randomBytes(6).toString("base64url");

export class ScreenBroker {
  private readonly sessions = new Map<string, ScreenSession>();
  // Persisted IDs select durable profile directories, not live display capacity.
  private readonly slotByBot = new Map<string, number>();
  private restoreTail: Promise<void> = Promise.resolve();
  private tabUnloadTimer?: ReturnType<typeof setInterval>;
  private tabsRefreshedAt = 0;
  private tabUnloadQuietUntil = 0;
  private agentTabsSource?: (botId: string) => AgentTabs | undefined;
  private readonly liveSlotByBot = new Map<string, number>();
  private readonly destroyedBotIds = new Set<string>();
  private readonly stateRoot: string;
  private readonly mappingPath: string;
  private readonly browserBroker: BrowserBroker;
  private readonly profileAuthority: BrowserProfileAuthority;
  private readonly controls: ComputerControlStore;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private allocation: Promise<void> = Promise.resolve();
  private mappingWrites: Promise<void> = Promise.resolve();
  private readonly inputQueues = new WeakMap<ScreenSession, Promise<void>>();
  private readonly inputRevisions = new WeakMap<ScreenSession, number>();
  private readonly activeAgentInput = new WeakMap<ScreenSession, AbortController>();
  private readonly readySessions = new Map<string, Promise<ScreenSession>>();
  private readonly exitedBrowsers = new WeakMap<ScreenSession, ChildProcess>();
  private readonly profilePublishes = new Set<Promise<void>>();
  /** Bots whose screen was driven since their profile was last requested for a snapshot. */
  private readonly browserUse = new Set<string>();
  private idleCloseTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly home = process.env.HOME ?? "/home/box",
    private readonly displayDimensions: () => Promise<{
      width: number;
      height: number;
    }> = async () => ({ width: WIDTH, height: HEIGHT })
  ) {
    this.stateRoot = join(home, ".openteam");
    this.controls = new ComputerControlStore(join(this.stateRoot, "computer-control.json"));
    this.mappingPath = join(home, ".sand-window-assignments.json");
    this.browserBroker = new BrowserBroker(home);
    this.profileAuthority = new BrowserProfileAuthority(home);
  }

  async ensure(botId: string, cwd: string): Promise<ScreenStatus> {
    if (this.destroyedBotIds.has(botId)) throw new Error("Graphical screen was destroyed");
    await this.loadMappings();
    if (this.destroyedBotIds.has(botId)) throw new Error("Graphical screen was destroyed");
    const controlSession = await this.controls.get(botId);
    const dimensions = await this.displayDimensions();
    let session = this.sessions.get(botId);
    if (!session) {
      const slot = await this.allocateSlot(botId);
      if (this.destroyedBotIds.has(botId)) {
        this.liveSlotByBot.delete(botId);
        if (this.slotByBot.delete(botId)) await this.persistMappings();
        throw new Error("Graphical screen was destroyed");
      }
      // Another request may have created this session while slot allocation waited.
      session = this.sessions.get(botId);
      if (!session) {
        const profileSlot = this.slotByBot.get(botId)!;
        session = {
          botId,
          cwd,
          width: dimensions.width,
          height: dimensions.height,
          slot,
          display: DISPLAY_BASE + slot,
          rfbPort: RFB_PORT_BASE + slot,
          viewerPort: VIEWER_PORT_BASE + slot,
          viewerPassword: createViewerPassword(),
          browserDebugPort: BROWSER_DEBUG_PORT_BASE + slot,
          profileDirectory:
            profileSlot === 0
              ? join(this.home, "chrome-profile")
              : join(this.home, `chrome-profile-${profileSlot + 1}`),
          runtimeDirectory: join("/tmp", `openteam-screen-${slot}`),
          state: "starting",
          error: null,
          controlSession,
          humanTakeoverUntil: 0,
          humanActiveAt: 0,
          agentInputPaused: false,
          destroyed: false,
          stopping: false,
          processes: [],
          browserProcess: null,
          startPromise: null,
          lastHealthCheckAt: 0,
          healthCheckPromise: null,
          // Whatever asked for this desktop counts as a use, so a fresh one is never "idle since 1970".
          lastUsedAt: Date.now(),
        };
        this.sessions.set(botId, session);
      }
    } else {
      session.cwd = cwd;
    }
    // An idle close of this browser or desktop finishes first; then it starts again below or on use.
    while (session.closing) await session.closing.catch(() => undefined);
    if (session.state === "ready") await refreshSessionHealth(session);
    if (!session.startPromise && session.state !== "ready") {
      session.startPromise = this.startSession(session).finally(() => {
        session!.startPromise = null;
      });
    }
    await session.startPromise;
    return this.statusFor(session);
  }

  /**
   * The desktop's status. `viewer` also starts its VNC viewer (x11vnc + noVNC), which only
   * a person's VNC connection needs; bots drive the desktop directly.
   */
  async status(botId: string, cwd: string, viewer = false): Promise<ScreenStatus> {
    this.markUsed(botId);
    const status = await this.ensure(botId, cwd);
    const session = this.sessions.get(botId);
    if (!viewer || !session || session.state !== "ready") return status;
    session.lastUsedAt = Date.now();
    await this.ensureViewer(session);
    return this.statusFor(session);
  }

  private markUsed(botId: string): void {
    const session = this.sessions.get(botId);
    if (session) session.lastUsedAt = Date.now();
  }

  /**
   * Close bot browsers, then whole desktops, that nobody has used for `idleMs`. A bot's next
   * browser or desktop action starts them again with the same profile (cookies, sign-ins,
   * history) and the browser's open tabs. `isBusy` reports bots with a running turn or helper,
   * or a form waiting on their browser page. A browser whose pages still receive data stays open.
   */
  /** Where the idle close reads the agent's tabs (their IDs and committed pages) for the restore marker. */
  setAgentTabsSource(source: (botId: string) => AgentTabs | undefined): void {
    this.agentTabsSource = source;
  }

  /**
   * The agent's tabs saved with the marker its browser reopened from, once: a connection that
   * starts without them (the computer restarted since the close) takes them to keep its tab IDs.
   */
  takeSavedTabLease(botId: string): SavedTabLease | undefined {
    const session = this.sessions.get(botId);
    const lease = session?.savedTabLease;
    if (session) session.savedTabLease = undefined;
    return lease;
  }

  /**
   * Keep the computer under its memory limits by unloading old background tabs. Browsers and
   * their tabs stay open; a tab loads again when the bot or a person next shows it. `keep` names
   * tabs that must stay as they are: a form waiting for the user points at elements in its page.
   */
  startTabUnload(isBusy: (botId: string) => boolean | Promise<boolean>, keep: (botId: string) => Promise<string[]>, everyMs = 15_000): void {
    if (this.tabUnloadTimer) return;
    let running = false;
    this.tabUnloadTimer = setInterval(() => {
      if (running) return;
      running = true;
      void this.unloadOldTabs(isBusy, keep)
        .catch((error) => console.warn("tab unload failed", error))
        .finally(() => { running = false; });
    }, everyMs);
    this.tabUnloadTimer.unref?.();
  }

  private async unloadOldTabs(isBusy: (botId: string) => boolean | Promise<boolean>, keep: (botId: string) => Promise<string[]>): Promise<void> {
    const open = [...this.sessions.values()].filter((session) => session.state === "ready" && !session.destroyed &&
      !session.closing && session.browserProcess && !processHasExited(session.browserProcess));
    const ports = open.map((session) => session.browserDebugPort);
    await noteFrontTabs(ports);
    // A person may have loaded a tab again by clicking it. Asking opens a page in every browser, so not every sweep.
    if (unloadedTabIds().length && Date.now() - this.tabsRefreshedAt >= 60_000) {
      this.tabsRefreshedAt = Date.now();
      await refreshUnloadedTabs(ports);
    }
    const ownShare = (session: ScreenSession) => {
      const group = desktopMemoryGroup(session.botId);
      return group ? memoryShare(group) : null;
    };
    const computer = computerMemoryShare() ?? 0;
    const pressed = open.filter((session) => Math.max(computer, ownShare(session) ?? 0) >= UNLOAD_AT);
    if (!pressed.length) return void (this.tabUnloadQuietUntil = 0);
    // A sweep asks every background tab what it holds. One that found nothing to unload is not
    // repeated at once, unless the limit is about to be hit.
    const highest = Math.max(computer, ...pressed.map((session) => ownShare(session) ?? 0));
    if (Date.now() < this.tabUnloadQuietUntil && highest < EMERGENCY_AT) return;
    const targets = (await Promise.all(pressed.map(async (session) => {
      try {
        return [{
          debugPort: session.browserDebugPort,
          busy: await isBusy(session.botId),
          keep: await keep(session.botId),
          driven: await this.browserDriven(session),
          share: () => ownShare(session),
        }];
      } catch (error) {
        // Without knowing which of its tabs must stay as they are, none of this browser's is touched.
        console.warn("tab unload skipped a browser", error instanceof Error ? error.message : String(error));
        return [];
      }
    }))).flat();
    const unloaded = await unloadTabs(targets, () => computerMemoryShare());
    this.tabUnloadQuietUntil = unloaded ? 0 : Date.now() + 45_000;
    if (unloaded) console.info(`Unloaded ${unloaded} old background tab(s) to free memory; computer memory is now at ${Math.round((computerMemoryShare() ?? 0) * 100)}%`);
  }

  /** Whether a process of the bot's own, on its desktop, drives the browser through its DevTools port. */
  private async browserDriven(session: ScreenSession): Promise<boolean> {
    const browser = session.browserProcess;
    if (!browser?.pid) return false;
    const tree = processTree(browser.pid);
    const desktop = (this.desktopProcesses(session.botId) ?? []).filter((pid) => !tree.has(pid));
    return desktop.length > 0 && drivenBy(await establishedSockets(), new Set(desktop), session.browserDebugPort);
  }

  /** `idleMs` is read every sweep, so a changed setting applies without a restart. 0 closes nothing. */
  startIdleClose(isBusy: (botId: string) => boolean | Promise<boolean>, idleMs: number | (() => number | Promise<number>), everyMs = 60_000): void {
    if (!idleMs || this.idleCloseTimer) return;
    let running = false;
    this.idleCloseTimer = setInterval(() => {
      if (running) return;
      running = true;
      void Promise.resolve(typeof idleMs === "function" ? idleMs() : idleMs)
        .then((limit) => limit ? this.closeIdle(isBusy, limit) : undefined)
        .catch((error) => console.warn("idle desktop close failed", error))
        .finally(() => { running = false; });
    }, everyMs);
    this.idleCloseTimer.unref?.();
  }

  /** One idle sweep; returns what it closed. */
  async closeIdle(
    isBusy: (botId: string) => boolean | Promise<boolean>,
    idleMs: number
  ): Promise<{ browsers: string[]; desktops: string[] }> {
    const closed = { browsers: [] as string[], desktops: [] as string[] };
    for (const session of [...this.sessions.values()]) {
      if (!this.idleCandidate(session, idleMs)) continue;
      if (await isBusy(session.botId)) continue;
      // A tab still receiving data (a support chat waiting for an agent, live updates, a call), a
      // download, or a bot's script driving the browser keeps it open. Checked every sweep.
      if (await this.browserInUse(session)) continue;
      // Serialize with agent and human input. Everything after the busy check runs without
      // awaiting, so a use that arrives first wins, and one that arrives later waits in
      // ensure() for `closing` and then starts the browser or desktop again.
      const outcome = await this.withInput(session, "agent", async () => {
        if (await isBusy(session.botId) || !this.idleCandidate(session, idleMs, true)) return null;
        const browser = session.browserProcess;
        const closing = browser && !processHasExited(browser)
          ? this.closeBrowser(session, browser).then(() => "browser" as const)
          : this.stopDesktop(session).then(() => "desktop" as const);
        session.closing = closing.then(() => undefined);
        try { return await closing; }
        finally { session.closing = undefined; }
      }).catch(() => null);
      if (outcome === "browser") closed.browsers.push(session.botId);
      if (outcome === "desktop") closed.desktops.push(session.botId);
    }
    return closed;
  }

  /**
   * Unused for `idleMs` and nobody driving or watching it. The desktop itself also needs nothing a
   * bot or person started still running on it; a job doesn't hold the browser unless it drives it.
   */
  private idleCandidate(session: ScreenSession, idleMs: number, insideInputQueue = false): boolean {
    if (session.state !== "ready" || session.destroyed || session.stopping || session.startPromise || session.closing) return false;
    if (this.screenInUse(session, insideInputQueue)) {
      // Watching or holding control counts as use, so the idle period restarts when it ends.
      session.lastUsedAt = Date.now();
      return false;
    }
    if (Date.now() - (session.lastUsedAt ?? 0) < idleMs) return false;
    const browser = session.browserProcess;
    return Boolean(browser && !processHasExited(browser)) || this.onlyDesktopRunning(session);
  }

  /**
   * Stops a bot's browser that has stopped answering. Its next use starts it again with the tabs
   * it had, as after an idle close. For a browser call, which already holds the bot's input queue.
   */
  async stopUnresponsiveBrowser(botId: string): Promise<void> {
    const session = this.sessions.get(botId);
    if (!session || session.destroyed || session.closing) return;
    // One started from the desktop panel or a shell is not this process's child; its profile lock names it.
    const browser = session.browserProcess && !processHasExited(session.browserProcess)
      ? session.browserProcess : profileBrowserPid(session.profileDirectory);
    if (browser === null) return;
    const closing = this.closeBrowser(session, browser, true);
    session.closing = closing.then(() => undefined, () => undefined);
    try { await closing; }
    finally { session.closing = undefined; }
  }

  private async closeBrowser(session: ScreenSession, browser: ChildProcess | number, unanswered = false): Promise<void> {
    // Share the latest sign-in state first, as at shutdown; the exit listener saves the profile.
    // A stuck attach must not hold the close (and so the bot's next use): stopping the browser ends it.
    await Promise.race([this.browserBroker.detach(session.botId), new Promise((resolve) => setTimeout(resolve, 10_000).unref?.())]);
    // Its next launch, by this bot or from the desktop panel, reopens the tabs Chromium saves as it
    // exits; the marker names the bot and its pages, so a stale session can be told apart.
    let agentTabs: AgentTabs | undefined;
    try { agentTabs = this.agentTabsSource?.(session.botId); } catch { /* the tabs still reopen */ }
    let tabs = await openTabs(session.browserDebugPort, agentTabs?.committed);
    // A browser that no longer answers lists nothing, and may not have saved its session: the
    // agent's own record of its tabs reopens them.
    if (unanswered && !tabs.length) tabs = (agentTabs?.lease.views ?? []).map(([, url]) => url).filter((url) => /^(https?|file):/.test(url));
    await writeRestoreMarker(session.profileDirectory, { botId: session.botId, tabs, ...(agentTabs ? { lease: agentTabs.lease } : {}) }).catch(() => undefined);
    if (typeof browser === "number") {
      const exited = async (timeoutMs: number) => {
        for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 100)))
          if (!processAlive(browser)) return true;
        return !processAlive(browser);
      };
      try {
        process.kill(browser, "SIGTERM");
        if (!(await exited(5_000))) { process.kill(browser, "SIGKILL"); await exited(1_000); }
      } catch { /* already gone */ }
      return;
    }
    browser.kill("SIGTERM");
    await waitForProcessExit([browser], 5_000);
    if (!processHasExited(browser)) {
      browser.kill("SIGKILL");
      await waitForProcessExit([browser], 1_000);
    }
  }

  private async stopDesktop(session: ScreenSession): Promise<void> {
    // ensure() sees the closing promise, waits, and then starts a fresh desktop.
    session.state = "failed";
    session.error = null;
    await stopProcesses(session);
    await removeDesktopMemory(session.botId);
    session.viewerProcesses = [];
    session.coreProcesses = [];
  }

  /** Someone is driving, controlling or watching this desktop. */
  private screenInUse(session: ScreenSession, insideInputQueue = false): boolean {
    return (
      (!insideInputQueue && this.activeAgentInput.has(session)) ||
      humanHoldsLease(session) ||
      Boolean(session.controlPending || session.controlSession) ||
      activeFrameViewers(session) > 0 ||
      Boolean(session.viewerStartPromise) ||
      (viewerRunning(session) && tcpClientsConnected(session.viewerPort))
    );
  }

  /**
   * Whether the bot's open browser is still doing something: a page received network data in the
   * last two minutes, a download is open (even stalled), or a bot's process on this desktop drives
   * it through its DevTools port. Tests replace it.
   */
  protected async browserInUse(session: ScreenSession): Promise<boolean> {
    const browser = session.browserProcess;
    if (!browser?.pid || processHasExited(browser)) return false;
    const tree = processTree(browser.pid);
    if (downloadOpen(tree)) return true;
    const sockets = await establishedSockets();
    if (receivedRecently(sockets, tree, session.browserDebugPort)) return true;
    const desktop = (this.desktopProcesses(session.botId) ?? []).filter((pid) => !tree.has(pid));
    return drivenBy(sockets, new Set(desktop), session.browserDebugPort);
  }

  /** The desktop's processes, by memory group; null when per-desktop groups are off. Tests replace it. */
  protected desktopProcesses(botId: string): number[] | null {
    return desktopProcessIds(botId);
  }

  /**
   * True when the desktop's memory group holds only the desktop itself, its viewer, the bot
   * browser this broker started and their helpers: no app, shell or job a bot or person started
   * (apps opened from the panel are the panel's children, so they do not count as the desktop's).
   */
  private onlyDesktopRunning(session: ScreenSession): boolean {
    const pids = this.desktopProcesses(session.botId);
    if (!pids) return false;
    const live = (child: ChildProcess | null | undefined) => child?.pid && !processHasExited(child) ? [child.pid] : [];
    const exact = new Set([...(session.coreProcesses ?? []), ...(session.viewerProcesses ?? []), session.browserProcess].flatMap(live));
    // Descendants of these are the desktop's own: D-Bus activated services, websockify, the browser's processes.
    const dbus = session.coreProcesses?.[1];
    const parents = new Set([...live(dbus), ...live(session.viewerProcesses?.[1]), ...live(session.browserProcess)]);
    return pids.every((pid) => exact.has(pid) || ownedByDesktop(pid, parents));
  }

  private async ensureViewer(session: ScreenSession): Promise<void> {
    while (session.viewerStartPromise) await session.viewerStartPromise.catch(() => undefined);
    if (viewerRunning(session)) return;
    session.viewerStartPromise = this.startViewer(session).finally(() => {
      session.viewerStartPromise = null;
    });
    await session.viewerStartPromise;
  }

  private async startViewer(session: ScreenSession): Promise<void> {
    this.assertNotDestroyed(session);
    // If one half of the pair exited, restart both.
    await stopViewer(session);
    const env = environment(this.home, session);
    // x11vnc deletes the password file once it has read it ("rm:"), so write it for every start.
    const viewerPasswordPath = join(session.runtimeDirectory, "viewer-password");
    await writeFile(viewerPasswordPath, `${session.viewerPassword}\n`, { mode: 0o600 });
    await assignAgentOwnership([viewerPasswordPath]);
    this.assertNotDestroyed(session);
    const vnc = this.spawnLongLived(
      "x11vnc",
      [
        "-display",
        `:${session.display}`,
        "-rfbport",
        String(session.rfbPort),
        "-localhost",
        "-forever",
        "-shared",
        "-passwdfile",
        `rm:${viewerPasswordPath}`,
        "-noxdamage",
        "-repeat",
        "-quiet",
      ],
      session,
      env
    );
    const viewer = this.spawnLongLived(
      "/usr/share/novnc/utils/novnc_proxy",
      ["--listen", `0.0.0.0:${session.viewerPort}`, "--vnc", `127.0.0.1:${session.rfbPort}`],
      session,
      env
    );
    try {
      await Promise.all([
        this.waitForEndpoint(() => tcpPortAccepts(session.rfbPort), "VNC server", session, vnc),
        this.waitForEndpoint(
          () => viewerHttpResponds(session.viewerPort),
          "noVNC viewer",
          session,
          viewer
        ),
      ]);
    } catch (error) {
      await stopViewer({ viewerProcesses: [vnc, viewer] });
      throw error;
    }
    // Published only once both answer, so health checks never probe a viewer that is still starting.
    session.viewerProcesses = [vnc, viewer];
    session.lastHealthCheckAt = Date.now();
  }

  async screenshot(botId: string, cwd: string, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    const session = await this.readySession(botId, cwd);
    return captureDesktop(session.display, environment(this.home, session), signal);
  }

  /** Bind a pending native review to the current human-control generation. */
  async guardAgentReview(botId: string, cwd: string): Promise<() => void> {
    const session = await this.readySession(botId, cwd);
    this.assertAgentControl(session);
    const revision = this.inputRevisions.get(session) ?? 0;
    return () => {
      this.assertNotDestroyed(session);
      this.assertAgentControl(session);
      if (revision !== (this.inputRevisions.get(session) ?? 0)) {
        throw new Error("Graphical control changed during review; inspect the screen and request a new action");
      }
    };
  }

  async stream(
    botId: string,
    cwd: string,
    signal: AbortSignal
  ): Promise<ReadableStream<Uint8Array>> {
    return streamScreenFrames(this.home, await this.readySession(botId, cwd), signal);
  }

  async act(
    botId: string,
    cwd: string,
    input: ScreenActionInput,
    actor: "agent" | "human",
    control?: Partial<ComputerControl>
  ): Promise<ScreenStatus> {
    const session = await this.readySession(botId, cwd);
    this.noteBrowserUse(botId);
    return this.withInput(session, actor, async (signal) => {
      if (actor === "human") this.assertViewerControl(session, control);
      if (actor === "agent") await session.browserWindow;
      if (actor === "human" && humanHoldsLease(session)) session.humanActiveAt = Date.now();
      const env = environment(this.home, session);
      switch (input.action) {
        case "move":
        case "drag":
        case "type":
          await performComputerUseAction(input, env, signal);
          break;
        case "click":
          await performComputerUseAction({ ...input, count: input.double ? 2 : 1 }, env, signal);
          break;
        case "key":
          for (const key of input.keys) {
            signal?.throwIfAborted();
            await performComputerUseAction({ action: "key", key }, env, signal);
          }
          break;
        case "scroll":
          await performComputerUseAction(
            {
              action: "scroll",
              direction: input.deltaY >= 0 ? "down" : "up",
              amount: Math.max(1, Math.abs(input.deltaY)),
            },
            env,
            signal
          );
          break;
        case "open_app":
          this.openApp(session, input.app);
          if (input.app === "chromium") {
            await this.browserBroker.attach(
              session.botId,
              session.browserDebugPort,
              session.profileDirectory,
              60
            );
          }
          await new Promise((resolve) =>
            setTimeout(resolve, input.app === "chromium" ? 1_500 : 700)
          );
          break;
        case "wait":
          await performComputerUseAction({ action: "wait", durationMs: input.ms }, env, signal);
          break;
      }
      return this.statusFor(session);
    });
  }

  async clipboard(botId: string, cwd: string, input: ScreenClipboardInput, externalSignal?: AbortSignal, control?: Partial<ComputerControl>): Promise<ScreenClipboardView> {
    externalSignal?.throwIfAborted();
    const session = await this.readySession(botId, cwd);
    return this.withInput(session, "human", async () => {
      this.assertViewerControl(session, control);
      if (!humanHoldsLease(session)) throw new Error("Take control before using the computer clipboard");
      session.humanTakeoverUntil = Date.now() + TAKEOVER_TTL_MS;
      session.humanActiveAt = Date.now();
      const signal = AbortSignal.any([AbortSignal.timeout(8_000), ...(externalSignal ? [externalSignal] : [])]);
      return performClipboardOperation(input, environment(this.home, session), signal, child => {
        session.processes.push(child);
        child.once("exit", () => removeProcess(session, child));
      });
    });
  }

  async actComputerUse(
    botId: string,
    cwd: string,
    actions: readonly ComputerUseActionInput[],
    externalSignal?: AbortSignal
  ): Promise<Buffer> {
    externalSignal?.throwIfAborted();
    const session = await this.readySession(botId, cwd);
    this.noteBrowserUse(botId);
    return this.withInput(session, "agent", async (controlSignal) => {
      const signal = externalSignal && controlSignal ? AbortSignal.any([externalSignal, controlSignal]) : externalSignal ?? controlSignal;
      signal?.throwIfAborted();
      // A browser window still opening would take focus from the app these actions use.
      await session.browserWindow;
      const env = environment(this.home, session);
      await performComputerUseBatch(actions, async action => {
        signal?.throwIfAborted();
        this.assertAgentControl(session);
        await performComputerUseAction(action, env, signal);
      }, signal);
      const finalAction = actions.at(-1)?.action;
      // The batch shares one settle before its screenshot, the 500 ms the Computer tool advertises.
      if (finalAction && finalAction !== "wait" && finalAction !== "screenshot") {
        await new Promise((resolve) => setTimeout(resolve, COMPUTER_SETTLE_MS));
      }
      try {
        return await captureDesktop(session.display, env, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new Error(
          `All ${actions.length} requested desktop action(s) completed, but the resulting screenshot could not be captured. ` +
          `Do not replay those actions. Request a fresh screenshot to inspect the current state before continuing. ` +
          (error instanceof Error ? error.message : String(error))
        );
      }
    });
  }

  async commandEnvironment(botId: string, cwd: string): Promise<NodeJS.ProcessEnv> {
    const session = await this.readySession(botId, cwd);
    return { ...environment(this.home, session), ...AGENT_SEARCH_PATHS };
  }

  async withAgentBrowserInput<T>(
    botId: string,
    cwd: string,
    operation: (signal?: AbortSignal) => Promise<T>
  ): Promise<T> {
    const session = await this.readySession(botId, cwd);
    this.noteBrowserUse(botId);
    return this.withInput(session, "agent", operation);
  }

  async browserEndpointForAgent(botId: string, cwd: string): Promise<string> {
    const session = await this.readySession(botId, cwd);
    this.assertAgentControl(session);
    this.noteBrowserUse(botId);
    const endpoint = `http://127.0.0.1:${session.browserDebugPort}`;
    const browserReady = await this.browserIsReady(endpoint);
    this.assertAgentControl(session);
    if (!browserReady) {
      // A restore loads every tab at once. When several bots come back together (routines, a
      // busy hour), restoring one browser at a time keeps that burst inside the memory budget.
      const restoring = readRestoreMarker(session.profileDirectory)?.botId === session.botId;
      const release = restoring ? await this.takeRestoreSlot() : undefined;
      try {
        this.assertAgentControl(session);
        if (!(await this.browserIsReady(endpoint))) this.openApp(session, "chromium");
      } finally {
        release?.(session.restoreCheck ?? Promise.resolve());
      }
    }
    for (let attempt = 0; attempt < 60; attempt += 1) {
      this.assertAgentControl(session);
      if (await this.browserIsReady(endpoint)) {
        this.assertAgentControl(session);
        await session.restoreCheck;
        this.assertAgentControl(session);
        await this.browserBroker.attach(
          session.botId,
          session.browserDebugPort,
          session.profileDirectory,
          60
        );
        return endpoint;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(BROWSER_ENDPOINT_UNANSWERED);
  }

  /** Records that a bot's browser or desktop was used, for the next turn-end snapshot. */
  noteBrowserUse(botId: string): void {
    this.markUsed(botId);
    this.browserUse.add(botId);
  }

  /**
   * The profile directory name of a bot whose browser or desktop was used since
   * the last call, so a turn end snapshots only browsers that turn could have changed.
   */
  takeBrowserUse(botId: string): string | null {
    const session = this.sessions.get(botId);
    if (!this.browserUse.delete(botId) || !session) return null;
    return basename(session.profileDirectory);
  }

  async takeover(
    botId: string,
    cwd: string,
    active: boolean,
    options: { renew?: boolean; activity?: boolean; controlId?: string; generation?: number; force?: boolean } = {}
  ): Promise<ScreenStatus> {
    const session = await this.readySession(botId, cwd);
    if (options.controlId || options.force || session.controlSession) {
      await this.controls.change(botId, active, options.controlId, options.generation, options.force === true,
        async (control, committed) => {
          if (!committed) {
            session.controlPending = true;
            await this.interruptAgentInput(session);
            return;
          }
          session.controlSession = control;
          session.controlPending = false;
          session.humanTakeoverUntil = 0;
          this.inputRevisions.set(session, (this.inputRevisions.get(session) ?? 0) + 1);
        });
      return this.statusFor(session);
    }
    const now = Date.now();
    if (!active) {
      session.humanTakeoverUntil = 0;
    } else if (options.renew) {
      // A heartbeat only extends a lease the user still holds. It never acquires one, so it
      // cannot revive a lease that was released or expired from idleness.
      if (humanHoldsLease(session)) {
        session.humanTakeoverUntil = now + TAKEOVER_TTL_MS;
        if (options.activity) session.humanActiveAt = now;
      }
    } else {
      const acquiring = !humanHoldsLease(session);
      session.humanTakeoverUntil = now + TAKEOVER_TTL_MS;
      session.humanActiveAt = now;
      if (acquiring) await this.interruptAgentInput(session);
    }
    return this.statusFor(session);
  }

  viewerMayInput(botId: string, control?: { controlId?: string; generation?: number }): boolean {
    const session = this.sessions.get(botId);
    if (!session || session.destroyed || session.controlPending) return false;
    if (session.controlSession) {
      return session.controlSession.id === control?.controlId && session.controlSession.generation === control?.generation;
    }
    return !control?.controlId && humanHoldsLease(session);
  }

  async pauseAgent(botId: string, cwd: string, paused: boolean): Promise<ScreenStatus> {
    const session = await this.readySession(botId, cwd);
    session.agentInputPaused = paused;
    if (paused) await this.interruptAgentInput(session);
    return this.statusFor(session);
  }

  /**
   * Closes every bot browser before the computer exits. Docker only signals
   * the gateway, and a Chromium killed with the container never publishes its
   * profile, so its next launch would restore an older copy.
   */
  async shutdown(): Promise<void> {
    clearInterval(this.idleCloseTimer);
    const browsers = [...this.sessions.values()].flatMap(({ botId, browserProcess }) =>
      browserProcess && !processHasExited(browserProcess) ? [{ botId, browserProcess }] : []
    );
    // Share the latest sign-in state while the browsers can still answer.
    await Promise.all(browsers.map(({ botId }) => this.browserBroker.detach(botId)));
    const processes = browsers.map(({ browserProcess }) => browserProcess);
    for (const browser of processes) browser.kill("SIGTERM");
    await waitForProcessExit(processes, 5_000);
    const survivors = processes.filter((browser) => !processHasExited(browser));
    for (const browser of survivors) browser.kill("SIGKILL");
    await waitForProcessExit(survivors, 1_000);
    await Promise.allSettled(this.profilePublishes);
  }

  async destroy(botId: string): Promise<void> {
    this.destroyedBotIds.add(botId);
    await this.loadMappings();
    const session = this.sessions.get(botId);
    if (session) {
      session.destroyed = true;
      session.state = "failed";
      await this.interruptAgentInput(session);
      await this.inputQueues.get(session);
      await this.browserBroker.detach(botId);
      const browser = session.browserProcess ?? this.exitedBrowsers.get(session);
      await stopProcesses(session);
      clearStoppedBrowserCaches(session.profileDirectory, browser);
      await removeDesktopMemory(botId);
      await this.profileAuthority.publish(session.profileDirectory);
      await session.startPromise?.catch(() => undefined);
      this.sessions.delete(botId);
      await rm(session.runtimeDirectory, { recursive: true, force: true });
    }
    await this.controls.change(botId, false, undefined, undefined, true, async () => {});
    this.liveSlotByBot.delete(botId);
    if (this.slotByBot.delete(botId)) await this.persistMappings();
  }

  private readySession(botId: string, cwd: string): Promise<ScreenSession> {
    this.markUsed(botId);
    // Concurrent inputs must cross the same readiness barrier in arrival order.
    // Separate health probes can finish out of order before withInput queues them.
    const existing = this.readySessions.get(botId);
    if (existing) return existing;
    const pending = this.ensure(botId, cwd).then(() => {
      const session = this.sessions.get(botId);
      if (!session || session.state !== "ready") {
        throw new Error(session?.error ?? "Graphical screen is unavailable");
      }
      session.lastUsedAt = Date.now();
      return session;
    });
    this.readySessions.set(botId, pending);
    const clear = () => {
      if (this.readySessions.get(botId) === pending) this.readySessions.delete(botId);
    };
    void pending.then(clear, clear);
    return pending;
  }

  private assertViewerControl(session: ScreenSession, control?: Partial<ComputerControl>): void {
    if (session.controlPending) throw new Error("Computer control is changing; try again");
    if (session.controlSession && (control?.id !== session.controlSession.id || control?.generation !== session.controlSession.generation)) {
      throw new Error("Take control on this device before sending input");
    }
    if (control?.id && !session.controlSession) throw new Error("Computer control has changed; take control again");
  }

  private assertAgentControl(session: ScreenSession): void {
    if (session.agentInputPaused) throw new Error("Agent graphical input is paused");
    if (humanHoldsLease(session)) {
      throw new Error("The user currently holds the graphical input lease. Desktop and browser input are paused until the user gives back control. Continue other work if possible; do not retry input or report a computer outage. Inspect the current screen before resuming.");
    }
  }

  private withInput<T>(
    session: ScreenSession,
    actor: "agent" | "human",
    operation: (signal?: AbortSignal) => Promise<T>
  ): Promise<T> {
    const revision = this.inputRevisions.get(session) ?? 0;
    const result = (this.inputQueues.get(session) ?? Promise.resolve()).then(async () => {
      this.assertNotDestroyed(session);
      if (actor === "human") {
        this.inputRevisions.set(session, (this.inputRevisions.get(session) ?? 0) + 1);
      }
      let controller: AbortController | undefined;
      if (actor === "agent") {
        this.assertAgentControl(session);
        if (revision !== (this.inputRevisions.get(session) ?? 0)) {
          throw new Error("Graphical control changed; inspect the screen before retrying input");
        }
        controller = new AbortController();
        this.activeAgentInput.set(session, controller);
      }
      try {
        return await operation(controller?.signal);
      } finally {
        if (controller) this.activeAgentInput.delete(session);
      }
    });
    this.inputQueues.set(
      session,
      result.then(
        () => undefined,
        () => undefined
      )
    );
    return result;
  }

  private async interruptAgentInput(session: ScreenSession): Promise<void> {
    this.inputRevisions.set(session, (this.inputRevisions.get(session) ?? 0) + 1);
    const controller = this.activeAgentInput.get(session);
    if (controller) {
      controller.abort(new Error("Agent graphical input interrupted by a control change: the user took control. Earlier actions may have completed; do not replay them. Wait for control to be returned before using the desktop or browser again."));
      await this.inputQueues.get(session);
    }
  }

  /**
   * Waits until the previous restoring launch has settled, then holds the slot: the returned
   * release frees it once `settled` resolves and the restored pages have had time to load.
   */
  private async takeRestoreSlot(): Promise<(settled: Promise<unknown>) => void> {
    const previous = this.restoreTail;
    let release!: () => void;
    this.restoreTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    return (settled) => {
      void settled.catch(() => undefined)
        .then(() => new Promise((resolve) => setTimeout(resolve, RESTORE_SETTLE_MS).unref?.()))
        .finally(release);
    };
  }

  /** Whether a just-launched browser's DevTools endpoint came up (false if it exited or took over 30 s). */
  private async waitForBrowser(port: number, child: ChildProcess): Promise<boolean> {
    for (const deadline = Date.now() + 30_000; Date.now() < deadline && !processHasExited(child);) {
      if (await this.browserIsReady(`http://127.0.0.1:${port}`)) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  /**
   * Resolves once a just-launched browser's window is on screen (or after 10 s). A window that
   * maps later takes keyboard focus from whatever the agent opened meanwhile, so agent desktop
   * input waits for it.
   */
  private async waitForBrowserWindow(session: ScreenSession, child: ChildProcess): Promise<void> {
    const env = environment(this.home, session);
    for (const deadline = Date.now() + 10_000; Date.now() < deadline && !processHasExited(child) && !session.destroyed;) {
      try {
        // Each bot's display shows only its own browser; launch wrappers may not keep the pid.
        await run("xdotool", ["search", "--onlyvisible", "--class", "chromium"], { env, signal: AbortSignal.timeout(1_000) });
        // Let the window manager hand it focus before the next input arrives.
        await new Promise((resolve) => setTimeout(resolve, 150));
        return;
      } catch { /* not mapped yet */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private async browserIsReady(endpoint: string): Promise<boolean> {
    try {
      const response = await fetch(`${endpoint}/json/version`, {
        signal: AbortSignal.timeout(250),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * A desktop the idle sweep stopped resumes its own profile, as if its browser had kept running,
   * and reopens its own tabs: the shared copy would replace the bot's history, saved passwords and
   * bookmarks with those of whichever bot's browser closed last. Any other start takes the shared copy.
   */
  private async prepareProfileForStart(session: ScreenSession): Promise<void> {
    const marker = readRestoreMarker(session.profileDirectory);
    if (marker?.botId === session.botId) {
      // Kept here too: a launch from the panel removes the marker before the agent connects.
      session.savedTabLease = marker.lease;
      return;
    }
    // A marker the folder's previous bot left must not reopen its tabs for this one (from the panel
    // either, whose launcher only checks that a marker exists), nor may saved sessions (its own, or
    // other bots' from the shared copy) that a later restore by the agent or the panel could pick up.
    await rm(join(session.profileDirectory, RESTORE_TABS_MARKER), { force: true });
    await this.profileAuthority.prepare(session.profileDirectory);
    clearOldSessions(session.profileDirectory);
  }

  private async startSession(session: ScreenSession): Promise<void> {
    this.assertNotDestroyed(session);
    session.state = "starting";
    session.error = null;
    this.assertNotDestroyed(session);
    const browser = session.browserProcess ?? this.exitedBrowsers.get(session);
    const stoppedOwnedBrowser = Boolean(
      session.browserProcess && session.browserProcess.exitCode === null
    );
    await this.browserBroker.detach(session.botId);
    await stopProcesses(session);
    clearStoppedBrowserCaches(session.profileDirectory, browser);
    await removeDesktopMemory(session.botId);
    try {
      await this.prepareAgentDirectory(session.profileDirectory, 0o770);
      if (stoppedOwnedBrowser) await this.profileAuthority.publish(session.profileDirectory);
      else await this.profileAuthority.seedIfEmpty(session.profileDirectory);
      await this.prepareProfileForStart(session);
      await prepareDownloadPreferences(session.profileDirectory, this.home);
      // The supervisor writes copied profile files, and the home volume's init
      // container re-owns everything, so hand the profile back to the runner.
      await assignAgentOwnership([session.profileDirectory], true);
      await prepareOfficeProfile(session.profileDirectory);
      session.browserExtensions = await prepareBrowserExtensions(session.profileDirectory);
      // Chromium's profile survives container restarts, but its process-singleton
      // markers do not. Clear only those ephemeral locks before recreating the
      // bot's desktop; history, cookies, and the rest of the profile stay durable.
      await Promise.all(
        ["SingletonCookie", "SingletonLock", "SingletonSocket"].map((entry) =>
          rm(join(session.profileDirectory, entry), { force: true, recursive: true })
        )
      );
      this.assertNotDestroyed(session);
      await rm(session.runtimeDirectory, { recursive: true, force: true });
      await this.prepareAgentDirectory(session.runtimeDirectory, 0o700);
      session.viewerPassword = createViewerPassword();
      session.viewerProcesses = [];
      await cp(DESKTOP_CONFIG_ROOT, join(session.runtimeDirectory, "config"), {
        recursive: true,
      });
      await mkdir(join(session.runtimeDirectory, "cache"), { recursive: true });
      await mkdir(join(session.runtimeDirectory, "data"), { recursive: true });
      await assignAgentOwnership([session.runtimeDirectory], true);
      // Concurrent Xvfb processes race when creating their shared socket directory.
      await mkdir("/tmp/.X11-unix", { recursive: true, mode: 0o1777 });
      // mkdir applies the supervisor's restrictive umask; X servers run as runner.
      await chmod("/tmp/.X11-unix", 0o1777);
      this.assertNotDestroyed(session);
      const display = `:${session.display}`;
      const xvfb = this.spawnLongLived(
        "Xvfb",
        [
          display,
          "-screen",
          "0",
          `${session.width ?? WIDTH}x${session.height ?? HEIGHT}x24`,
          "-nolisten",
          "tcp",
          "-ac",
        ],
        session,
        environment(this.home, session),
        "/workspace",
        true
      );
      await this.waitForEndpoint(
        async () => {
          // A container restart can retain the previous X socket. Probe the
          // server itself before starting clients on the restored display.
          try {
            await run("xset", ["-display", display, "q"], {
              env: environment(this.home, session),
              signal: AbortSignal.timeout(1_000),
            });
            return true;
          } catch {
            return false;
          }
        },
        `Virtual display :${session.display}`,
        session,
        xvfb
      );
      this.assertNotDestroyed(session);
      const env = environment(this.home, session);
      const dbus = this.spawnLongLived(
        "dbus-daemon",
        [
          "--session",
          `--address=unix:path=${join(session.runtimeDirectory, "bus")}`,
          "--nofork",
          "--nopidfile",
        ],
        session,
        env,
        "/workspace",
        true
      );
      await this.waitForEndpoint(
        () => exists(join(session.runtimeDirectory, "bus")),
        "D-Bus session bus",
        session,
        dbus
      );
      this.assertNotDestroyed(session);
      await run("xsetroot", ["-solid", "#242629"], { env });
      const core = [xvfb, dbus];
      // xfconf is D-Bus activated on Debian; xfconfd intentionally lives outside PATH.
      core.push(this.spawnLongLived("xfsettingsd", ["--replace"], session, env, "/workspace", true));
      // No compositor: it held about 20 MB per desktop in xfwm4 and 15 MB in Xvfb for
      // window shadows nobody needs on a virtual screen.
      core.push(this.spawnLongLived(
        "xfwm4",
        ["--replace", "--compositor=off"],
        session,
        env,
        "/workspace",
        true
      ));
      await new Promise((resolve) => setTimeout(resolve, 350));
      this.assertNotDestroyed(session);
      core.push(this.spawnLongLived("xfdesktop", ["--disable-wm-check"], session, env, "/workspace", true));
      core.push(this.spawnLongLived("xfce4-panel", ["--disable-wm-check"], session, env, "/workspace", true));
      session.coreProcesses = core;
      this.assertSessionStarting(session);
      // The VNC viewer starts only when someone opens the screen (status()).
      // Do not hand a native-only worker a black screen without its launchers. A busy computer
      // can take far longer to paint a cold desktop than to start a server, and idle desktops
      // are stopped and started again on next use, so this wait gets its own, longer deadline.
      await this.waitForEndpoint(async () => {
        try {
          await run("xdotool", ["search", "--onlyvisible", "--class", "xfce4-panel"], { env, signal: AbortSignal.timeout(1_000) });
          const mean = Number((await run("import", ["-display", display, "-window", "root", "-format", "%[fx:mean]", "info:"], { env, captureStdout: true, signal: AbortSignal.timeout(2_000) })).toString().trim());
          return Number.isFinite(mean) && mean > 0;
        } catch { return false; }
      }, "Desktop renderer", session, xvfb, DESKTOP_RENDER_TIMEOUT_MS);
      session.lastHealthCheckAt = Date.now();
      session.state = "ready";
    } catch (error) {
      session.state = "failed";
      session.error = error instanceof Error ? error.message : String(error);
      await stopProcesses(session);
      throw error;
    }
  }

  private assertNotDestroyed(session: ScreenSession): void {
    if (session.destroyed || this.destroyedBotIds.has(session.botId)) {
      throw new Error("Graphical screen was destroyed");
    }
  }

  private assertSessionStarting(session: ScreenSession): void {
    this.assertNotDestroyed(session);
    if (session.state === "failed") {
      throw new Error(session.error ?? "Graphical screen failed while starting");
    }
  }

  private openApp(session: ScreenSession, app: "chromium" | "thunar" | "terminal"): ChildProcess {
    const env = environment(this.home, session);
    if (app === "chromium") {
      if (session.browserProcess && session.browserProcess.exitCode === null) {
        return session.browserProcess;
      }
      clearStoppedBrowserCaches(session.profileDirectory, this.exitedBrowsers.get(session));
      this.exitedBrowsers.delete(session);
      const extensions = session.browserExtensions ?? [];
      // Only this bot's own idle close reopens tabs; a marker left by the profile's previous bot doesn't.
      const marker = readRestoreMarker(session.profileDirectory);
      const ownTabs = marker?.botId === session.botId ? marker.tabs : undefined;
      const restoreTabs = Boolean(ownTabs) && hasSavedSession(session.profileDirectory);
      if (ownTabs) session.savedTabLease = marker?.lease;
      rmSync(join(session.profileDirectory, RESTORE_TABS_MARKER), { force: true });
      if (!restoreTabs) clearOldSessions(session.profileDirectory);
      markCleanExit(session.profileDirectory);
      const child = this.spawnLongLived(
        "google-chrome",
        [
          "--no-sandbox",
          "--test-type",
          "--disable-dev-shm-usage",
          "--disk-cache-size=134217728",
          "--no-first-run",
          "--disable-default-apps",
          "--password-store=basic",
          "--hide-crash-restore-bubble",
          `--disable-features=${BROWSER_DISABLED_FEATURES.join(",")}`,
          `--enable-features=${TAB_UNLOAD_FEATURE}`,
          ...managedBrowserNetworkArguments(extensions),
          ...(extensions.length ? [`--load-extension=${extensions.join(",")}`] : []),
          `--user-data-dir=${session.profileDirectory}`,
          "--remote-debugging-address=127.0.0.1",
          "--remote-allow-origins=*",
          `--remote-debugging-port=${session.browserDebugPort}`,
          // After an idle close, reopen the tabs (with their history, form values and scroll) the bot left.
          ...(restoreTabs ? ["--restore-last-session"] : ["--new-window", "about:blank"]),
        ],
        session,
        env,
        "/workspace",
        false,
        // Keep Chrome's own diagnostics (renderer exits, GPU and network errors).
        join(session.runtimeDirectory, "chrome.log")
      );
      session.browserProcess = child;
      session.browserWindow = this.waitForBrowserWindow(session, child).catch(() => undefined);
      if (ownTabs) {
        // The agent's next connection waits for this check (browserEndpointForAgent). Without a
        // saved session (Chromium didn't save one) it reopens the recorded pages straight away.
        session.restoreCheck = this.waitForBrowser(session.browserDebugPort, child)
          .then((ready) => ready ? ensureRestoredTabs(session.browserDebugPort, ownTabs, undefined, restoreTabs) : undefined)
          .then(() => undefined, () => undefined);
      }
      child.once("exit", () => {
        if (session.browserProcess === child) {
          this.exitedBrowsers.set(session, child);
          session.browserProcess = null;
        }
        const published = this.browserBroker
          .detach(session.botId)
          .then(() => this.profileAuthority.publish(session.profileDirectory));
        this.profilePublishes.add(published);
        void published.finally(() => this.profilePublishes.delete(published));
      });
      void this.browserBroker.attach(
        session.botId,
        session.browserDebugPort,
        session.profileDirectory,
        60
      );
      return child;
    }
    if (app === "thunar") {
      return this.spawnLongLived("thunar", [session.cwd], session, env);
    }
    return this.spawnLongLived("xfce4-terminal", ["--disable-server"], session, { ...env, ...AGENT_SEARCH_PATHS }, session.cwd);
  }

  private spawnLongLived(
    command: string,
    args: string[],
    session: ScreenSession,
    env = environment(this.home, session),
    cwd = "/workspace",
    critical = false,
    stderrLog?: string
  ): ChildProcess {
    const child = spawn(command, args, {
      cwd,
      env,
      ...agentProcessIdentity(),
      stdio: stderrLog ? ["ignore", "ignore", "pipe"] : "ignore",
    });
    if (stderrLog) appendToRotatingLog(child.stderr, stderrLog);
    session.processes.push(child);
    child.once("error", (error) => {
      const tracked = removeProcess(session, child);
      if (critical && tracked) {
        failSession(session, `${command} failed to start: ${error.message}`);
      }
    });
    child.once("exit", () => {
      const tracked = removeProcess(session, child);
      if (critical && tracked) failSession(session, `${command} exited unexpectedly`);
    });
    return child;
  }

  private async prepareAgentDirectory(path: string, mode: number): Promise<void> {
    await mkdir(path, { recursive: true, mode });
    const identity = agentProcessIdentity();
    if (identity.uid !== undefined && identity.gid !== undefined) {
      await chown(path, identity.uid, identity.gid);
    }
  }

  private async waitForEndpoint(
    probe: () => Promise<boolean>,
    label: string,
    session: ScreenSession,
    process: ChildProcess,
    timeoutMs = ENDPOINT_STARTUP_TIMEOUT_MS
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      this.assertNotDestroyed(session);
      if (session.state === "failed") throw new Error(session.error ?? `${label} failed to start`);
      if (processHasExited(process)) throw new Error(`${label} exited before becoming ready`);
      if (await probe()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${label} did not become ready`);
  }

  private statusFor(session: ScreenSession): ScreenStatus {
    return {
      botId: session.botId,
      state: session.state,
      width: session.width ?? WIDTH,
      height: session.height ?? HEIGHT,
      display: session.display,
      viewerPort: session.viewerPort,
      viewerPassword: session.viewerPassword,
      humanTakeover: humanHoldsLease(session),
      controlSession: session.controlSession ?? null,
      controlPending: session.controlPending ?? false,
      agentInputPaused: session.agentInputPaused,
      apps: ["chromium", "thunar", "terminal"],
      browserProfileScope: "computer",
      browserSessionScope: "computer",
      browserSessionMechanism: "shared-profiles",
      browserStateCoverage: [
        "cookies",
        "local-storage",
        "indexed-db",
        "service-workers",
        "cache-storage",
        "extensions",
        "saved-passwords",
        "client-certificates",
        "settings",
        "bookmarks",
        "history",
      ],
      browserTargetRouting: "bot-owned-tabs",
      error: session.error,
    };
  }

  private async loadMappings(): Promise<void> {
    if (this.loaded) return;
    if (!this.loading) {
      this.loading = this.readMappings().finally(() => {
        this.loading = null;
      });
    }
    await this.loading;
  }

  private async readMappings(): Promise<void> {
    await mkdir(this.stateRoot, { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.mappingPath, "utf8")) as Record<string, number>;
      for (const [botId, slot] of Object.entries(parsed)) {
        if (Number.isSafeInteger(slot) && slot >= 0 && slot < Number.MAX_SAFE_INTEGER) {
          this.slotByBot.set(botId, slot);
        }
      }
    } catch {
      // The first run has no mapping. Corrupt mappings are rebuilt as screens are requested.
    }
    this.loaded = true;
  }

  private async allocateSlot(botId: string): Promise<number> {
    const existing = this.liveSlotByBot.get(botId);
    if (existing !== undefined) return existing;
    let allocated = -1;
    const allocation = this.allocation.then(async () => {
      const reserved = this.liveSlotByBot.get(botId);
      if (reserved !== undefined) {
        allocated = reserved;
        return;
      }
      const used = new Set(this.liveSlotByBot.values());
      const profileSlot = this.slotByBot.get(botId);
      // Live displays are independent of profile directories, so dormant
      // profiles never occupy ports and a bot keeps its profile across slots.
      for (let slot = 0; slot < MAX_SCREENS; slot += 1) {
        if (!used.has(slot)) { allocated = slot; break; }
      }
      if (allocated < 0) throw new Error(`OpenTeam supports at most ${MAX_SCREENS} live screens`);
      this.liveSlotByBot.set(botId, allocated);
      if (profileSlot === undefined) {
        const profiles = new Set(this.slotByBot.values());
        let nextProfile = 0;
        while (profiles.has(nextProfile)) nextProfile += 1;
        this.slotByBot.set(botId, nextProfile);
        try { await this.persistMappings(); }
        catch (error) {
          this.slotByBot.delete(botId);
          this.liveSlotByBot.delete(botId);
          throw error;
        }
      }
    });
    this.allocation = allocation.catch(() => undefined);
    await allocation;
    return allocated;
  }

  private async persistMappings(): Promise<void> {
    const persist = this.mappingWrites.then(async () => {
      const temporary = `${this.mappingPath}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(
          temporary,
          `${JSON.stringify(Object.fromEntries(this.slotByBot), null, 2)}\n`,
          {
            mode: 0o600,
          }
        );
        await rename(temporary, this.mappingPath);
      } finally {
        await rm(temporary, { force: true });
      }
    });
    this.mappingWrites = persist.catch(() => undefined);
    await persist;
  }
}

const PROCESS_LOG_BYTES = 5 * 1024 * 1024;

/** Appends a process's output to `path`, keeping at most one rotated `path.1` of the same size. */
export function appendToRotatingLog(stream: Readable | null, path: string): void {
  if (!stream) return;
  // Synchronous writes keep rotation ordered; diagnostics output is small.
  let fd: number | null = null;
  let size = 0;
  const open = () => {
    try { size = statSync(path).size; } catch { size = 0; }
    try { fd = openSync(path, "a", 0o600); } catch { fd = null; }
  };
  const close = () => {
    if (fd !== null) try { closeSync(fd); } catch {}
    fd = null;
  };
  stream.on("data", (chunk: Buffer) => {
    if (fd === null) open();
    if (size > 0 && size + chunk.length > PROCESS_LOG_BYTES) {
      close();
      try { renameSync(path, `${path}.1`); } catch {}
      open();
    }
    if (fd === null) return;
    try { writeSync(fd, chunk); size += chunk.length; } catch {}
  });
  stream.once("close", close);
}
