// Sign-in sharing reads every tab's site state when it attaches to a bot's browser. A crashed tab
// never answers, and that read must not hold up the bot's first browser call. Real Chromium.
import { expect } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserBroker } from "../../src/browser/broker";
import { CdpConnection } from "../../src/browser/cdp-connection";
import { realBrowserTest } from "./real-browser";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function withChrome(run: (port: number, url: (host: string) => string, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "openteam-broker-crash-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    const host = new URL(request.url).hostname;
    return new Response(`<title>${host}</title><script>localStorage.setItem("signed-in-at", ${JSON.stringify(host)})</script>`, { headers: { "content-type": "text/html" } });
  } });
  const profile = join(root, "profile");
  const chrome = spawn(process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE!, [
    "--headless=new", "--no-first-run", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    ...(process.platform === "linux" ? ["--no-sandbox"] : []), "about:blank",
  ], { stdio: "ignore" });
  try {
    let port = 0;
    for (let attempt = 0; attempt < 300 && !port; attempt++) {
      port = Number(await readFile(join(profile, "DevToolsActivePort"), "utf8").then(value => value.split("\n")[0], () => 0));
      if (!port) await sleep(100);
    }
    await run(port, host => `http://${host}:${server.port}/`, root);
  } finally {
    chrome.kill("SIGKILL");
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

async function browserCdp(port: number): Promise<CdpConnection> {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string };
  return CdpConnection.connect(webSocketDebuggerUrl);
}

/** Opens a tab and waits until its page has stored its state. */
async function open(cdp: CdpConnection, url: string): Promise<string> {
  const { targetId } = await cdp.call<{ targetId: string }>("Target.createTarget", { url });
  const { sessionId } = await cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  for (let attempt = 0; attempt < 100; attempt++) {
    const reply = await cdp.call<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression: "localStorage.getItem('signed-in-at')", returnByValue: true }, sessionId).catch(() => ({}));
    if ((reply as { result?: { value?: unknown } }).result?.value) break;
    await sleep(100);
  }
  await cdp.call("Target.detachFromTarget", { sessionId });
  return targetId;
}

/** Crashes a tab's renderer, as a sad tab happens, and waits for Chromium to report it. */
async function crash(cdp: CdpConnection, targetId: string): Promise<void> {
  const { sessionId } = await cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const crashed = new Promise<void>(resolve => {
    const off = cdp.on("Inspector.targetCrashed", (_params, eventSession) => { if (eventSession === sessionId) { off(); resolve(); } });
  });
  await cdp.call("Inspector.enable", {}, sessionId);
  void cdp.call("Page.crash", {}, sessionId).catch(() => {});
  await crashed;
  await cdp.call("Target.detachFromTarget", { sessionId }).catch(() => {});
}

realBrowserTest("a crashed tab does not hold up attaching, and the other tabs' sign-ins are still shared", async () => {
  await withChrome(async (port, url, root) => {
    const cdp = await browserCdp(port);
    try {
      await open(cdp, url("127.0.0.1"));
      const broken = await open(cdp, url("localhost"));
      await crash(cdp, broken);

      const broker = new BrowserBroker(root);
      const internals = broker as unknown as {
        origins: Map<string, { localStorage?: Array<[string, string]> }>;
        enqueueSync(): Promise<void>;
      };
      const shared = (host: string) => internals.origins.get(url(host).slice(0, -1))?.localStorage;
      try {
        let started = performance.now();
        await broker.attach("bot", port);
        expect(performance.now() - started).toBeLessThan(5_000);
        // A sync pass reads the healthy tab's site state and skips the crashed one, without waiting on it.
        started = performance.now();
        await internals.enqueueSync();
        expect(performance.now() - started).toBeLessThan(5_000);
        expect(shared("127.0.0.1")).toEqual([["signed-in-at", "127.0.0.1"]]);
        expect(shared("localhost")).toBeUndefined();

        // Once the tab is reloaded, its state is shared again.
        const { sessionId } = await cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId: broken, flatten: true });
        await cdp.call("Page.reload", {}, sessionId);
        await cdp.call("Target.detachFromTarget", { sessionId }).catch(() => {});
        for (const deadline = Date.now() + 15_000; Date.now() < deadline && !shared("localhost"); await sleep(200)) {
          await internals.enqueueSync();
        }
        expect(shared("localhost")).toEqual([["signed-in-at", "localhost"]]);
      } finally {
        await broker.detach("bot");
      }
    } finally { cdp.close(); }
  });
}, 120_000);

realBrowserTest("a tab that crashes while its site state is being read stops the wait at once", async () => {
  await withChrome(async (port, url, root) => {
    const cdp = await browserCdp(port);
    try {
      const busy = await open(cdp, url("127.0.0.1"));
      // A page stuck in a script never answers until its renderer goes away.
      const { sessionId } = await cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId: busy, flatten: true });
      await cdp.call("Runtime.evaluate", { expression: "setTimeout(() => { for (;;) {} }, 0)" }, sessionId);
      await sleep(300);
      const broker = new BrowserBroker(root);
      try {
        const started = performance.now();
        const attached = broker.attach("bot", port);
        await sleep(1_500);
        // The stuck renderer can't run Page.crash, so kill its process: it is the one using the CPU.
        const { processInfo } = await cdp.call<{ processInfo: Array<{ type: string; id: number; cpuTime: number }> }>("SystemInfo.getProcessInfo");
        const stuck = processInfo.filter(info => info.type === "renderer").sort((a, b) => b.cpuTime - a.cpuTime)[0]!;
        process.kill(stuck.id, "SIGKILL");
        await attached;
        expect(performance.now() - started).toBeLessThan(5_000);
      } finally {
        await broker.detach("bot");
      }
    } finally { cdp.close(); }
  });
}, 120_000);
