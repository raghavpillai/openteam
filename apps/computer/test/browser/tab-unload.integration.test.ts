// Unloading background tabs for memory, against a real headed Chromium (extensions and tab
// unloading need a window). Run on Linux with a DISPLAY and OPENTEAM_BROWSER_TEST_EXECUTABLE.
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BrowserBroker } from "../../src/browser/broker";
import { forgetTab, knownTabIds, tabUsedAt, unloadedTabIds } from "../../src/browser/unloaded-tabs";
import { BrowserUseSession } from "../../src/browser/use";
import { noteFrontTabs, refreshUnloadedTabs, TAB_UNLOAD_FEATURE, unloadTabs, type UnloadTarget } from "../../src/screen/tab-unload";
import { text } from "./real-browser";

const enabled = Boolean(process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE && process.env.DISPLAY);
const extension = process.env.OPENTEAM_TAB_EXTENSION ?? resolve(import.meta.dir, "../../../../docker/browser-extensions/openteam-tabs");
const HOUR = 3600_000;

async function withBrowser(run: (s: { port: number; endpoint: string; root: string; url: (path: string, host?: string) => string; hits: Map<string, number>; target: UnloadTarget }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "openteam-unload-"));
  const hits = new Map<string, number>();
  const server = Bun.serve({
    hostname: "0.0.0.0", port: 0, websocket: { message() {} },
    fetch(request, self) {
      const path = new URL(request.url).pathname;
      if (path === "/ws") return self.upgrade(request) ? undefined : new Response("no", { status: 400 });
      hits.set(path, (hits.get(path) ?? 0) + 1);
      const extra = path === "/chat" || path === "/widget-frame" ? `<script>window.socket = new WebSocket("ws://" + location.host + "/ws")</script>`
        : path === "/pay" ? `<iframe src="http://localhost:${self.port}/card"></iframe>`
        : path === "/support" ? `<iframe src="http://localhost:${self.port}/widget-frame"></iframe>` : "";
      return new Response(`<link rel="icon" href="data:,"><title>Page ${path}</title><h1>Content ${path}</h1><input aria-label="Name" id="name"><button>Go</button>${extra}`, { headers: { "content-type": "text/html" } });
    },
  });
  const chrome = spawn(process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE!, [
    "--no-sandbox", "--test-type", "--no-first-run", "--site-per-process", `--user-data-dir=${join(root, "profile")}`, "--remote-debugging-port=0",
    "--remote-allow-origins=*", `--load-extension=${extension}`, `--enable-features=${TAB_UNLOAD_FEATURE}`, "--disable-features=Translate,BackForwardCache", "about:blank",
  ], { stdio: "ignore" });
  try {
    let port = 0;
    for (let attempt = 0; attempt < 300 && !port; attempt++) {
      port = Number(await readFile(join(root, "profile", "DevToolsActivePort"), "utf8").then((value) => value.split("\n")[0], () => "0"));
      if (!port) await Bun.sleep(100);
    }
    await run({ port, endpoint: `http://127.0.0.1:${port}`, root, hits, url: (path, host = "127.0.0.1") => `http://${host}:${server.port}${path}`,
      target: { debugPort: port, busy: false, keep: [], share: () => null } });
  } finally {
    chrome.kill("SIGKILL");
    server.stop(true);
    for (const id of knownTabIds()) forgetTab(id);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

const open = async (session: BrowserUseSession, url: string) => text(await session.execute("browser_tabs", { action: "new", url }));
const titles = async (session: BrowserUseSession) => text(await session.execute("browser_tabs", { action: "list" }));

test.skipIf(!enabled)("an old background tab is unloaded under pressure and loads again when the agent uses it", () => withBrowser(async ({ port, endpoint, root, url, hits, target }) => {
  const broker = new BrowserBroker(join(root, "authority"));
  const session = await BrowserUseSession.open(endpoint, root);
  try {
    for (const path of ["/one", "/two", "/three"]) await open(session, url(path));
    await broker.attach("bot", port, join(root, "profile"));
    // Memory is fine, or the tabs are recent: nothing happens.
    expect(await unloadTabs([target], () => 0.5, Date.now() + HOUR)).toBe(0);
    expect(await unloadTabs([target], () => 0.8)).toBe(0);
    // It stops as soon as memory is back under the lower mark: one tab is enough here.
    expect(await unloadTabs([target], () => unloadedTabIds().length ? 0.6 : 0.8, Date.now() + HOUR)).toBe(1);
    expect(unloadedTabIds()).toHaveLength(1);
    // A browser the bot's own script drives is left alone below an emergency.
    expect(await unloadTabs([{ ...target, driven: true }], () => 0.8, Date.now() + HOUR)).toBe(0);
    await unloadTabs([target], () => 0.8, Date.now() + HOUR);
    expect(unloadedTabIds().length).toBeGreaterThanOrEqual(2);

    // The list still names every tab, at once, without loading any.
    const started = performance.now();
    const list = await titles(session);
    expect(performance.now() - started).toBeLessThan(1_500);
    for (const path of ["/one", "/two", "/three"]) expect(list).toContain(`[Page ${path}](${url(path)})`);
    expect(hits.get("/one")).toBe(1);
    // The session and the sign-in sharing attached to this browser stay up with unloaded tabs open.
    await Bun.sleep(3_500);
    expect(session.connected).toBe(true);
    expect(hits.get("/one")).toBe(1);

    const index = list.split("\n").find((line) => line.includes("/one"))!.match(/- (\d+):/)![1]!;
    const selected = text(await session.execute("browser_tabs", { action: "select", index: Number(index) }));
    expect(selected).toContain("had been unloaded to save memory and was loaded again");
    expect(text(await session.execute("browser_snapshot", {}))).toContain("Content /one");
    // A script that looks through the tabs finds them all loaded.
    const beforeScript = Date.now();
    const script = text(await session.execute("browser_run_code", { code: "async (page) => Promise.all(page.context().pages().map(p => p.title()))" }));
    for (const path of ["/one", "/two", "/three"]) expect(script).toContain(`Page ${path}`);
    expect(unloadedTabIds().length).toBeLessThanOrEqual(1);
    // Being shown to a script is not use. The tabs it loaded are as old as they were before, so
    // they go again; the tab the agent went to itself is recent and stays.
    expect(await unloadTabs([target], () => 0.8, beforeScript + 10 * 60_000 - 1_000)).toBeGreaterThanOrEqual(1);
    const one = (await (await fetch(`${endpoint}/json/list`)).json() as Array<{ id: string; url: string }>).find((tab) => tab.url === url("/one"))!.id;
    expect(unloadedTabIds()).not.toContain(one);
  } finally {
    await broker.detach("bot");
    session.retire();
  }
}), 120_000);

test.skipIf(!enabled)("tabs holding typed text, a live connection or a waiting form stay loaded until memory is critical", () => withBrowser(async ({ port, endpoint, root, url, hits, target }) => {
  const session = await BrowserUseSession.open(endpoint, root);
  const sessions = [session];
  try {
    const id = async (path: string) => (await (await fetch(`${endpoint}/json/list`)).json() as Array<{ id: string; url: string }>).find((tab) => tab.url === url(path))!.id;
    // A page that has just loaded reads as live for two minutes. Forgetting its requests leaves
    // only what the test is about (typed text, a socket) to keep it.
    const settle = () => session.execute("browser_run_code", { code: "async (page) => { await page.evaluate(() => performance.clearResourceTimings()); }" });
    await open(session, url("/typed"));
    await session.execute("browser_run_code", { code: "async (page) => { await page.locator('#name').fill('Alice'); }" });
    await settle();
    await open(session, url("/pay"));
    await session.execute("browser_run_code", { code: "async (page) => { await page.frameLocator('iframe').locator('#name').fill('4242'); }" });
    await settle();
    await open(session, url("/chat"));
    await settle();
    // A support widget: the socket is in another site's frame, not in the page itself.
    await open(session, url("/support"));
    await session.execute("browser_run_code", { code: "async (page) => { await page.frameLocator('iframe').locator('h1').waitFor(); }" });
    await settle();
    await open(session, url("/form"));
    await open(session, url("/plain"));
    await settle();
    await open(session, url("/front"));
    const held = ["/typed", "/pay", "/chat", "/support"];
    const guarded = { ...target, keep: [await id("/form")] };
    const loaded = async (paths: string[], expected: boolean) => { for (const path of paths) expect([path, unloadedTabIds().includes(await id(path))]).toEqual([path, !expected]); };

    // Near the limit a busy bot's tabs keep the longer grace period; an idle bot's do not.
    const fiveMinutes = Date.now() + 5 * 60_000;
    expect(await unloadTabs([{ ...guarded, busy: true }], () => 0.9, fiveMinutes)).toBe(0);
    await unloadTabs([guarded], () => 0.9, fiveMinutes);
    await loaded(["/plain"], false);
    // Tabs holding work, the waiting form and the tab in front all stay, however long they were left
    // short of half an hour.
    await loaded([...held, "/form", "/front"], true);

    // Left for an hour with memory critical, the tabs holding work go too. Never the form or the front tab.
    await unloadTabs([guarded], () => 0.9, Date.now() + HOUR);
    await loaded(held, false);
    await loaded(["/form", "/front"], true);

    // A person clicks an unloaded tab: the next sweep notices it is loaded.
    const plain = await id("/plain");
    await fetch(`${endpoint}/json/activate/${plain}`);
    await Bun.sleep(1_500);
    await refreshUnloadedTabs([target.debugPort]);
    expect(unloadedTabIds()).not.toContain(plain);
    // The tab in front counts as in use for as long as it stays there, not only from when it was opened.
    await noteFrontTabs([port]);
    expect(Date.now() - tabUsedAt(plain)).toBeLessThan(2_000);

    // A script runs over its own new connection. Attaching one to an unloaded tab would load it again,
    // so every script call would undo the unloading: the script leaves those tabs alone.
    const before = unloadedTabIds();
    expect(before.length).toBeGreaterThanOrEqual(4);
    const requests = hits.get("/typed");
    expect(text(await session.execute("browser_run_code", { code: "async (page) => page.title()" }))).toContain("Page /front");
    await Bun.sleep(500);
    await refreshUnloadedTabs([target.debugPort]);
    expect(unloadedTabIds().sort()).toEqual([...before].sort());
    expect(hits.get("/typed")).toBe(requests);
    // The unloaded tabs are still the agent's tabs afterwards.
    expect(await titles(session)).toContain("Page /typed");

    // A new connection for the agent itself would load them all, at once. They are unloaded again
    // straight away, and the agent is told when it goes back to one.
    const next = await session.reconnect(endpoint);
    sessions.push(next);
    expect(unloadedTabIds().sort()).toEqual([...before].sort());
    await refreshUnloadedTabs([target.debugPort]);
    expect(unloadedTabIds().sort()).toEqual([...before].sort());
    const list = await titles(next);
    expect(list).toContain("Page /typed");
    const index = list.split("\n").find((line) => line.includes("/typed"))!.match(/- (\d+):/)![1]!;
    expect(text(await next.execute("browser_tabs", { action: "select", index: Number(index) }))).toContain("had been unloaded to save memory and was loaded again");
    expect(text(await next.execute("browser_snapshot", {}))).toContain("Content /typed");

    // The tab the agent is on stays loaded through a new connection, and the agent is told it loaded again.
    await fetch(`${endpoint}/json/activate/${plain}`);
    await Bun.sleep(500);
    await unloadTabs([target], () => 0.95, Date.now() + HOUR);
    expect(unloadedTabIds()).toContain(await id("/typed"));
    const last = await next.reconnect(endpoint);
    sessions.push(last);
    expect(unloadedTabIds()).not.toContain(await id("/typed"));
    const snapshot = text(await last.execute("browser_snapshot", {}));
    expect(snapshot).toContain("had been unloaded to save memory and was loaded again");
    expect(snapshot).toContain("Content /typed");
  } finally {
    for (const open of sessions) open.retire();
  }
}), 180_000);

test.skipIf(!enabled)("with the limit about to be hit, a background tab left two minutes is unloaded whatever it holds", () => withBrowser(async ({ endpoint, root, url, target }) => {
  const session = await BrowserUseSession.open(endpoint, root);
  try {
    const id = async (path: string) => (await (await fetch(`${endpoint}/json/list`)).json() as Array<{ id: string; url: string }>).find((tab) => tab.url === url(path))!.id;
    await open(session, url("/typed"));
    await session.execute("browser_run_code", { code: "async (page) => { await page.locator('#name').fill('Alice'); }" });
    await open(session, url("/form"));
    await open(session, url("/front"));
    const guarded = { ...target, busy: true, driven: true, keep: [await id("/form")] };
    const threeMinutes = Date.now() + 3 * 60_000;
    // Critical is not enough for a tab with typed text left three minutes.
    expect(await unloadTabs([guarded], () => 0.9, threeMinutes)).toBe(0);
    expect(await unloadTabs([guarded], () => 0.95, Date.now() + 60_000)).toBe(0);
    // The typed tab and the blank one the browser opened with; not the waiting form or the front tab.
    expect(await unloadTabs([guarded], () => 0.95, threeMinutes)).toBe(2);
    expect(unloadedTabIds()).toContain(await id("/typed"));
    expect(unloadedTabIds()).not.toContain(await id("/form"));
    expect(unloadedTabIds()).not.toContain(await id("/front"));
    // The agent goes back to it: the page loads again and says what may be gone.
    const list = await titles(session);
    const index = list.split("\n").find((line) => line.includes("/typed"))!.match(/- (\d+):/)![1]!;
    const selected = text(await session.execute("browser_tabs", { action: "select", index: Number(index) }));
    expect(selected).toContain("Anything typed into it");
  } finally {
    session.retire();
  }
}), 120_000);
