import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CdpConnection } from "../browser/cdp-connection";
import { forgetTab, knownTabIds, markTabLoaded, markTabReloaded, markTabUnloaded, markTabUsed, tabShownAt, tabUsedAt, unloadedTab, unloadedTabIds } from "../browser/unloaded-tabs";

/** docker/browser-extensions/openteam-tabs; its manifest key fixes this ID. DevTools cannot unload a tab, extensions can. */
const EXTENSION_PAGE = "chrome-extension://pfgmilabcchpgcnnlmbgolcjkgkmaldb/tabs.html";
/** Keeps an unloaded tab's target ID and DevTools sessions. Without it Chromium swaps in a new tab. */
export const TAB_UNLOAD_FEATURE = "WebContentsDiscard";

/** Share of a memory limit at which tabs start to be unloaded, and the share to get back under. */
export const UNLOAD_AT = 0.75;
export const UNLOAD_TO = 0.65;
/** Close enough to the limit that a stall (#434) is the bigger risk than reloading a page someone left open. */
export const CRITICAL_AT = 0.88;
/**
 * The limit is about to be hit. Past it the whole computer stalls, for hours on the install this
 * was written for, until the kernel kills a browser process at random. Any background tab left
 * for two minutes goes first, whatever it holds.
 */
export const EMERGENCY_AT = 0.94;
const OLD_TAB_MS = 10 * 60_000;
const OLD_TAB_CRITICAL_MS = 2 * 60_000;
/** Typed text and live connections are given up only near the limit, and only in tabs left this long. */
const ABANDONED_TAB_MS = 30 * 60_000;
/** How long a tab found holding work is taken to still hold it. Asking walks the page's whole heap. */
const HELD_FOR_MS = 60_000;
const HOLDS_WORK_TIMEOUT_MS = 8_000;

/** Share of the last ten seconds its processes spent stalled waiting for memory, from which a group counts as at its limit. */
const STALLED_AT = 0.1;

/**
 * Memory a cgroup cannot give back by dropping clean caches, as a share of its limit; null without
 * a limit. Page cache is left out: it grows to fill any limit and says nothing about pressure.
 * Program code and libraries are file pages too (file_mapped) but stay in: dropped, they are read
 * straight back from disk, which is the stall itself. Counting them as free made a group pinned at
 * its limit read as 93% and never reach EMERGENCY_AT.
 */
export function memoryShare(group = "/sys/fs/cgroup"): number | null {
  try {
    const read = (name: string) => readFileSync(join(group, name), "utf8");
    const limit = Number(read("memory.max"));
    if (!Number.isFinite(limit) || limit <= 0) return null;
    const stat = new Map(read("memory.stat").split("\n").map((line) => line.split(" ") as [string, string]));
    const value = (key: string) => Number(stat.get(key) ?? 0);
    const cache = Math.max(0, value("active_file") + value("inactive_file") - value("file_mapped")) + value("slab_reclaimable");
    const share = Math.max(0, Number(read("memory.current")) - cache) / limit;
    // Already stalling with little left to give back is as good as at the limit.
    return share >= CRITICAL_AT && memoryStall(group) >= STALLED_AT ? Math.max(share, EMERGENCY_AT) : share;
  } catch {
    return null;
  }
}

/** Share of the last ten seconds in which every process of the group waited for memory; 0 where the kernel does not say. */
export function memoryStall(group = "/sys/fs/cgroup"): number {
  try {
    const full = /^full .*?avg10=([\d.]+)/m.exec(readFileSync(join(group, "memory.pressure"), "utf8"));
    return full ? Number(full[1]) / 100 : 0;
  } catch {
    return 0;
  }
}

/** Tabs last found holding work, and until when that answer stands. */
const heldUntil = new Map<string, number>();

interface BrowserTab { tabId: number; targetId: string; title: string; active: boolean; audible: boolean; discarded: boolean; usedAt: number }

/** Whether anything typed here would be lost. Sites mirror typed text into defaultValue, so any filled text field counts. */
const TYPED = `[...document.querySelectorAll("input,textarea,select,[contenteditable=''],[contenteditable=true]")].some((field) => {
  if (field.disabled || field.readOnly || field.type === "hidden" || !field.getClientRects().length) return false;
  if (field.type === "checkbox" || field.type === "radio") return field.checked !== field.defaultChecked;
  if (field.tagName === "SELECT") return field.selectedIndex !== Math.max(0, [...field.options].findIndex((option) => option.defaultSelected));
  if (field.isContentEditable) return Boolean(field.innerText.trim());
  if (["button", "submit", "reset", "image", "range", "color", "search"].includes(field.type) || field.getAttribute("role") === "searchbox") return false;
  return Boolean(field.value);
})`;
/**
 * Whether the page is still loading, asks before it is left, or finished a request in the last two
 * minutes (polling, a chat, live prices). A page's own log of requests stops at 250 entries, so a
 * page past that is watched from the first time it is asked, and counts as live until two minutes
 * have been watched.
 */
const LIVE = `(() => {
  if (document.readyState !== "complete") return true;
  if (window.onbeforeunload || (typeof getEventListeners === "function" && getEventListeners(window).beforeunload?.length)) return true;
  const now = performance.now();
  const entries = performance.getEntriesByType("resource");
  if (entries.some((entry) => entry.startTime + entry.duration > now - 120000)) return true;
  const watch = window.__openteamRequestWatch;
  if (watch) return watch.last > now - 120000 || watch.since > now - 120000;
  if (entries.length < 250) return false;
  const state = { since: now, last: 0 };
  new PerformanceObserver((list) => { for (const entry of list.getEntries()) state.last = Math.max(state.last, entry.startTime + entry.duration); }).observe({ type: "resource" });
  Object.defineProperty(window, "__openteamRequestWatch", { value: state });
  return true;
})()`;
/**
 * Whether anything in this frame holds a connection open or is mid-request: an open socket or
 * event stream, a request in flight, a call, a camera, microphone or screen being captured.
 * Run on every object of the frame that can receive events.
 */
const CONNECTED = `function () {
  const is = (name, value) => typeof globalThis[name] === "function" && value instanceof globalThis[name];
  return this.some((value) =>
    (is("WebSocket", value) && value.readyState === 1) ||
    (is("EventSource", value) && value.readyState !== 2) ||
    (is("XMLHttpRequest", value) && value.readyState > 0 && value.readyState < 4) ||
    (is("RTCPeerConnection", value) && (value.connectionState === "connected" || value.connectionState === "connecting")) ||
    (is("MediaStreamTrack", value) && value.readyState === "live"));
}`;

/** One browser's tabs, through a hidden page of the extension that the agent and the user never see. */
export class TabUnloader {
  private constructor(private readonly cdp: CdpConnection, private readonly page: string) {}

  static async open(debugPort: number): Promise<TabUnloader> {
    const version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(2_000) })).json() as { webSocketDebuggerUrl: string };
    const cdp = await CdpConnection.connect(version.webSocketDebuggerUrl);
    try {
      // Hidden targets close with the connection that made them.
      const { targetId } = await cdp.call<{ targetId: string }>("Target.createTarget", { url: EXTENSION_PAGE, hidden: true });
      const { sessionId } = await cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const unloader = new TabUnloader(cdp, sessionId);
      for (let attempt = 0; attempt < 20; attempt++) {
        if (await unloader.evaluate<boolean>("typeof chrome?.tabs?.discard === 'function' && typeof chrome?.debugger?.getTargets === 'function'").catch(() => false)) return unloader;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("The tab extension is not loaded in this browser");
    } catch (error) {
      cdp.close();
      throw error;
    }
  }

  close(): void { this.cdp.close(); }

  private async evaluate<T>(expression: string, sessionId = this.page, extra: Record<string, unknown> = {}): Promise<T> {
    const reply = await Promise.race([
      this.cdp.call<{ result?: { value?: T }; exceptionDetails?: { exception?: { description?: string } } }>("Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true, ...extra }, sessionId),
      new Promise<never>((_, reject) => { setTimeout(() => reject(new Error("The tab did not answer in time")), 3_000); }),
    ]);
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? "Evaluation failed");
    return reply.result?.value as T;
  }

  /** Every web tab, and the shared record brought up to date: the user can load a tab again by clicking it. */
  async tabs(): Promise<BrowserTab[]> {
    const rows = await this.evaluate<Array<Omit<BrowserTab, "usedAt"> & { lastAccessed: number }>>(`Promise.all([chrome.tabs.query({}), chrome.debugger.getTargets()]).then(([tabs, targets]) =>
      tabs.flatMap((tab) => {
        const target = targets.find((target) => target.type === "page" && target.tabId === tab.id);
        return target ? [{ tabId: tab.id, targetId: target.id, title: target.title, active: tab.active, audible: Boolean(tab.audible), discarded: tab.discarded, lastAccessed: tab.lastAccessed ?? 0 }] : [];
      }))`);
    return rows.map(({ lastAccessed, ...tab }) => {
      if (!tab.discarded) markTabLoaded(tab.targetId);
      else if (!unloadedTab(tab.targetId)) markTabUnloaded(tab.targetId, tab.title);
      return { ...tab, usedAt: Math.max(tabShownAt(tab.targetId, lastAccessed), tabUsedAt(tab.targetId)) };
    });
  }

  /**
   * Whether unloading would lose something: typed text, or a page still talking to its site, in
   * any frame. A page that cannot say in time is treated as in use.
   */
  async holdsWork(targetId: string): Promise<boolean> {
    if ((heldUntil.get(targetId) ?? 0) > Date.now()) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const holds = await Promise.race([
      this.asksPage(targetId),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), HOLDS_WORK_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(timer));
    if (holds) heldUntil.set(targetId, Date.now() + HELD_FOR_MS);
    else heldUntil.delete(targetId);
    return holds;
  }

  private async asksPage(targetId: string): Promise<boolean> {
    let sessionId: string | undefined;
    const frames: string[] = [];
    const contexts: Array<[string, number]> = [];
    const offs = [
      // Payment and sign-in fields are often in another site's frame, which has a session of its own.
      this.cdp.on("Target.attachedToTarget", (event, parent) => {
        const child = event as { sessionId: string; targetInfo: { type: string } };
        if (parent && frames.includes(parent) && child.targetInfo.type === "iframe") frames.push(child.sessionId);
      }),
      this.cdp.on("Runtime.executionContextCreated", (event, owner) => {
        const { context } = event as { context: { id: number; auxData?: { isDefault?: boolean } } };
        if (owner && frames.includes(owner) && context.auxData?.isDefault) contexts.push([owner, context.id]);
      }),
    ];
    try {
      ({ sessionId } = await this.cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true }));
      frames.push(sessionId);
      for (let index = 0; index < frames.length && index < 50; index++) {
        const frame = frames[index]!;
        await this.cdp.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, frame);
        await this.cdp.call("Runtime.enable", {}, frame);
      }
      const answers = await Promise.all(contexts.map(([frame, contextId]) => this.evaluate<boolean>(TYPED, frame, { contextId })));
      if (answers.some(Boolean)) return true;
      if (await this.evaluate<boolean>(LIVE, sessionId, { includeCommandLineAPI: true })) return true;
      // A support chat's socket or a card form's request lives in its own frame.
      for (const [frame, contextId] of contexts.slice(0, 30)) if (await this.connected(frame, contextId)) return true;
      return false;
    } catch {
      return true;
    } finally {
      for (const off of offs) off();
      if (sessionId) await this.cdp.call("Target.detachFromTarget", { sessionId }).catch(() => undefined);
    }
  }

  private async connected(sessionId: string, contextId: number): Promise<boolean> {
    const objectGroup = "openteam-tab-unload";
    try {
      const { result } = await this.cdp.call<{ result: { objectId: string } }>("Runtime.evaluate", { expression: "EventTarget.prototype", objectGroup, contextId }, sessionId);
      const { objects } = await this.cdp.call<{ objects: { objectId: string } }>("Runtime.queryObjects", { prototypeObjectId: result.objectId, objectGroup }, sessionId);
      const reply = await this.cdp.call<{ result: { value?: boolean } }>("Runtime.callFunctionOn", {
        objectId: objects.objectId, returnByValue: true, functionDeclaration: CONNECTED,
      }, sessionId);
      return reply.result.value === true;
    } finally {
      await this.cdp.call("Runtime.releaseObjectGroup", { objectGroup }, sessionId).catch(() => undefined);
    }
  }

  async unload(tab: BrowserTab): Promise<boolean> {
    // Recorded first, so nothing sends the page a command while its process goes away.
    markTabUnloaded(tab.targetId, tab.title);
    const done = await this.evaluate<boolean>(`chrome.tabs.discard(${tab.tabId}).then((tab) => Boolean(tab?.discarded), () => false)`).catch(() => false);
    if (!done) markTabLoaded(tab.targetId);
    return done;
  }
}

export interface UnloadTarget {
  debugPort: number;
  /** Its bot has a turn running, which may be working in a tab without touching it for minutes. */
  busy: boolean;
  keep: readonly string[];
  /** A script of the bot's own drives this browser. Its commands to an unloaded tab would wait for ever. */
  driven?: boolean;
  /** This desktop's own memory group, when it has one. */
  share: () => number | null;
}

/**
 * Unload the least recently used background tabs, across all browsers, until memory is back under
 * UNLOAD_TO. Browsers and their tabs stay open. Returns the number unloaded.
 */
export async function unloadTabs(targets: readonly UnloadTarget[], computerShare: () => number | null, now = Date.now()): Promise<number> {
  const shareFor = (target: UnloadTarget) => Math.max(computerShare() ?? 0, target.share() ?? 0);
  const pressed = targets.filter((target) => shareFor(target) >= UNLOAD_AT);
  if (!pressed.length) return 0;
  const opened: Array<{ target: UnloadTarget; unloader: TabUnloader; tabs: BrowserTab[] }> = [];
  try {
    await Promise.all(pressed.map(async (target) => {
      try {
        const unloader = await TabUnloader.open(target.debugPort);
        const entry = { target, unloader, tabs: [] as BrowserTab[] };
        opened.push(entry);
        entry.tabs = await unloader.tabs();
      } catch (error) {
        console.warn("could not check a browser's tabs", error instanceof Error ? error.message : String(error));
      }
    }));
    const candidates = opened.flatMap(({ target, unloader, tabs }) => tabs
      .filter((tab) => !tab.active && !tab.audible && !tab.discarded && !target.keep.includes(tab.targetId))
      .map((tab) => ({ target, unloader, tab })))
      .sort((left, right) => left.tab.usedAt - right.tab.usedAt);
    const holding = new Set<string>();
    let unloaded = 0;
    // Idle pages first. Pages holding work only while memory is critical and they were left long
    // ago. With the limit about to be hit, whatever is left in the background.
    for (const pass of ["idle", "abandoned", "emergency"] as const) {
      for (const { target, unloader, tab } of candidates) {
        const share = shareFor(target);
        if (share < (pass === "idle" ? UNLOAD_TO : pass === "abandoned" ? CRITICAL_AT : EMERGENCY_AT) || unloadedTab(tab.targetId)) continue;
        const lastUsed = Math.max(tab.usedAt, tabUsedAt(tab.targetId));
        const minimumAge = pass === "abandoned" ? ABANDONED_TAB_MS
          : pass === "emergency" || (share >= CRITICAL_AT && !target.busy) ? OLD_TAB_CRITICAL_MS : OLD_TAB_MS;
        if (now - lastUsed < minimumAge || (target.driven && pass !== "emergency")) continue;
        if (pass === "idle" && await unloader.holdsWork(tab.targetId)) { holding.add(tab.targetId); continue; }
        if (pass === "abandoned" && !holding.has(tab.targetId)) continue;
        // The agent may have come back to the tab while it was being checked.
        if (tabUsedAt(tab.targetId) > lastUsed) continue;
        if (!(await unloader.unload(tab))) continue;
        unloaded++;
        // Its process exits a moment later; the next reading should show that.
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    return unloaded;
  } finally {
    for (const { unloader } of opened) unloader.close();
  }
}

/**
 * A new connection for the agent loads every unloaded tab again, all at once. Unload them again
 * before they take their memory back. One that stays loaded (`keep`, the tab in front, or one that
 * would not unload) is recorded as loaded again, so the agent is told when it next goes to it.
 */
export async function unloadAgain(debugPort: number, targetIds: ReadonlySet<string>, keep?: string): Promise<void> {
  let unloader: TabUnloader | undefined;
  const left = new Set(targetIds);
  try {
    unloader = await TabUnloader.open(debugPort);
    // tabs() takes each loaded tab off the record; unload() puts it back.
    for (const tab of await unloader.tabs()) {
      if (!left.delete(tab.targetId) || tab.discarded) continue;
      if (tab.targetId === keep || tab.active || !(await unloader.unload(tab))) markTabReloaded(tab.targetId);
    }
  } catch (error) {
    console.warn("could not unload tabs a new connection loaded", error instanceof Error ? error.message : String(error));
    for (const targetId of left) markTabReloaded(targetId);
  } finally {
    unloader?.close();
  }
}

/** Bring the record of unloaded tabs up to date, for tabs a person loaded again or closed. */
export async function refreshUnloadedTabs(debugPorts: readonly number[]): Promise<void> {
  const known = unloadedTabIds();
  const open = new Set<string>();
  let complete = true;
  await Promise.all(debugPorts.map(async (port) => {
    let unloader: TabUnloader | undefined;
    try {
      unloader = await TabUnloader.open(port);
      for (const tab of await unloader.tabs()) open.add(tab.targetId);
    } catch { complete = false; } finally { unloader?.close(); }
  }));
  // A browser that didn't answer says nothing about whether its tabs are still there.
  if (complete) for (const targetId of known) if (!open.has(targetId)) forgetTab(targetId);
}

/**
 * Note which tab is in front in each browser. Chromium only records when a tab came to the front,
 * so a tab someone worked in for an hour would look an hour old the moment they left it. Also
 * drops what is remembered about tabs that have closed.
 */
export async function noteFrontTabs(debugPorts: readonly number[]): Promise<void> {
  const open = new Set<string>();
  let complete = true;
  await Promise.all(debugPorts.map(async (port) => {
    try {
      // Listed most recently shown first.
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1_500) })).json() as Array<{ id: string; type: string }>;
      const pages = targets.filter((target) => target.type === "page");
      for (const page of pages) open.add(page.id);
      if (pages[0]) markTabUsed(pages[0].id);
    } catch { complete = false; }
  }));
  if (!complete) return;
  for (const targetId of knownTabIds()) if (!open.has(targetId)) { forgetTab(targetId); heldUntil.delete(targetId); }
  for (const targetId of heldUntil.keys()) if (!open.has(targetId)) heldUntil.delete(targetId);
}
