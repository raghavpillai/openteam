import { describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScreenBroker } from "../src/screen-broker";
import { desktopIdleCloseMs, downloadOpen, drivenBy, ownedByDesktop, processTree, receivedRecently, tcpClientsConnected } from "../src/screen/idle";
import { prepareBrowserExtensions } from "../src/screen/browser-extensions";
import { BrowserProfileAuthority, RESTORE_TABS_MARKER } from "../src/browser/profile-authority";
import { clearOldSessions, ensureRestoredTabs, markCleanExit, readRestoreMarker, writeRestoreMarker } from "../src/screen/restore-tabs";
import type { ScreenSession } from "../src/screen/types";

describe("idle desktop helpers", () => {
  test("browsers stay open unless the setting gives a number of minutes", () => {
    expect(desktopIdleCloseMs(undefined)).toBe(0);
    expect(desktopIdleCloseMs(0)).toBe(0);
    expect(desktopIdleCloseMs(-5)).toBe(0);
    expect(desktopIdleCloseMs("30")).toBe(0);
    expect(desktopIdleCloseMs(Number.NaN)).toBe(0);
    expect(desktopIdleCloseMs(5)).toBe(5 * 60_000);
  });

  test("a download the browser holds open counts, even while stalled", async () => {
    const proc = await mkdtemp(join(tmpdir(), "proc-fd-"));
    try {
      const { symlink } = await import("node:fs/promises");
      await mkdir(join(proc, "41", "fd"), { recursive: true });
      await mkdir(join(proc, "42", "fd"), { recursive: true });
      await symlink("/home/box/.cache/chromium/data", join(proc, "41", "fd", "3"));
      expect(downloadOpen([41, 42], proc)).toBe(false);
      await symlink("/home/box/Downloads/Unconfirmed 638700.crdownload", join(proc, "42", "fd", "7"));
      expect(downloadOpen([41, 42], proc)).toBe(true);
      // Another bot's browser downloading doesn't count for this one.
      expect(downloadOpen([41], proc)).toBe(false);
      expect(downloadOpen([999], proc)).toBe(false);
    } finally {
      await rm(proc, { recursive: true, force: true });
    }
  });

  test("only established connections to the viewer port count as watching", async () => {
    const directory = await mkdtemp(join(tmpdir(), "idle-tcp-"));
    try {
      const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
      // 6200 = 0x1838. A listening socket (0A) is not a viewer; an established one (01) is.
      await writeFile(join(directory, "tcp"), `${header}   0: 00000000:1838 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1\n`);
      await writeFile(join(directory, "tcp6"), header);
      expect(tcpClientsConnected(6200, [join(directory, "tcp"), join(directory, "tcp6")])).toBe(false);
      await writeFile(join(directory, "tcp6"), `${header}   0: 0000000000000000FFFF00000200A8C0:1838 0000000000000000FFFF00000100A8C0:D2F0 01 00000000:00000000 00:00000000 00000000  1000        0 2 1\n`);
      expect(tcpClientsConnected(6200, [join(directory, "tcp"), join(directory, "tcp6")])).toBe(true);
      expect(tcpClientsConnected(6201, [join(directory, "tcp"), join(directory, "tcp6")])).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("processes the desktop started are its own; apps and shells a bot started are not", async () => {
    const proc = await mkdtemp(join(tmpdir(), "idle-proc-"));
    const add = async (pid: number, ppid: number, comm: string) => {
      await mkdir(join(proc, String(pid)));
      await writeFile(join(proc, String(pid), "comm"), `${comm}\n`);
      await writeFile(join(proc, String(pid), "stat"), `${pid} (${comm}) S ${ppid} 1 1 0 -1`);
    };
    try {
      await add(10, 1, "Xvfb");
      await add(20, 1, "novnc_proxy");
      await add(21, 20, "websockify");
      await add(30, 1, "xfconfd");
      await add(40, 1, "xfce4-terminal");
      await add(41, 40, "bash");
      await add(50, 1, "xfce4-panel");
      await add(51, 50, "xfce4-terminal");
      // Parents whose descendants belong to the desktop: the noVNC proxy (20). The panel (50) is not one.
      const parents = new Set([20]);
      expect(ownedByDesktop(21, parents, proc)).toBe(true);
      expect(ownedByDesktop(30, parents, proc)).toBe(true);
      expect(ownedByDesktop(40, parents, proc)).toBe(false);
      expect(ownedByDesktop(41, parents, proc)).toBe(false);
      expect(ownedByDesktop(51, parents, proc)).toBe(false);
      expect(ownedByDesktop(99, parents, proc)).toBe(false);
    } finally {
      await rm(proc, { recursive: true, force: true });
    }
  });
});

describe("live pages", () => {
  // `ss -tinpH state established`: a socket line, then its indented timers.
  const ss = [
    "0 0 198.18.0.1:38128 172.217.114.4:443 users:((\"chromium\",pid=1472,fd=32))",
    "\t cubic bytes_received:6252 lastsnd:19074 lastrcv:19075 lastack:19075",
    "0 0 198.18.0.1:43066 142.251.163.102:443 users:((\"chromium\",pid=1472,fd=27))",
    "\t cubic bytes_received:9941 lastsnd:928396 lastrcv:928396 lastack:928396",
    "0 0 127.0.0.1:9300 127.0.0.1:32974 users:((\"chromium\",pid=1428,fd=142))",
    "\t cubic lastsnd:10 lastrcv:10 lastack:10",
    "0 0 198.18.0.1:51000 104.16.1.1:443 users:((\"python3\",pid=2001,fd=3))",
    "\t cubic lastsnd:5 lastrcv:5 lastack:5",
    "",
  ].join("\n");

  test("a browser whose connection received data in the last two minutes is live", () => {
    expect(receivedRecently(ss, new Set([1428, 1472]), 9300)).toBe(true);
  });

  test("quiet pooled sockets, OpenTeam's own DevTools traffic and other programs don't count", () => {
    // Left: a pooled socket quiet for minutes, OpenTeam on the DevTools port, and a bot's own
    // Python job, which talks to the network but isn't the browser.
    const quiet = ss.replace("lastrcv:19075", "lastrcv:190750");
    expect(receivedRecently(quiet, new Set([1428, 1472]), 9300)).toBe(false);
    expect(receivedRecently("", new Set([1428]), 9300)).toBe(false);
  });

  test("a bot's own script connected to the DevTools port drives the browser", () => {
    const sockets = [
      "0 0 127.0.0.1:41000 127.0.0.1:9300 users:((\"python3\",pid=2001,fd=3))",
      "\t cubic lastsnd:5 lastrcv:5",
      "0 0 127.0.0.1:9300 127.0.0.1:41000 users:((\"chromium\",pid=1428,fd=50))",
      "\t cubic lastsnd:5 lastrcv:5",
      "0 0 127.0.0.1:41100 127.0.0.1:9300 users:((\"bun\",pid=7,fd=40))",
      "\t cubic lastsnd:5 lastrcv:5",
      "",
    ].join("\n");
    expect(drivenBy(sockets, new Set([2001]), 9300)).toBe(true);
    // OpenTeam's own connection (the computer process, outside the desktop) and other ports don't count.
    expect(drivenBy(sockets, new Set([3000]), 9300)).toBe(false);
    expect(drivenBy(sockets, new Set([2001]), 9301)).toBe(false);
  });

  test("a process tree includes every descendant", async () => {
    const root = await mkdtemp(join(tmpdir(), "proc-"));
    try {
      for (const [pid, parent] of [[10, 1], [11, 10], [12, 11], [13, 1]]) {
        await mkdir(join(root, String(pid)));
        await writeFile(join(root, String(pid), "stat"), `${pid} (chromium) S ${parent} 0 0`);
      }
      expect([...processTree(10, root)].sort()).toEqual([10, 11, 12]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("idle browser close", () => {
  const setup = async () => {
    const home = await mkdtemp(join(tmpdir(), "idle-broker-"));
    const broker = new ScreenBroker(home);
    const detached: string[] = [];
    Object.assign(broker, { browserBroker: { attach: async () => undefined, detach: async (botId: string) => { detached.push(botId); } } });
    const browser = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    const core: ChildProcess[] = Array.from({ length: 6 }, () => spawn("/bin/sleep", ["60"], { stdio: "ignore" }));
    let cgroup: number[] | null = null;
    Object.assign(broker, { desktopProcesses: () => cgroup });
    const session = {
      botId: "bot",
      cwd: "/workspace",
      slot: 0,
      display: 100,
      rfbPort: 5900,
      viewerPort: 6200,
      viewerPassword: "password",
      browserDebugPort: 9300,
      profileDirectory: join(home, "chrome-profile"),
      runtimeDirectory: join(home, "runtime"),
      state: "ready",
      error: null,
      humanTakeoverUntil: 0,
      humanActiveAt: 0,
      agentInputPaused: false,
      destroyed: false,
      stopping: false,
      processes: [...core, browser],
      coreProcesses: core,
      browserProcess: browser,
      startPromise: null,
      lastHealthCheckAt: 0,
      healthCheckPromise: null,
      viewerProcesses: [],
      lastUsedAt: Date.now() - 10 * 60_000,
    } as unknown as ScreenSession;
    (broker as unknown as { sessions: Map<string, ScreenSession> }).sessions.set("bot", session);
    const cleanup = async (additionalChildren: ChildProcess[] = []) => {
      await Promise.all([...core, browser, ...additionalChildren].map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }));
      await broker.shutdown();
      await rm(home, { recursive: true, force: true });
    };
    const useCgroup = (pids: number[] | null) => { cgroup = pids; };
    return { broker, session, browser, core, detached, cleanup, useCgroup };
  };

  test("closes a browser nobody used for the idle period, sharing its sign-ins first", async () => {
    const { broker, session, browser, core, detached, cleanup, useCgroup } = await setup();
    try {
      await mkdir(session.profileDirectory, { recursive: true });
      useCgroup([...core, browser].map((child) => child.pid!));
      const lease = { views: [["view-2", "https://a.test/"], ["view-4", "https://b.test/x"]] as Array<[string, string]>, selected: "view-4", nextId: 5 };
      broker.setAgentTabsSource((botId) => botId === "bot" ? { lease, committed: new Map() } : undefined);
      const closed = await broker.closeIdle(() => false, 5 * 60_000);
      expect(closed.browsers).toEqual(["bot"]);
      expect(detached).toEqual(["bot"]);
      expect(browser.signalCode ?? browser.exitCode).not.toBeNull();
      // With the agent's tab IDs, for a connection that starts after a computer restart.
      expect(readRestoreMarker(session.profileDirectory)).toEqual({ botId: "bot", tabs: [], lease });
    } finally {
      await cleanup();
    }
  });

  test("the next launch after an idle close reopens the saved tabs, once, and only for the same bot", async () => {
    const { broker, session, cleanup } = await setup();
    const launches: string[][] = [];
    const spawned: ChildProcess[] = [];
    try {
      Object.assign(broker, {
        spawnLongLived: (_command: string, args: string[]) => {
          launches.push(args);
          const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
          spawned.push(child);
          return child;
        },
      });
      const open = () => (broker as unknown as { openApp(session: ScreenSession, app: string): ChildProcess }).openApp(session, "chromium");
      session.browserExtensions = ["/profile-extensions/ubol"];
      await mkdir(join(session.profileDirectory, "Default", "Sessions_Encrypted"), { recursive: true });
      await writeFile(join(session.profileDirectory, "Default", "Sessions_Encrypted", "Session_1"), "");
      // A marker the profile's previous bot left reopens nothing.
      await writeRestoreMarker(session.profileDirectory, { botId: "archived-bot", tabs: ["https://example.com/"] });
      session.browserProcess = null;
      open();
      expect(launches.at(-1)).not.toContain("--restore-last-session");
      expect(existsSync(join(session.profileDirectory, RESTORE_TABS_MARKER))).toBe(false);
      // That fresh launch also dropped the old saved session; this bot's browser saves its own.
      expect(await readdir(join(session.profileDirectory, "Default", "Sessions_Encrypted"))).toEqual([]);
      await writeFile(join(session.profileDirectory, "Default", "Sessions_Encrypted", "Session_2"), "");
      launches.length = 0;
      const lease = { views: [["view-1", "https://a.test/"]] as Array<[string, string]>, selected: "view-1", nextId: 2 };
      await writeRestoreMarker(session.profileDirectory, { botId: "bot", tabs: [], lease });
      session.browserProcess = null;
      open();
      expect(launches[0]).toContain("--restore-last-session");
      // The agent's saved tab IDs go to the first connection that starts without them, once.
      expect(broker.takeSavedTabLease("bot")).toEqual(lease);
      expect(broker.takeSavedTabLease("bot")).toBeUndefined();
      expect(launches[0]).not.toContain("--new-window");
      expect(launches[0]).toContain("--load-extension=/profile-extensions/ubol");
      expect(existsSync(join(session.profileDirectory, RESTORE_TABS_MARKER))).toBe(false);
      session.browserProcess = null;
      open();
      expect(launches[1]).not.toContain("--restore-last-session");
      expect(launches[1]?.slice(-2)).toEqual(["--new-window", "about:blank"]);
      // Its own marker without a saved session (Chromium saved none): a plain launch that still
      // reopens the recorded pages.
      await rm(join(session.profileDirectory, "Default", "Sessions_Encrypted"), { recursive: true, force: true });
      await writeRestoreMarker(session.profileDirectory, { botId: "bot", tabs: ["https://a.test/"] });
      session.browserProcess = null;
      session.restoreCheck = undefined;
      open();
      expect(launches[2]).not.toContain("--restore-last-session");
      expect(session.restoreCheck).toBeDefined();
    } finally {
      await cleanup(spawned);
    }
  });

  test("keeps a browser that was used recently, belongs to a busy bot, or is being watched", async () => {
    const { broker, session, browser, core, cleanup, useCgroup } = await setup();
    try {
      useCgroup([...core, browser].map((child) => child.pid!));
      session.lastUsedAt = Date.now() - 60_000;
      expect((await broker.closeIdle(() => false, 5 * 60_000)).browsers).toEqual([]);
      session.lastUsedAt = Date.now() - 10 * 60_000;
      expect((await broker.closeIdle(() => true, 5 * 60_000)).browsers).toEqual([]);
      session.controlSession = { id: "phone", generation: 1 };
      expect((await broker.closeIdle(() => false, 5 * 60_000)).browsers).toEqual([]);
      session.controlSession = null;
      session.humanTakeoverUntil = Date.now() + 30_000;
      session.humanActiveAt = Date.now();
      expect((await broker.closeIdle(() => false, 5 * 60_000)).browsers).toEqual([]);
      expect(browser.exitCode).toBeNull();
      expect(browser.signalCode).toBeNull();
    } finally {
      await cleanup();
    }
  });

  test("a browser with a page still receiving data stays open until it goes quiet", async () => {
    const { broker, session, browser, core, cleanup, useCgroup } = await setup();
    try {
      useCgroup([...core, browser].map((child) => child.pid!));
      let live = true;
      Object.assign(broker, { browserInUse: async () => live });
      expect((await broker.closeIdle(() => false, 5 * 60_000)).browsers).toEqual([]);
      expect(browser.exitCode).toBeNull();
      live = false;
      expect((await broker.closeIdle(() => false, 5 * 60_000)).browsers).toEqual(["bot"]);
    } finally {
      await cleanup();
    }
  });

  test("a bot that starts using its screen during the sweep keeps its browser", async () => {
    const { broker, session, browser, core, cleanup, useCgroup } = await setup();
    try {
      useCgroup([...core, browser].map((child) => child.pid!));
      let checks = 0;
      // The first busy check passes; by the second (inside the input queue) the bot has started a turn.
      const closed = await broker.closeIdle(() => ++checks > 1, 5 * 60_000);
      expect(closed.browsers).toEqual([]);
      expect(session.browserProcess).toBe(browser);
      expect(browser.exitCode).toBeNull();
    } finally {
      await cleanup();
    }
  });

  test("a desktop used while the busy check is answering keeps its browser", async () => {
    const { broker, session, browser, core, cleanup, useCgroup } = await setup();
    try {
      useCgroup([...core, browser].map((child) => child.pid!));
      const closed = await broker.closeIdle(async () => {
        // A tool call arrives while the form store answers.
        broker.noteBrowserUse("bot");
        await Bun.sleep(20);
        return false;
      }, 5 * 60_000);
      expect(closed.browsers).toEqual([]);
      expect(session.browserProcess).toBe(browser);
      expect(browser.exitCode).toBeNull();
    } finally {
      await cleanup();
    }
  });

  test("a job a bot left running keeps its desktop, but not a browser it doesn't drive", async () => {
    const { broker, session, browser, core, cleanup, useCgroup } = await setup();
    const job = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    try {
      useCgroup([...core, browser, job].map((child) => child.pid!));
      expect(await broker.closeIdle(() => false, 5 * 60_000)).toEqual({ browsers: ["bot"], desktops: [] });
      session.browserProcess = null;
      useCgroup([...core, job].map((child) => child.pid!));
      expect(await broker.closeIdle(() => false, 5 * 60_000)).toEqual({ browsers: [], desktops: [] });
      expect(session.state).toBe("ready");
    } finally {
      job.kill("SIGKILL");
      await cleanup();
    }
  });

  test("closes the browser first, then stops a desktop that runs nothing else", async () => {
    const { broker, session, browser, core, cleanup, useCgroup } = await setup();
    try {
      useCgroup([...core, browser].map((child) => child.pid!));
      expect((await broker.closeIdle(() => false, 5 * 60_000)).browsers).toEqual(["bot"]);
      session.browserProcess = null;
      useCgroup(core.map((child) => child.pid!));
      expect((await broker.closeIdle(() => false, 5 * 60_000)).desktops).toEqual(["bot"]);
      expect(session.state).toBe("failed");
      expect(session.processes).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(core.every((child) => child.signalCode !== null || child.exitCode !== null)).toBe(true);
    } finally {
      await cleanup();
    }
  });

  test("a desktop being closed is started again only after the close finishes", async () => {
    const { broker, session, cleanup } = await setup();
    try {
      const events: string[] = [];
      let finish!: () => void;
      session.state = "failed";
      session.closing = new Promise<void>((resolve) => { finish = resolve; }).then(() => { events.push("closed"); session.closing = undefined; });
      Object.assign(broker, {
        startSession: async (started: ScreenSession) => { events.push("started"); started.state = "ready"; },
      });
      const ensured = broker.ensure("bot", "/workspace");
      await Bun.sleep(50);
      expect(events).toEqual([]);
      finish();
      const status = await ensured;
      expect(events).toEqual(["closed", "started"]);
      expect(status.state).toBe("ready");
    } finally {
      await cleanup();
    }
  });

  test("concurrent VNC requests share one viewer start, and plain status starts none", async () => {
    const { broker, session, cleanup } = await setup();
    const spawned: ChildProcess[] = [];
    try {
      session.runtimeDirectory = await mkdtemp(join(tmpdir(), "idle-viewer-"));
      let starts = 0;
      Object.assign(broker, {
        spawnLongLived: (command: string) => {
          if (command === "x11vnc") starts++;
          const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
          spawned.push(child);
          return child;
        },
        waitForEndpoint: async () => { await Bun.sleep(50); },
      });
      await broker.status("bot", "/workspace");
      expect(starts).toBe(0);
      expect(session.viewerProcesses).toEqual([]);
      const [a, b] = await Promise.all([broker.status("bot", "/workspace", true), broker.status("bot", "/workspace", true)]);
      expect(starts).toBe(1);
      expect(session.viewerProcesses).toHaveLength(2);
      expect(a.state).toBe("ready");
      expect(b.state).toBe("ready");
      await rm(session.runtimeDirectory, { recursive: true, force: true });
    } finally {
      await cleanup(spawned);
    }
  });

  test("never stops the desktop itself without per-desktop memory groups to inspect", async () => {
    const { broker, session, browser, cleanup } = await setup();
    try {
      browser.kill("SIGKILL");
      await new Promise((resolve) => browser.once("exit", resolve));
      session.browserProcess = null;
      const closed = await broker.closeIdle(() => false, 5 * 60_000);
      expect(closed).toEqual({ browsers: [], desktops: [] });
      expect(session.state).toBe("ready");
    } finally {
      await cleanup();
    }
  });

  test("a browser that stopped answering is stopped, and its next launch reopens the agent's tabs", async () => {
    const { broker, session, browser, detached, cleanup } = await setup();
    try {
      await mkdir(session.profileDirectory, { recursive: true });
      // Used a moment ago: this is not the idle close.
      session.lastUsedAt = Date.now();
      const lease = { views: [["view-2", "https://a.test/"], ["view-3", "about:blank"], ["view-4", "https://b.test/x"]] as Array<[string, string]>, selected: "view-4", nextId: 5 };
      broker.setAgentTabsSource((botId) => botId === "bot" ? { lease, committed: new Map() } : undefined);
      await broker.stopUnresponsiveBrowser("bot");
      expect(detached).toEqual(["bot"]);
      expect(browser.signalCode ?? browser.exitCode).not.toBeNull();
      // It listed no tabs, so the marker carries the pages the agent had open.
      expect(readRestoreMarker(session.profileDirectory)).toEqual({ botId: "bot", tabs: ["https://a.test/", "https://b.test/x"], lease });
      expect(session.closing).toBeUndefined();
      // Nothing to stop the second time, and an unknown bot is ignored.
      session.browserProcess = null;
      await broker.stopUnresponsiveBrowser("bot");
      await broker.stopUnresponsiveBrowser("nobody");
      expect(detached).toEqual(["bot"]);
    } finally {
      await cleanup();
    }
  });

  test.skipIf(process.platform !== "linux")("a browser started from the desktop panel is stopped through its profile lock", async () => {
    const { broker, session, detached, cleanup } = await setup();
    const { symlink } = await import("node:fs/promises");
    const { hostname } = await import("node:os");
    await mkdir(session.profileDirectory, { recursive: true });
    const started = (profile: string) => spawn("python3", ["-c", "import time; time.sleep(60)", `--user-data-dir=${profile}`], { stdio: "ignore" });
    const panel = started(session.profileDirectory), unrelated = started(join(session.profileDirectory, "other"));
    try {
      session.browserProcess = null;
      // A lock naming a process that is not this profile's browser stops nothing.
      await symlink(`${hostname()}-${unrelated.pid}`, join(session.profileDirectory, "SingletonLock"));
      await broker.stopUnresponsiveBrowser("bot");
      expect(detached).toEqual([]);
      expect(unrelated.exitCode ?? unrelated.signalCode).toBeNull();
      await rm(join(session.profileDirectory, "SingletonLock"));
      await symlink(`${hostname()}-${panel.pid}`, join(session.profileDirectory, "SingletonLock"));
      const exited = once(panel, "exit");
      await broker.stopUnresponsiveBrowser("bot");
      await exited;
      expect(detached).toEqual(["bot"]);
      expect(readRestoreMarker(session.profileDirectory)).toEqual({ botId: "bot", tabs: [] });
      expect(unrelated.exitCode ?? unrelated.signalCode).toBeNull();
    } finally {
      await cleanup([panel, unrelated]);
    }
  });
});

describe("browser extensions", () => {
  test("each profile gets its own writable copy, replaced only when the image ships another version", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-extensions-"));
    try {
      const source = join(root, "image");
      const profile = join(root, "chrome-profile");
      await mkdir(join(source, "ubol", "rulesets"), { recursive: true });
      await writeFile(join(source, "ubol", "manifest.json"), '{"version":"1"}');
      await writeFile(join(source, "ubol", "rulesets", "main.json"), "[]");
      expect(await prepareBrowserExtensions(profile, source)).toEqual([join(`${profile}-extensions`, "ubol")]);
      // Chromium's own index stays while the version is the same.
      await mkdir(join(`${profile}-extensions`, "ubol", "_metadata"));
      await mkdir(join(`${profile}-extensions`, "removed"));
      await prepareBrowserExtensions(profile, source);
      expect((await readdir(join(`${profile}-extensions`, "ubol"))).sort()).toEqual(["_metadata", "manifest.json", "rulesets"]);
      expect(await readdir(`${profile}-extensions`)).toEqual(["ubol"]);
      await writeFile(join(source, "ubol", "manifest.json"), '{"version":"2"}');
      await prepareBrowserExtensions(profile, source);
      expect(await readFile(join(`${profile}-extensions`, "ubol", "manifest.json"), "utf8")).toBe('{"version":"2"}');
      expect((await readdir(join(`${profile}-extensions`, "ubol"))).sort()).toEqual(["manifest.json", "rulesets"]);
      // With the image's stamp, a change to any file (same version) replaces the copy too.
      await writeFile(join(source, "ubol", ".openteam-stamp"), "a");
      await prepareBrowserExtensions(profile, source);
      await writeFile(join(source, "ubol", "rulesets", "main.json"), "[1]");
      await writeFile(join(source, "ubol", ".openteam-stamp"), "b");
      await prepareBrowserExtensions(profile, source);
      expect(await readFile(join(`${profile}-extensions`, "ubol", "rulesets", "main.json"), "utf8")).toBe("[1]");
      // An image without extensions loads none.
      expect(await prepareBrowserExtensions(profile, join(root, "missing"))).toEqual([]);
      expect(existsSync(`${profile}-extensions`)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a desktop the idle sweep stopped resumes its own profile; any other start takes the shared copy", async () => {
    const home = await mkdtemp(join(tmpdir(), "profile-authority-"));
    try {
      const broker = new ScreenBroker(home);
      const authority = new BrowserProfileAuthority(home);
      Object.assign(broker, { profileAuthority: authority });
      const other = join(home, "chrome-profile-2");
      const own = join(home, "chrome-profile");
      for (const [profile, label] of [[other, "other"], [own, "own"]] as const) {
        await mkdir(join(profile, "Default", "Sessions"), { recursive: true });
        await writeFile(join(profile, "Default", "Sessions", "Session_1"), label);
        await writeFile(join(profile, "Default", "History"), label);
        await writeFile(join(profile, "Default", "Login Data"), label);
      }
      await authority.publish(other);
      const start = (botId: string) => (broker as unknown as { prepareProfileForStart(session: ScreenSession): Promise<void> })
        .prepareProfileForStart({ botId, profileDirectory: own } as ScreenSession);
      // Its own idle close: history, saved passwords and the session to reopen stay its own.
      await writeRestoreMarker(own, { botId: "bot", tabs: ["https://a.test/"], lease: { views: [["view-1", "https://a.test/"]], selected: "view-1", nextId: 2 } });
      const ownSession = { botId: "bot", profileDirectory: own } as ScreenSession;
      await (broker as unknown as { prepareProfileForStart(session: ScreenSession): Promise<void> }).prepareProfileForStart(ownSession);
      for (const entry of ["History", "Login Data", "Sessions/Session_1"])
        expect(await readFile(join(own, "Default", entry), "utf8")).toBe("own");
      // The saved tab IDs are kept from here: a launch from the panel removes the marker first.
      expect(ownSession.savedTabLease).toEqual({ views: [["view-1", "https://a.test/"]], selected: "view-1", nextId: 2 });
      expect(readRestoreMarker(own)?.botId).toBe("bot");
      // A marker the folder's previous bot left: the shared copy, without its marker or saved sessions.
      await start("new-bot");
      for (const entry of ["History", "Login Data"]) expect(await readFile(join(own, "Default", entry), "utf8")).toBe("other");
      expect(existsSync(join(own, RESTORE_TABS_MARKER))).toBe(false);
      expect(await readdir(join(own, "Default", "Sessions"))).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("restored tabs", () => {
  // A fake DevTools endpoint: /json/new opens a page, /json/close closes it.
  const devtools = (initial: Array<{ id: string; url: string }>) => {
    const calls: string[] = [];
    const pages = [...initial];
    let next = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const url = new URL(request.url);
      calls.push(`${request.method} ${url.pathname}${url.search ? decodeURIComponent(url.search) : ""}`);
      if (url.pathname === "/json/list") return Response.json(pages.map((page) => ({ ...page, type: "page" })));
      if (url.pathname === "/json/new") {
        const page = { id: `new-${++next}`, url: decodeURIComponent(url.search.slice(1)) };
        pages.push(page);
        // Chromium can add a new-tab page of its own while the window is being refilled.
        if (next === 1) pages.push({ id: "ntp", url: "chrome://new-tab-page-third-party/" });
        return Response.json(page);
      }
      if (url.pathname.startsWith("/json/close/")) pages.splice(pages.findIndex((page) => page.id === url.pathname.slice(12)), 1);
      return Response.json({});
    } });
    return { server, calls, pages };
  };

  test("a browser that restored the bot's own tabs is left alone", async () => {
    const { server, calls } = devtools([{ id: "a", url: "https://shop.test/cart?step=2" }]);
    try {
      expect(await ensureRestoredTabs(server.port!, ["https://shop.test/cart?step=1"])).toBe("restored");
      expect(calls.filter((call) => !call.endsWith("/json/list"))).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  test("without a saved session the recorded pages open at once", async () => {
    const { server, calls } = devtools([{ id: "blank", url: "about:blank" }]);
    try {
      const started = Date.now();
      expect(await ensureRestoredTabs(server.port!, ["https://a.test/"], 15_000, false)).toBe("reopened");
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(calls.filter((call) => !call.endsWith("/json/list"))).toEqual(["PUT /json/new?https://a.test/", "GET /json/close/blank", "GET /json/close/ntp"]);
    } finally {
      server.stop(true);
    }
  });

  test("a marker's saved tabs are kept only when well formed", async () => {
    const profile = await mkdtemp(join(tmpdir(), "marker-"));
    try {
      const write = (value: unknown) => writeFile(join(profile, RESTORE_TABS_MARKER), JSON.stringify(value));
      await write({ botId: "bot", tabs: ["https://a.test/"], lease: { views: [["view-1", "https://a.test/"]], selected: null, nextId: 2 } });
      expect(readRestoreMarker(profile)?.lease).toEqual({ views: [["view-1", "https://a.test/"]], selected: null, nextId: 2 });
      await write({ botId: "bot", tabs: ["https://a.test/"], lease: { views: [["view-1"]], selected: null, nextId: 2 } });
      expect(readRestoreMarker(profile)).toEqual({ botId: "bot", tabs: ["https://a.test/"] });
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });

  test("a profile marked as crashed is marked clean before a browser starts", async () => {
    const profile = await mkdtemp(join(tmpdir(), "clean-exit-"));
    try {
      await mkdir(join(profile, "Default"), { recursive: true });
      await writeFile(join(profile, "Default", "Preferences"), JSON.stringify({ profile: { exit_type: "Crashed", name: "Bot" }, download: { prompt_for_download: false } }));
      markCleanExit(profile);
      const preferences = JSON.parse(await readFile(join(profile, "Default", "Preferences"), "utf8"));
      expect(preferences.profile).toEqual({ exit_type: "Normal", exited_cleanly: true, name: "Bot" });
      expect(preferences.download).toEqual({ prompt_for_download: false });
      markCleanExit(join(profile, "missing"));
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });

  test("a recorded tab Chromium left out of the restore is opened again", async () => {
    const { server, calls } = devtools([{ id: "a", url: "https://a.test/" }]);
    try {
      expect(await ensureRestoredTabs(server.port!, ["https://a.test/", "https://b.test/"])).toBe("restored");
      expect(calls.filter((call) => !call.endsWith("/json/list"))).toEqual(["PUT /json/new?https://b.test/"]);
    } finally {
      server.stop(true);
    }
  });

  test("a stale session is replaced by the bot's recorded pages", async () => {
    const { server, calls, pages } = devtools([{ id: "old", url: "https://duckduckgo.com/?q=someone-else" }]);
    try {
      expect(await ensureRestoredTabs(server.port!, ["https://a.test/x?y=1#z", "https://b.test/"])).toBe("reopened");
      expect(calls.filter((call) => !call.endsWith("/json/list"))).toEqual([
        "PUT /json/new?https://a.test/x?y=1#z",
        "PUT /json/new?https://b.test/",
        "GET /json/close/old",
        "GET /json/close/ntp",
      ]);
      expect(pages.map((page) => page.url)).toEqual(["https://a.test/x?y=1#z", "https://b.test/"]);
    } finally {
      server.stop(true);
    }
  });

  test("a window that stays blank gets the recorded pages", async () => {
    const { server, calls } = devtools([{ id: "blank", url: "about:blank" }]);
    try {
      expect(await ensureRestoredTabs(server.port!, ["https://a.test/"], 1_500)).toBe("reopened");
      expect(calls.filter((call) => !call.endsWith("/json/list"))).toEqual(["PUT /json/new?https://a.test/", "GET /json/close/blank", "GET /json/close/ntp"]);
    } finally {
      server.stop(true);
    }
  }, 10_000);

  test("a launch that doesn't restore drops old session files but keeps recently closed tabs", async () => {
    const profile = await mkdtemp(join(tmpdir(), "sessions-"));
    try {
      const sessions = join(profile, "Default", "Sessions");
      const encrypted = join(profile, "Default", "Sessions_Encrypted");
      await mkdir(sessions, { recursive: true });
      await mkdir(encrypted, { recursive: true });
      for (const name of ["Session_1", "Session_2", "Tabs_1"]) await writeFile(join(sessions, name), name);
      await writeFile(join(encrypted, "Session_3"), "");
      // A running browser holds the profile: leave its files alone.
      const { symlink } = await import("node:fs/promises");
      await symlink("host-123", join(profile, "SingletonLock"));
      clearOldSessions(profile);
      expect((await readdir(sessions)).sort()).toEqual(["Session_1", "Session_2", "Tabs_1"]);
      // Chromium leaves the lock behind when it exits on SIGTERM: a dead owner doesn't count.
      await rm(join(profile, "SingletonLock"));
      await symlink(`${(await import("node:os")).hostname()}-999999`, join(profile, "SingletonLock"));
      clearOldSessions(profile);
      expect(await readdir(sessions)).toEqual(["Tabs_1"]);
      expect(await readdir(encrypted)).toEqual([]);
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });
});
