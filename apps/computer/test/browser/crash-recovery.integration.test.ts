// A renderer crash must not leave the shared browser session broken: Playwright
// never revives a crashed Page, and a new connection hangs while the crashed
// tab is open. Runs against a real Chromium reached over its CDP endpoint.
import { expect } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserUseSession } from "../../src/browser/use";
import { realBrowserTest, text } from "./real-browser";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let chromePid = 0;

/** Ends every page renderer of the test browser with SIGTERM, which Chrome reports as "Error code: 15". */
function killRenderers(): number {
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  const processes = execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="]).toString().split("\n")
    .map(line => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(match => match !== null)
    .map(match => ({ pid: Number(match[1]), ppid: Number(match[2]), args: match[3]! }));
  // Linux renderers hang off the zygote, and a distro launcher may wrap the browser, so search every descendant.
  const tree = new Set([chromePid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of processes) if (tree.has(entry.ppid) && !tree.has(entry.pid)) { tree.add(entry.pid); grew = true; }
  }
  const renderers = processes.filter(entry => tree.has(entry.pid) && entry.args.includes("--type=renderer") && !entry.args.includes("--extension-process"));
  for (const entry of renderers) process.kill(entry.pid, "SIGTERM");
  return renderers.length;
}

async function withChrome(run: (endpoint: string, root: string, url: (path: string, host?: string) => string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "openteam-crash-"));
  const server: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request): Response => {
    const path = new URL(request.url).pathname;
    const frames = (hosts: string[]): string => hosts.map(host => `<iframe src="http://${host}:${server.port}/frame"></iframe>`).join("");
    const html: string = path === "/frame" ? `<p>frame content</p><script>new Worker(URL.createObjectURL(new Blob(["setInterval(()=>postMessage(1),300)"])))</script>`
      : path === "/busy" ? `<title>Busy</title><h1>Busy content</h1>${frames(["localhost", "127.0.0.2", "localhost"])}
        <script>new Worker(URL.createObjectURL(new Blob(["setInterval(()=>postMessage(1),200)"])));
        // Ad-style frames keep arriving after load, and therefore after the reload.
        for (const ms of [500, 1500, 3000]) setTimeout(() => document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(frames(["127.0.0.2"]))}), ms);</script>`
      : `<title>Crash lab</title><h1>Main content</h1>${frames(["localhost"])}`;
    return new Response(html, { headers: { "content-type": "text/html" } });
  } });
  const profile = join(root, "profile");
  const chrome = spawn(process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE!, [
    "--headless=new", "--no-first-run", "--site-per-process", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    ...(process.platform === "linux" ? ["--no-sandbox"] : []), "about:blank",
  ], { stdio: "ignore" });
  chromePid = chrome.pid!;
  try {
    let port = "";
    for (let attempt = 0; attempt < 300 && !port; attempt++) {
      port = await readFile(join(profile, "DevToolsActivePort"), "utf8").then(value => value.split("\n")[0]!, () => "");
      if (!port) await sleep(100);
    }
    await run(`http://127.0.0.1:${port}`, root, (path, host = "127.0.0.1") => `http://${host}:${server.port}${path}`);
  } finally {
    chrome.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

async function pageTarget(endpoint: string): Promise<string> {
  const targets = await (await fetch(`${endpoint}/json/list`)).json() as Array<{ id: string; type: string; url: string }>;
  return targets.find(target => target.type === "page" && target.url.startsWith("http"))!.id;
}

/** Crashes a tab's renderer from outside the session, as a sad tab happens. */
async function crash(endpoint: string, targetId: string) {
  const { webSocketDebuggerUrl } = await (await fetch(`${endpoint}/json/version`)).json() as { webSocketDebuggerUrl: string };
  const socket = new WebSocket(webSocketDebuggerUrl);
  // Resolve once Chrome itself reports the renderer gone.
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome did not report the crash")), 15_000);
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId, flatten: true } }));
    socket.onmessage = event => {
      const message = JSON.parse(String(event.data));
      if (message.method === "Inspector.targetCrashed") { clearTimeout(timer); resolve(); }
      if (message.id !== 1) return;
      socket.send(JSON.stringify({ id: 2, sessionId: message.result.sessionId, method: "Inspector.enable" }));
      socket.send(JSON.stringify({ id: 3, sessionId: message.result.sessionId, method: "Page.crash" }));
    };
  });
  socket.close();
}

async function untilDisconnected(session: BrowserUseSession) {
  for (let attempt = 0; attempt < 150 && session.connected; attempt++) await sleep(100);
  expect(session.connected).toBeFalse();
}

const runCode = async (session: BrowserUseSession, code: string) => {
  const result = await session.execute("browser_run_code", { code });
  const parts = result.content.filter(part => part.type === "text").map(part => (part as { text: string }).text);
  return { notices: parts.slice(0, -1), payload: JSON.parse(parts.at(-1)!) };
};

realBrowserTest("a crashed tab is reloaded and the session recovers, including cross-origin frames", async () => {
  await withChrome(async (endpoint, root, url) => {
    const stale = await BrowserUseSession.connect(endpoint, root, true, root);
    await stale.execute("browser_navigate", { url: url("/") });
    expect(text(await stale.execute("browser_snapshot", {}))).toContain("Main content");
    const target = await pageTarget(endpoint);

    await crash(endpoint, target);
    await untilDisconnected(stale);
    await expect(stale.execute("browser_snapshot", {})).rejects.toThrow("The browser tab crashed");

    // browserSession() in tools.ts takes this path once `connected` is false.
    const session = await stale.reconnect(endpoint);
    expect(session.connected).toBeTrue();
    const snapshot = text(await session.execute("browser_snapshot", {}));
    expect(snapshot).toContain(`A browser tab crashed and was reloaded (${url("/")})`);
    expect(snapshot).toContain("Main content");
    expect(await pageTarget(endpoint)).toBe(target);

    const script = await runCode(session, "async (page) => [await page.title(), await page.frameLocator('iframe').locator('p').innerText({ timeout: 5000 })]");
    expect(script.notices).toEqual([]);
    expect(script.payload.result).toEqual(["Crash lab", "frame content"]);
    // The notice is shown once.
    expect(text(await session.execute("browser_snapshot", {}))).not.toContain("crashed");
  });
}, 120_000);

realBrowserTest("a first connection reloads a tab that crashed before it arrived", async () => {
  await withChrome(async (endpoint, root, url) => {
    const earlier = await BrowserUseSession.connect(endpoint, root, true, root);
    await earlier.execute("browser_navigate", { url: url("/") });
    const target = await pageTarget(endpoint);
    await crash(endpoint, target);
    await untilDisconnected(earlier);
    earlier.retire();

    // A new worker has no earlier session to reconnect. Unrepaired, this waits 30 s and fails.
    const started = Date.now();
    const session = await BrowserUseSession.connect(endpoint, root, true, root);
    expect(Date.now() - started).toBeLessThan(20_000);
    const snapshot = text(await session.execute("browser_snapshot", {}));
    expect(snapshot).toContain(`A browser tab crashed and was reloaded (${url("/")})`);
    expect(snapshot).toContain("Main content");
    expect(await pageTarget(endpoint)).toBe(target);
  });
}, 120_000);

realBrowserTest("workers connecting at different moments after a crash all get a working tab", async () => {
  await withChrome(async (endpoint, root, url) => {
    const earlier = await BrowserUseSession.connect(endpoint, root, true, root);
    await earlier.execute("browser_navigate", { url: url("/") });
    await crash(endpoint, await pageTarget(endpoint));
    await untilDisconnected(earlier);
    earlier.retire();

    // The later ones are already attaching when the first reloads the tab.
    const workers = await Promise.all([0, 1_500, 2_900].map(async delay => {
      await sleep(delay);
      return BrowserUseSession.connect(endpoint, root, true, root);
    }));
    for (const worker of workers) expect(text(await worker.execute("browser_snapshot", {}))).toContain("Main content");
  });
}, 120_000);

realBrowserTest("browser_run_code fails fast while a crashed tab is still open", async () => {
  await withChrome(async (endpoint, root, url) => {
    const session = await BrowserUseSession.connect(endpoint, root, true, root);
    await session.execute("browser_navigate", { url: url("/") });
    await crash(endpoint, await pageTarget(endpoint));
    await untilDisconnected(session);
    // Without the bound this hits the generic 30 s script limit instead.
    const { payload } = await runCode(session, "async (page) => page.title()");
    expect(payload.error.message).toContain("Could not attach to the browser within 10 seconds");
  });
}, 120_000);

realBrowserTest("a tab that crashes again soon after its reload is closed instead of reloaded", async () => {
  await withChrome(async (endpoint, root, url) => {
    const first = await BrowserUseSession.connect(endpoint, root, true, root);
    await first.execute("browser_navigate", { url: url("/") });
    const target = await pageTarget(endpoint);
    await crash(endpoint, target);
    await untilDisconnected(first);
    const second = await first.reconnect(endpoint);
    expect(text(await second.execute("browser_snapshot", {}))).toContain("was reloaded");

    await crash(endpoint, target);
    await untilDisconnected(second);
    const third = await second.reconnect(endpoint);
    const snapshot = text(await third.execute("browser_snapshot", {}));
    expect(snapshot).toContain("crashed again within 5 minutes of being reloaded, so it was closed instead");
    const targets = await (await fetch(`${endpoint}/json/list`)).json() as Array<{ id: string }>;
    expect(targets.some(entry => entry.id === target)).toBeFalse();
    // It was the only tab, and the browser is still open for the bot to keep browsing.
    await third.execute("browser_navigate", { url: url("/") });
    expect(text(await third.execute("browser_snapshot", {}))).toContain("Main content");
  });
}, 120_000);

/** A TCP proxy to Chrome that accepts the listed DevTools WebSocket upgrades (1-based) and never answers them. */
async function stallingProxy(endpoint: string, stalled: number[]) {
  const net = require("node:net") as typeof import("node:net");
  const target = new URL(endpoint);
  let upgrades = 0;
  const server = net.createServer(client => {
    client.once("data", first => {
      client.pause(); // Keep later chunks buffered until the pipe below is attached.
      if (/upgrade: websocket/i.test(first.toString("latin1")) && stalled.includes(++upgrades))
        return; // Hold the socket open and never answer, as Chrome did after a crash.
      const upstream = net.connect(Number(target.port), target.hostname, () => {
        upstream.write(first);
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const { webSocketDebuggerUrl } = await (await fetch(`${endpoint}/json/version`)).json() as { webSocketDebuggerUrl: string };
  return { endpoint: webSocketDebuggerUrl.replace(`:${target.port}/`, `:${port}/`), stop: () => { server.close(); } };
}

realBrowserTest("reconnect gives up on a DevTools socket that never answers and connects on a fresh one", async () => {
  await withChrome(async (endpoint, root, url) => {
    const stale = await BrowserUseSession.connect(endpoint, root, true, root);
    await stale.execute("browser_navigate", { url: url("/") });
    await crash(endpoint, await pageTarget(endpoint));
    await untilDisconnected(stale);
    // Chrome names the proxy in webSocketDebuggerUrl, so upgrade 1 is the raw
    // CDP socket that reloads the tab and upgrade 2 is Playwright's first attempt.
    const proxy = await stallingProxy(endpoint, [2]);
    try {
      const started = Date.now();
      const session = await stale.reconnect(proxy.endpoint);
      // The stuck first attempt is abandoned at Playwright's 30 s and a fresh socket connects.
      expect(Date.now() - started).toBeGreaterThanOrEqual(29_000);
      expect(Date.now() - started).toBeLessThan(55_000);
      expect(text(await session.execute("browser_snapshot", {}))).toContain("Main content");
    } finally { proxy.stop(); }
  });
}, 120_000);

realBrowserTest("a stuck DevTools socket during the reload is retried, so the tab is still revived", async () => {
  await withChrome(async (endpoint, root, url) => {
    const stale = await BrowserUseSession.connect(endpoint, root, true, root);
    await stale.execute("browser_navigate", { url: url("/") });
    await crash(endpoint, await pageTarget(endpoint));
    await untilDisconnected(stale);
    const proxy = await stallingProxy(endpoint, [1]);
    try {
      const session = await stale.reconnect(proxy.endpoint);
      const snapshot = text(await session.execute("browser_snapshot", {}));
      expect(snapshot).toContain("was reloaded");
      expect(snapshot).toContain("Main content");
    } finally { proxy.stop(); }
  });
}, 120_000);

realBrowserTest("a tab that crashed while the session was disconnected is found and reloaded on reconnect", async () => {
  await withChrome(async (endpoint, root, url) => {
    const stale = await BrowserUseSession.connect(endpoint, root, true, root);
    await stale.execute("browser_navigate", { url: url("/") });
    // The connection drops first, so this session never sees the crash event.
    await (stale as unknown as { browser: { close(): Promise<void> } }).browser.close();
    expect(stale.connected).toBeFalse();
    const target = await pageTarget(endpoint);
    await crash(endpoint, target);
    const session = await stale.reconnect(endpoint);
    const snapshot = text(await session.execute("browser_snapshot", {}));
    expect(snapshot).toContain(`A browser tab crashed and was reloaded (${url("/")})`);
    expect(snapshot).toContain("Main content");
    expect(await pageTarget(endpoint)).toBe(target);
  });
}, 120_000);

realBrowserTest("a SIGTERM renderer exit on a busy page with late cross-origin frames recovers end to end", async () => {
  await withChrome(async (endpoint, root, url) => {
    const stale = await BrowserUseSession.connect(endpoint, root, true, root);
    await stale.execute("browser_navigate", { url: url("/busy") });
    await sleep(3500);
    const target = await pageTarget(endpoint);
    expect(killRenderers()).toBeGreaterThan(0);
    await untilDisconnected(stale);
    const session = await stale.reconnect(endpoint);
    const snapshot = text(await session.execute("browser_snapshot", {}));
    expect(snapshot).toContain("was reloaded");
    expect(snapshot).toContain("Busy content");
    expect(await pageTarget(endpoint)).toBe(target);
    await sleep(3500); // let the late frames attach to the reloaded tab
    for (let run = 0; run < 2; run++) {
      const started = Date.now();
      const script = await runCode(session, "async (page) => [await page.title(), await page.frameLocator('iframe').first().locator('p').innerText({ timeout: 5000 }), page.frames().length]");
      expect(script.payload.error).toBeUndefined();
      expect(script.payload.result.slice(0, 2)).toEqual(["Busy", "frame content"]);
      expect(script.payload.result[2]).toBeGreaterThanOrEqual(5);
      expect(Date.now() - started).toBeLessThan(30_000);
    }
    expect(text(await session.execute("browser_navigate", { url: url("/busy") }))).toContain("Busy");
  });
}, 120_000);
