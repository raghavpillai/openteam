// A bot browser closed by the idle sweep reopens with --restore-last-session. The agent's
// reconnected session must find its tabs under the same view IDs, with the same selection.
import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptRestoredTabs, BrowserUseSession } from "../../src/browser/use";
import { openTabs } from "../../src/screen/restore-tabs";
import { CdpConnection } from "../../src/browser/cdp-connection";
import { realBrowserTest, text } from "./real-browser";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("restored tabs are matched by exact URL first, then by page, each once", () => {
  const views = new Map([["view-1", "https://a.test/x?q=1"], ["view-2", "https://a.test/x?q=2"], ["view-3", "https://b.test/"]]);
  const tabs = [{ url: "https://a.test/x?q=2" }, { url: "https://a.test/x?q=3" }, { url: "https://c.test/" }, { url: "https://d.test/" }];
  const adopted = adoptRestoredTabs(views, tabs);
  expect(adopted.get("view-2")).toBe(tabs[0]!);
  expect(adopted.get("view-1")).toBe(tabs[1]!);
  expect(adopted.has("view-3")).toBe(false);
});

test("a lone tab whose page changed as it loaded keeps its ID; two or more are not guessed", () => {
  const views = new Map([["view-1", "https://a.test/orders"], ["view-2", "https://b.test/"]]);
  const redirected = [{ url: "https://b.test/" }, { url: "https://a.test/signin?next=/orders" }, { url: "chrome://newtab/" }];
  expect(adoptRestoredTabs(views, redirected).get("view-1")).toBe(redirected[1]!);
  const two = new Map([["view-1", "https://a.test/orders"], ["view-2", "https://a.test/cart"]]);
  expect(adoptRestoredTabs(two, [{ url: "https://a.test/signin?next=/cart" }, { url: "https://a.test/signin?next=/orders" }]).size).toBe(0);
});

async function launch(profile: string, args: string[]): Promise<{ chrome: ChildProcess; endpoint: string }> {
  await rm(join(profile, "DevToolsActivePort"), { force: true });
  const chrome = spawn(process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE!, [
    "--headless=new", "--no-first-run", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    ...(process.platform === "linux" ? ["--no-sandbox"] : []), ...args,
  ], { stdio: "ignore" });
  let port = "";
  for (let attempt = 0; attempt < 300 && !port; attempt++) {
    port = await readFile(join(profile, "DevToolsActivePort"), "utf8").then(value => value.split("\n")[0]!, () => "");
    if (!port) await sleep(100);
  }
  return { chrome, endpoint: `http://127.0.0.1:${port}` };
}

const views = (session: BrowserUseSession) => {
  const internal = session as unknown as { leasedPages(): Array<{ url(): string }>; idFor(page: unknown): string; currentViewId: string | null };
  return { tabs: internal.leasedPages().map(page => [internal.idFor(page), new URL(page.url()).pathname]), current: internal.currentViewId };
};

realBrowserTest("an agent finds its tabs under the same IDs after the browser reopens with its last session", async () => {
  const root = await mkdtemp(join(tmpdir(), "openteam-restore-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request =>
    new Response(`<title>${new URL(request.url).pathname}</title><h1>Page ${new URL(request.url).pathname}</h1><input name="note">`,
      { headers: { "content-type": "text/html" } }) });
  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  const profile = join(root, "profile");
  let chrome: ChildProcess | undefined;
  try {
    const first = await launch(profile, ["about:blank"]);
    chrome = first.chrome;
    const session = await BrowserUseSession.connect(first.endpoint, join(root, "artifacts"));
    await session.execute("browser_navigate", { url: url("/first") });
    await session.execute("browser_tabs", { action: "new", url: url("/second") });
    await session.execute("browser_tabs", { action: "select", index: 0 });
    const before = views(session);
    expect(before.tabs.map(([, path]) => path)).toEqual(["/first", "/second"]);
    // Chromium writes its session file on a timer; the idle sweep closes long after the last use.
    await sleep(3_000);
    // The idle sweep's close: SIGTERM, which Chromium treats as a normal exit.
    chrome.kill("SIGTERM");
    await new Promise(resolve => chrome!.once("exit", resolve));
    for (let attempt = 0; attempt < 50 && session.connected; attempt++) await sleep(100);
    expect(session.connected).toBe(false);

    const second = await launch(profile, ["--restore-last-session"]);
    chrome = second.chrome;
    const reopened = await session.reconnect(second.endpoint);
    expect(views(reopened)).toEqual(before);
    const listed = text(await reopened.execute("browser_tabs", { action: "list" }));
    expect(listed).toContain("restored with the same IDs");
    expect(listed).toContain("- 0: (current) [/first]");
    // The next call works on the selected, restored tab.
    const snapshot = text(await reopened.execute("browser_snapshot", {}));
    expect(snapshot).toContain("Page /first");
    expect(snapshot).not.toContain("restored with the same IDs");
  } finally {
    chrome?.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

realBrowserTest("reconnecting to a reopened browser loads background tabs as Chromium restores them: no POST sent again, typed text kept", async () => {
  const root = await mkdtemp(join(tmpdir(), "openteam-restore-"));
  let orders = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    const { pathname } = new URL(request.url);
    const html = (body: string) => new Response(`<title>${pathname}</title>${body}`, { headers: { "content-type": "text/html", "cache-control": "no-store" } });
    if (pathname === "/order" && request.method === "POST") return html(`<h1>Order ${++orders}</h1>`);
    if (pathname === "/checkout") return html(`<form method="post" action="/order"><button>Place order</button></form>`);
    return html(`<h1>Page ${pathname}</h1><input id="note">`);
  } });
  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  const profile = join(root, "profile");
  let chrome: ChildProcess | undefined;
  type Internal = { leasedPages(): Array<{ url(): string; click(selector: string): Promise<void>; fill(selector: string, value: string): Promise<void>;
    waitForURL(url: string): Promise<void>; evaluate<T>(code: string): Promise<T> }> };
  try {
    const first = await launch(profile, ["about:blank"]);
    chrome = first.chrome;
    const session = await BrowserUseSession.connect(first.endpoint, join(root, "artifacts"));
    await session.execute("browser_navigate", { url: url("/first") });
    await session.execute("browser_tabs", { action: "new", url: url("/checkout") });
    const checkout = (session as unknown as Internal).leasedPages()[1]!;
    await checkout.click("button");
    await checkout.waitForURL(url("/order"));
    await session.execute("browser_tabs", { action: "new", url: url("/notes") });
    await (session as unknown as Internal).leasedPages()[2]!.fill("#note", "typed before the close");
    await session.execute("browser_tabs", { action: "select", index: 0 });
    expect(orders).toBe(1);
    // Chromium saves typed text with the session a few seconds later (the idle close comes much later).
    await sleep(10_000);
    chrome.kill("SIGTERM");
    await new Promise(resolve => chrome!.once("exit", resolve));
    for (let attempt = 0; attempt < 50 && session.connected; attempt++) await sleep(100);

    const second = await launch(profile, ["--restore-last-session"]);
    chrome = second.chrome;
    const reopened = await session.reconnect(second.endpoint);
    // Chromium shows its own "Confirm Form Resubmission" page in place of the POST result, as it does for a person.
    expect(views(reopened).tabs.map(([id, path]) => [id, path === "/order" ? "/" : path])).toEqual([["view-1", "/first"], ["view-2", "/"], ["view-3", "/notes"]]);
    // The agent goes on to use every tab.
    for (const index of [1, 2]) await reopened.execute("browser_tabs", { action: "select", index });
    const pages = (reopened as unknown as Internal).leasedPages();
    const note = await pages[2]!.evaluate<string>("document.querySelector('#note')?.value ?? ''");
    await sleep(2_000);
    expect(orders).toBe(1);
    expect(note).toBe("typed before the close");
  } finally {
    chrome?.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

realBrowserTest("a back navigation still loading at the close records the page that shows", async () => {
  const root = await mkdtemp(join(tmpdir(), "openteam-restore-"));
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let firstLoads = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    const { pathname } = new URL(request.url);
    // The first page answers once; going back to it (no back/forward cache) waits.
    if (pathname === "/first" && ++firstLoads > 1) await held;
    return new Response(`<title>${pathname}</title><h1>${pathname}</h1>`, { headers: { "content-type": "text/html", "cache-control": "no-store" } });
  } });
  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  let chrome: ChildProcess | undefined;
  try {
    const first = await launch(join(root, "profile"), ["--disable-features=BackForwardCache", "about:blank"]);
    chrome = first.chrome;
    const session = await BrowserUseSession.connect(first.endpoint, join(root, "artifacts"));
    await session.execute("browser_navigate", { url: url("/first") });
    await session.execute("browser_navigate", { url: url("/second") });
    void session.execute("browser_navigate_back", {}).catch(() => undefined);
    for (let attempt = 0; attempt < 50 && firstLoads < 2; attempt++) await sleep(100);
    expect(firstLoads).toBe(2);
    expect(await openTabs(Number(new URL(first.endpoint).port))).toEqual([url("/second")]);
  } finally {
    release();
    chrome?.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

realBrowserTest("after a computer restart the first connection keeps the agent's tab IDs from the saved tabs", async () => {
  const root = await mkdtemp(join(tmpdir(), "openteam-restore-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request =>
    new Response(`<title>${new URL(request.url).pathname}</title>`, { headers: { "content-type": "text/html" } }) });
  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  const profile = join(root, "profile");
  let chrome: ChildProcess | undefined;
  try {
    const first = await launch(profile, ["about:blank"]);
    chrome = first.chrome;
    const session = await BrowserUseSession.connect(first.endpoint, join(root, "artifacts"));
    await session.execute("browser_navigate", { url: url("/a") });
    for (const path of ["/t", "/z"]) await session.execute("browser_tabs", { action: "new", url: url(path) });
    await session.execute("browser_tabs", { action: "close", index: 1 });
    await session.execute("browser_tabs", { action: "new", url: url("/t") });
    await session.execute("browser_tabs", { action: "select", index: 1 });
    const before = views(session);
    const saved = session.savedLease();
    await sleep(3_000);
    chrome.kill("SIGTERM");
    await new Promise(resolve => chrome!.once("exit", resolve));

    const second = await launch(profile, ["--restore-last-session"]);
    chrome = second.chrome;
    // A new process: only the saved tabs are left of the old connection.
    const fresh = await BrowserUseSession.connect(second.endpoint, join(root, "artifacts"), true, undefined,
      { targets: new Map(), urls: new Map(saved.views), selected: saved.selected, nextId: saved.nextId });
    expect(views(fresh)).toEqual(before);
    expect(text(await fresh.execute("browser_tabs", { action: "list" }))).toContain("restored with the same IDs");
    await fresh.execute("browser_tabs", { action: "new", url: url("/n") });
    expect(views(fresh).tabs.at(-1)?.[0]).toBe(`view-${saved.nextId}`);
  } finally {
    chrome?.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

realBrowserTest("a navigation pending on a busy page, back to a page the tab visited, records the page that shows", async () => {
  const root = await mkdtemp(join(tmpdir(), "openteam-restore-"));
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let firstLoads = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    const { pathname } = new URL(request.url);
    if (pathname === "/first" && ++firstLoads > 1) await held;
    return new Response(`<title>${pathname}</title><h1>${pathname}</h1>`, { headers: { "content-type": "text/html", "cache-control": "no-store" } });
  } });
  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  let chrome: ChildProcess | undefined;
  try {
    const first = await launch(join(root, "profile"), ["--disable-features=BackForwardCache", "about:blank"]);
    chrome = first.chrome;
    const session = await BrowserUseSession.connect(first.endpoint, join(root, "artifacts"));
    await session.execute("browser_navigate", { url: url("/first") });
    await session.execute("browser_navigate", { url: url("/second") });
    type Internal = { leasedPages(): Array<{ evaluate(code: string): Promise<unknown> }> };
    // The page stops answering, and a new navigation to /first is left pending.
    await (session as unknown as Internal).leasedPages()[0]!.evaluate("setTimeout(() => { for (;;) {} }, 300)");
    await sleep(600);
    void session.execute("browser_navigate", { url: url("/first") }).catch(() => undefined);
    for (let attempt = 0; attempt < 50 && firstLoads < 2; attempt++) await sleep(100);
    expect(firstLoads).toBe(2);
    const port = Number(new URL(first.endpoint).port);
    expect(await openTabs(port, session.committedUrls())).toEqual([url("/second")]);
  } finally {
    release();
    chrome?.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

const crashPages = async (endpoint: string) => {
  const { webSocketDebuggerUrl } = await (await fetch(`${endpoint}/json/version`)).json() as { webSocketDebuggerUrl: string };
  const cdp = await CdpConnection.connect(webSocketDebuggerUrl, 5_000);
  try {
    const { targetInfos } = await cdp.call<{ targetInfos: Array<{ targetId: string; type: string }> }>("Target.getTargets");
    for (const { targetId } of targetInfos.filter(target => target.type === "page")) {
      const { sessionId } = await cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      await cdp.call("Page.crash", {}, sessionId).catch(() => undefined);
    }
  } finally { cdp.close(); }
};

for (const path of ["reconnect", "first connection"] as const)
  realBrowserTest(`a restored tab that crashed before the agent came back is reloaded (${path})`, async () => {
    const root = await mkdtemp(join(tmpdir(), "openteam-restore-"));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request =>
      new Response(`<title>${new URL(request.url).pathname}</title><h1>Page ${new URL(request.url).pathname}</h1>`, { headers: { "content-type": "text/html" } }) });
    const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
    const profile = join(root, "profile");
    let chrome: ChildProcess | undefined;
    try {
      const first = await launch(profile, ["about:blank"]);
      chrome = first.chrome;
      const session = await BrowserUseSession.connect(first.endpoint, join(root, "artifacts"));
      await session.execute("browser_navigate", { url: url("/first") });
      await session.execute("browser_tabs", { action: "new", url: url("/second") });
      const before = views(session);
      const saved = session.savedLease();
      await sleep(3_000);
      chrome.kill("SIGTERM");
      await new Promise(resolve => chrome!.once("exit", resolve));
      for (let attempt = 0; attempt < 50 && session.connected; attempt++) await sleep(100);

      const second = await launch(profile, ["--restore-last-session"]);
      chrome = second.chrome;
      // Opened from the desktop panel, say: the tabs load, then their page processes die.
      await sleep(5_000);
      await crashPages(second.endpoint);
      await sleep(1_000);
      const started = Date.now();
      // After a computer restart only the saved tabs are left of the old connection.
      const reopened = path === "reconnect" ? await session.reconnect(second.endpoint)
        : await BrowserUseSession.open(second.endpoint, join(root, "artifacts"),
          { targets: new Map(), urls: new Map(saved.views), selected: saved.selected, nextId: saved.nextId });
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(views(reopened).tabs).toEqual(before.tabs);
      const listed = text(await reopened.execute("browser_tabs", { action: "list" }));
      expect(listed).toContain("crashed and was reloaded");
      // Every tab is back on its own page, including one opened as a new (blank) tab first.
      for (const path of ["/first", "/second"]) expect(listed).toContain(`[${path}](${url(path)})`);
      expect(text(await reopened.execute("browser_snapshot", {}))).toContain("Page /");
    } finally {
      chrome?.kill("SIGKILL");
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }, 150_000);

realBrowserTest("a first connection leaves restored tabs that are still loading alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "openteam-restore-"));
  let delay = 0;
  const loads: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    const { pathname } = new URL(request.url);
    if (pathname === "/favicon.ico") return new Response(null, { status: 404 });
    loads.push(pathname);
    await sleep(delay);
    return new Response(`<title>${pathname}</title><input id="note">`, { headers: { "content-type": "text/html", "cache-control": "no-store" } });
  } });
  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  const paths = ["/1", "/2", "/3", "/4", "/5", "/6"];
  let chrome: ChildProcess | undefined;
  type Internal = { leasedPages(): Array<{ fill(selector: string, value: string): Promise<void>; evaluate(code: string): Promise<string> }> };
  const pages = (session: BrowserUseSession) => (session as unknown as Internal).leasedPages();
  try {
    const first = await launch(join(root, "profile"), ["about:blank"]);
    chrome = first.chrome;
    const session = await BrowserUseSession.connect(first.endpoint, join(root, "artifacts"));
    await session.execute("browser_navigate", { url: url(paths[0]!) });
    for (const path of paths.slice(1)) await session.execute("browser_tabs", { action: "new", url: url(path) });
    for (const page of pages(session)) await page.fill("#note", "typed before the close");
    await sleep(10_000);
    chrome.kill("SIGTERM");
    await new Promise(resolve => chrome!.once("exit", resolve));

    // Connecting takes longer than the check for crashed tabs waits. Reloading would lose the typed text.
    delay = 5_000;
    loads.length = 0;
    const second = await launch(join(root, "profile"), ["--restore-last-session"]);
    chrome = second.chrome;
    const fresh = await BrowserUseSession.open(second.endpoint, join(root, "artifacts"));
    expect(text(await fresh.execute("browser_tabs", { action: "list" }))).not.toContain("crashed");
    for (const page of pages(fresh)) expect(await page.evaluate("document.querySelector('#note').value")).toBe("typed before the close");
    expect(loads.sort()).toEqual(paths);
  } finally {
    chrome?.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 150_000);

realBrowserTest("a crashed tab showing a form submission is loaded again without sending the form", async () => {
  const root = await mkdtemp(join(tmpdir(), "openteam-restore-"));
  let orders = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    const { pathname } = new URL(request.url);
    const html = (body: string) => new Response(`<title>${pathname}</title>${body}`, { headers: { "content-type": "text/html", "cache-control": "no-store" } });
    if (pathname === "/order" && request.method === "POST") return html(`<h1>Order ${++orders}</h1>`);
    return html(`<form method="post" action="/order"><button>Place order</button></form>`);
  } });
  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  let chrome: ChildProcess | undefined;
  try {
    const first = await launch(join(root, "profile"), ["about:blank"]);
    chrome = first.chrome;
    const session = await BrowserUseSession.connect(first.endpoint, join(root, "artifacts"));
    await session.execute("browser_navigate", { url: url("/checkout") });
    type Internal = { leasedPages(): Array<{ click(selector: string): Promise<void>; waitForURL(url: string): Promise<void> }> };
    const page = (session as unknown as Internal).leasedPages()[0]!;
    await page.click("button");
    await page.waitForURL(url("/order"));
    expect(orders).toBe(1);
    await crashPages(first.endpoint);
    for (let attempt = 0; attempt < 50 && session.connected; attempt++) await sleep(100);
    expect(session.connected).toBe(false);
    const revived = await session.reconnect(first.endpoint);
    const listed = text(await revived.execute("browser_tabs", { action: "list" }));
    expect(listed).toContain("crashed and was reloaded");
    expect(listed).toContain("was not sent again");
    await sleep(1_000);
    expect(orders).toBe(1);
    // The tab keeps its history: going back reaches the form.
    expect(text(await revived.execute("browser_navigate_back", {}))).toContain("/checkout");
  } finally {
    chrome?.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

realBrowserTest("a restored order page that crashes is loaded again without sending the order", async () => {
  const root = await mkdtemp(join(tmpdir(), "openteam-restore-"));
  let orders = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    const { pathname } = new URL(request.url);
    const html = (body: string) => new Response(`<title>${pathname}</title>${body}`, { headers: { "content-type": "text/html", "cache-control": "no-store" } });
    if (pathname === "/order" && request.method === "POST") return html(`<h1>Order ${++orders}</h1>`);
    return html(`<form method="post" action="/order"><button>Place order</button></form>`);
  } });
  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  const profile = join(root, "profile");
  let chrome: ChildProcess | undefined;
  try {
    const first = await launch(profile, ["about:blank"]);
    chrome = first.chrome;
    const session = await BrowserUseSession.connect(first.endpoint, join(root, "artifacts"));
    await session.execute("browser_navigate", { url: url("/checkout") });
    type Internal = { leasedPages(): Array<{ click(selector: string): Promise<void>; waitForURL(url: string): Promise<void> }> };
    const page = (session as unknown as Internal).leasedPages()[0]!;
    await page.click("button");
    await page.waitForURL(url("/order"));
    await sleep(3_000);
    chrome.kill("SIGTERM");
    await new Promise(resolve => chrome!.once("exit", resolve));
    for (let attempt = 0; attempt < 50 && session.connected; attempt++) await sleep(100);

    const second = await launch(profile, ["--restore-last-session"]);
    chrome = second.chrome;
    await sleep(5_000);
    await crashPages(second.endpoint);
    await sleep(1_000);
    const revived = await session.reconnect(second.endpoint);
    expect(text(await revived.execute("browser_tabs", { action: "list" }))).toContain("was not sent again");
    await sleep(1_000);
    expect(orders).toBe(1);
  } finally {
    chrome?.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 150_000);
