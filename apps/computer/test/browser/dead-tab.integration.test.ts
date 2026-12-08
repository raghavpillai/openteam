// A tab whose page process has died ("Aw, Snap!") must not stall work in the
// browser's other tabs. Real Chromium: set OPENTEAM_BROWSER_TEST_EXECUTABLE.
import { expect } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserUseSession } from "../../src/browser/use";
import { outOfProcessPlaywright } from "../../src/browser/playwright-driver";
import { realBrowserTest, text } from "./real-browser";

const FORM = {
  title: "Code", instruction: "Enter the code", domain: "127.0.0.1",
  fields: [{ id: "otp", label: "6-Digit Code", type: "otp", target: { kind: "selector", value: "#otp" } }],
} as any;

/** Fails with `label` when `work` is still pending after `ms`, so a hang reads as a failure. */
const within = async <T>(ms: number, label: string, work: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} was still pending after ${ms} ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
};

/** A bot desktop's browser: a long-lived background tab, then the tab the bot works in. */
async function withDesktopBrowser(run: (s: {
  session: BrowserUseSession;
  endpoint: string;
  work: string;
  /** Kills the background tab's page process, as a renderer crash does. */
  crashBackground: () => Promise<void>;
  /** Starts a download in the work tab from outside the browser tools, like a desktop click. */
  download: () => Promise<void>;
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "openteam-dead-tab-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/file") return new Response("a,b\n1,2\n", { headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="report.csv"' } });
    if (path === "/mail") return new Response("<!doctype html><title>Inbox</title><h1>Background tab</h1>", { headers: { "content-type": "text/html" } });
    return new Response('<!doctype html><title>Work</title><a id="dl" href="/file">Download</a><label for="otp">6-Digit Code</label><input id="otp" autocomplete="one-time-code">', { headers: { "content-type": "text/html" } });
  } });
  const driver = await outOfProcessPlaywright();
  const profile = join(root, "profile");
  const launched = await driver.playwright.chromium.launchPersistentContext(profile, {
    executablePath: process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE, headless: true,
    args: ["--remote-debugging-port=0", ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
  });
  try {
    const endpoint = `http://127.0.0.1:${(await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]}`;
    const background = launched.pages()[0] ?? await launched.newPage();
    // Another host than the work tab's, so only the work tab matches the form's domain.
    await background.goto(`http://localhost:${server.port}/mail`);
    const session = await BrowserUseSession.connect(endpoint, join(root, "shots"), true, join(root, "downloads"));
    const work = `http://127.0.0.1:${server.port}/work`;
    await session.execute("browser_tabs", { action: "new" });
    await session.execute("browser_navigate", { url: work });
    const command = async (path: string, method: string, params: Record<string, unknown> = {}) => {
      const targets = await (await fetch(`${endpoint}/json/list`)).json() as Array<{ url: string; webSocketDebuggerUrl: string }>;
      const socket = new WebSocket(targets.find((target) => target.url.endsWith(path))!.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
      socket.send(JSON.stringify({ id: 1, method, params }));
      await Bun.sleep(1_500);
      socket.close();
    };
    await run({
      session, endpoint, work,
      crashBackground: () => command("/mail", "Page.crash"),
      download: () => command("/work", "Runtime.evaluate", { expression: "document.querySelector('#dl').click()", userGesture: true }),
    });
  } finally {
    server.stop(true);
    await within(10_000, "closing the browser", launched.close()).catch(() => {});
    await driver.stop().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

realBrowserTest("a download is reported and later calls answer while another tab's page process is dead", async () => {
  await withDesktopBrowser(async ({ session, work, crashBackground, download }) => {
    await crashBackground();
    await download();
    const navigated = await within(15_000, "browser_navigate after the download", session.execute("browser_navigate", { url: `${work}?again` }));
    expect(text(navigated)).toContain("report.csv");
    await within(15_000, "browser_snapshot after the download", session.execute("browser_snapshot", {}));
  });
}, 90_000);

realBrowserTest("a secure form is checked on its own tab while another tab's page process is dead", async () => {
  await withDesktopBrowser(async ({ session, crashBackground }) => {
    await crashBackground();
    const [binding] = await within(15_000, "finding the form's tab", session.formPages(FORM.domain));
    const prepared = await within(15_000, "checking the form's fields", session.prepareForm(binding!, FORM));
    expect(prepared.reachable).toEqual(["otp"]);
    expect(await within(15_000, "filling the form", session.fillForm(binding!, FORM.fields[0], "123456"))).toBe(true);
  });
}, 90_000);

realBrowserTest("a connection given up on is replaced by one with the same tabs", async () => {
  await withDesktopBrowser(async ({ session, endpoint, work }) => {
    const before = (await session.execute("browser_snapshot", {})).details!.viewId;
    session.retire();
    expect(session.connected).toBe(false);
    const next = await within(15_000, "reconnecting", session.reconnect(endpoint));
    const after = await within(15_000, "browser_snapshot after reconnecting", next.execute("browser_snapshot", {}));
    expect(after.details).toMatchObject({ viewId: before, url: work });
  });
}, 90_000);
