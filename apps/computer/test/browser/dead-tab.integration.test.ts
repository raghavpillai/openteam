// A tab whose page process has died ("Aw, Snap!") must not stall work in the
// browser's other tabs. Real Chromium: set OPENTEAM_BROWSER_TEST_EXECUTABLE.
import { expect } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserUseSession } from "../../src/browser/use";
import { recoverErrorPage } from "../../src/browser/reference-driver";
import { UserFormHost } from "../../src/user-form-host";
import { formAdapter, realBrowserTest, refIn, text } from "./real-browser";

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

/** A bot desktop's browser, reached over its debug port: a long-lived background tab, then the tab the bot works in. */
async function withDesktopBrowser(run: (s: {
  session: BrowserUseSession;
  endpoint: string;
  work: string;
  /** Kills the background tab's page process, as a renderer crash does. */
  crashBackground: () => Promise<void>;
  /** Kills the page process of the tab the bot works in. */
  crashWork: () => Promise<void>;
  /** Leaves the background tab's page alive but stuck in a script, so it answers nothing. */
  hangBackground: () => Promise<void>;
  /** The same for the tab the bot works in. */
  hangWork: () => Promise<void>;
  /** Starts a download in the work tab from outside the browser tools, like a desktop click. */
  download: () => Promise<void>;
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "openteam-dead-tab-"));
  const allowStall = Promise.withResolvers<void>();
  const stallStarted = Promise.withResolvers<void>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/stall-renderer") {
      await allowStall.promise;
      return new Response(null, { status: 204 });
    }
    if (path === "/renderer-stalling" && request.method === "POST") {
      stallStarted.resolve();
      return new Response(null, { status: 204 });
    }
    if (path === "/file") return new Response("a,b\n1,2\n", { headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="report.csv"' } });
    if (path === "/mail") return new Response("<!doctype html><title>Inbox</title><h1>Background tab</h1>", { headers: { "content-type": "text/html" } });
    return new Response('<!doctype html><title>Work</title><a id="dl" href="/file">Download</a><label for="otp">6-Digit Code</label><input id="otp" autocomplete="one-time-code">', { headers: { "content-type": "text/html" } });
  } });
  const profile = join(root, "profile"), downloads = join(root, "downloads");
  // Chrome saves to its profile's folder, which would otherwise be the real Downloads.
  await mkdir(join(profile, "Default"), { recursive: true });
  await writeFile(join(profile, "Default", "Preferences"), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false } }));
  const chrome = spawn(process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE!, [
    "--headless=new", "--no-first-run", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    ...(process.platform === "linux" ? ["--no-sandbox"] : []), "about:blank",
  ], { stdio: "ignore" });
  try {
    let port = "";
    for (let attempt = 0; attempt < 300 && !port; attempt++) {
      port = await readFile(join(profile, "DevToolsActivePort"), "utf8").then((value) => value.split("\n")[0]!, () => "");
      if (!port) await Bun.sleep(100);
    }
    const endpoint = `http://127.0.0.1:${port}`;
    const session = await BrowserUseSession.connect(endpoint, join(root, "shots"), true, downloads);
    // Another host than the work tab's, so only the work tab matches the form's domain.
    await session.execute("browser_navigate", { url: `http://localhost:${server.port}/mail` });
    const work = `http://127.0.0.1:${server.port}/work`;
    await session.execute("browser_tabs", { action: "new" });
    await session.execute("browser_navigate", { url: work });
    /** Sends one command to a tab over its own debug socket and waits for `done`. */
    const command = async (path: string, method: string, params: Record<string, unknown>, done: (message: any) => boolean) => {
      const targets = await (await fetch(`${endpoint}/json/list`)).json() as Array<{ url: string; webSocketDebuggerUrl: string }>;
      const socket = new WebSocket(targets.find((target) => target.url.endsWith(path))!.webSocketDebuggerUrl);
      try {
        await within(30_000, `${method} on ${path}`, new Promise<void>((resolve, reject) => {
          socket.onerror = () => reject(new Error("The tab's debug socket failed"));
          socket.onopen = () => {
            socket.send(JSON.stringify({ id: 1, method: "Inspector.enable" }));
            socket.send(JSON.stringify({ id: 2, method, params }));
          };
          socket.onmessage = (event) => { if (done(JSON.parse(String(event.data)))) resolve(); };
        }));
      } finally { socket.close(); }
    };
    const hang = async (path: string) => {
      // Let DevTools acknowledge the setup before the target's renderer becomes unresponsive.
      await command(path, "Runtime.evaluate", {
        expression: `void fetch('/stall-renderer').then(() => {
          navigator.sendBeacon('/renderer-stalling');
          for (;;) {}
        })`,
      }, (message) => message.id === 2);
      allowStall.resolve();
      await within(30_000, `renderer stalling on ${path}`, stallStarted.promise);
    };
    await run({
      session, endpoint, work,
      crashBackground: () => command("/mail", "Page.crash", {}, (message) => message.method === "Inspector.targetCrashed"),
      crashWork: () => command("/work", "Page.crash", {}, (message) => message.method === "Inspector.targetCrashed"),
      hangBackground: () => hang("/mail"),
      hangWork: () => hang("/work"),
      download: async () => {
        await command("/work", "Runtime.evaluate", { expression: "document.querySelector('#dl').click()", userGesture: true }, (message) => message.id === 2);
        for (let attempt = 0; attempt < 100 && !await Bun.file(join(downloads, "report.csv")).exists(); attempt++) await Bun.sleep(100);
      },
    });
  } finally {
    chrome.kill("SIGKILL");
    allowStall.resolve();
    server.stop(true);
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

realBrowserTest("a download is reported and later calls answer while another tab's page process is dead", async () => {
  await withDesktopBrowser(async ({ session, work, crashBackground, download }) => {
    await crashBackground();
    await download();
    const navigated = await within(30_000, "browser_navigate after the download", session.execute("browser_navigate", { url: `${work}?again` }));
    expect(text(navigated)).toContain("report.csv");
    await within(30_000, "browser_snapshot after the download", session.execute("browser_snapshot", {}));
  });
}, 150_000);

realBrowserTest("a secure form is checked on its own tab while another tab's page process is dead", async () => {
  await withDesktopBrowser(async ({ session, crashBackground }) => {
    await crashBackground();
    const [binding] = await within(30_000, "finding the form's tab", session.formPages(FORM.domain));
    const prepared = await within(30_000, "checking the form's fields", session.prepareForm(binding!, FORM));
    expect(prepared.reachable).toEqual(["otp"]);
    expect(await within(30_000, "filling the form", session.fillForm(binding!, FORM.fields[0], "123456"))).toBe(true);
  });
}, 150_000);

realBrowserTest("a connection given up on is replaced by one with the same tabs", async () => {
  await withDesktopBrowser(async ({ session, endpoint, work }) => {
    const before = (await session.execute("browser_snapshot", {})).details!.viewId;
    session.retire();
    expect(session.connected).toBe(false);
    const next = await within(30_000, "reconnecting", session.reconnect(endpoint));
    const after = await within(30_000, "browser_snapshot after reconnecting", next.execute("browser_snapshot", {}));
    expect(after.details).toMatchObject({ viewId: before, url: work });
  });
}, 150_000);

realBrowserTest("calls on a tab whose own page process is dead fail instead of waiting", async () => {
  await withDesktopBrowser(async ({ session, work, crashWork }) => {
    const internal = session as any;
    const page = internal.leasedPages().find((candidate: any) => candidate.url() === work);
    await crashWork();
    await expect(within(30_000, "browser_navigate", session.execute("browser_navigate", { url: `${work}?again` }))).rejects.toThrow(/crashed/i);
    await expect(within(30_000, "browser_snapshot", session.execute("browser_snapshot", {}))).rejects.toThrow(/crashed/i);
    // The check that follows every click and key press, and the reload it can lead to.
    expect(await within<string>(30_000, "the check after an action", internal.recoverAfterAction(page, "Pressed a key"))).toBe("Pressed a key");
    await within(30_000, "reloading from history", recoverErrorPage(internal.context, page).catch(() => undefined));
  });
}, 150_000);

realBrowserTest("a background tab that has stopped answering does not hold up the tab the bot works in", async () => {
  await withDesktopBrowser(async ({ session, work, hangBackground, download }) => {
    await hangBackground();
    const seen = await within(30_000, "browser_snapshot", session.execute("browser_snapshot", {}));
    expect(text(seen)).toContain("6-Digit Code");
    await download();
    expect(text(await within(30_000, "browser_navigate after a download", session.execute("browser_navigate", { url: `${work}?again` })))).toContain("report.csv");
    const [binding] = await within(30_000, "finding the form's tab", session.formPages(FORM.domain));
    expect((await within(30_000, "checking the form's fields", session.prepareForm(binding!, FORM))).reachable).toEqual(["otp"]);
  });
}, 150_000);

realBrowserTest("a form page that stops answering before the user submits does not hold up other bots", async () => {
  await withDesktopBrowser(async ({ session, hangWork }) => {
    const root = await mkdtemp(join(tmpdir(), "openteam-dead-tab-forms-"));
    try {
      const host = new UserFormHost(root, async () => formAdapter(session), 2_000);
      // Bots usually point a field at a snapshot ref, and reading a ref has no limit of its own.
      const ref = refIn(text(await session.execute("browser_snapshot", {})), "6-Digit Code");
      const form = { ...FORM, fields: [{ ...FORM.fields[0], target: { kind: "ref", value: ref } }] };
      await within(30_000, "showing the form", host.prepare("travel", "form", form));
      await hangWork();
      const receipt = await within(30_000, "submitting the form", host.submit("travel", "form", { otp: "123456" }));
      expect(receipt.fields).toEqual([{ id: "otp", status: "held" }]);
      await within(5_000, "another bot's turn start", host.beginTurn("chief", "run"));
      await within(5_000, "another bot's turn end", host.endTurn("chief", "run"));
    } finally { await rm(root, { recursive: true, force: true }).catch(() => {}); }
  });
}, 150_000);
