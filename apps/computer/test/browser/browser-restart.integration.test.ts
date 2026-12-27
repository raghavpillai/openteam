// A browser whose process is frozen answers nothing. The next browser call restarts it through
// the screen broker and finds the agent's tabs again, without anyone stepping in.
import { expect } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScreenBroker } from "../../src/screen-broker";
import { RuntimeTools } from "../../src/runtime/tools";
import type { ActiveTurn } from "../../src/runtime/types";
import type { ScreenSession } from "../../src/screen/types";
import { realBrowserTest, text } from "./real-browser";

realBrowserTest("a frozen browser is restarted by the next browser call, which finds its tabs again", async () => {
  const home = await mkdtemp(join(tmpdir(), "openteam-restart-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
    const path = new URL(request.url).pathname;
    return new Response(`<title>${path}</title><h1>Page ${path}</h1><input aria-label="Note">`, { headers: { "content-type": "text/html" } });
  } });
  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  // Without the computer's network proxy, which these loopback pages would not get through.
  const network = process.env.OPENTEAM_COMPUTER_NETWORK;
  process.env.OPENTEAM_COMPUTER_NETWORK = "1";
  const launched: ChildProcess[] = [];
  const broker = new ScreenBroker(home);
  const session = {
    botId: "bot", cwd: home, slot: 0, display: 100, rfbPort: 5900, viewerPort: 6200, viewerPassword: "password",
    browserDebugPort: 20_000 + Math.floor(Math.random() * 20_000),
    profileDirectory: join(home, "chrome-profile"), runtimeDirectory: join(home, "runtime"),
    state: "ready", error: null, humanTakeoverUntil: 0, humanActiveAt: 0, agentInputPaused: false, destroyed: false, stopping: false,
    processes: [], coreProcesses: [], viewerProcesses: [], browserProcess: null, startPromise: null, lastHealthCheckAt: 0, healthCheckPromise: null,
    lastUsedAt: Date.now(),
  } as unknown as ScreenSession;
  Object.assign(broker, {
    browserBroker: { attach: async () => undefined, detach: async () => undefined },
    profileAuthority: { publish: async () => undefined },
    readySession: async () => session,
    // The broker's own launch, headless and as this user.
    spawnLongLived: (_command: string, args: string[], owner: ScreenSession) => {
      const child = spawn(process.env.OPENTEAM_BROWSER_TEST_EXECUTABLE!, ["--headless=new", ...args], { stdio: "ignore" });
      launched.push(child);
      owner.processes.push(child);
      return child;
    },
  });
  (broker as unknown as { sessions: Map<string, ScreenSession> }).sessions.set("bot", session);
  try {
    await mkdir(session.profileDirectory, { recursive: true });
    const tools = new RuntimeTools(broker as never, "http://127.0.0.1", "fixture", join(home, "workspace"), join(home, "pi-agent"));
    const turn = { botId: "bot", screenBotId: "bot", cwd: home, subagentType: "computerUse", taskConfiguration: {} } as unknown as ActiveTurn;
    const call = async (tool: string, args: Record<string, unknown> = {}) =>
      text(await (tools as unknown as { callBrowserUse(active: ActiveTurn, tool: string, args: unknown): Promise<unknown> }).callBrowserUse(turn, tool, args));
    const openTabs = async () => (await call("browser_tabs", { action: "list" })).split("\n").filter((line) => line.includes("127.0.0.1"));

    await call("browser_navigate", { url: url("/orders") });
    await call("browser_tabs", { action: "new", url: url("/cart") });
    const before = await openTabs();
    expect(before).toHaveLength(2);
    // Chromium writes its session a few seconds after a change.
    await Bun.sleep(4_000);

    const frozen = session.browserProcess!;
    frozen.kill("SIGSTOP");
    const started = Date.now();
    const snapshot = await call("browser_snapshot");
    const took = Date.now() - started;

    expect(snapshot).toStartWith("The browser had stopped answering, so it was restarted and its tabs were reopened.");
    // The call that found it frozen ran on the new browser, on the tab that was selected.
    expect(snapshot).toContain("Page /cart");
    expect(frozen.signalCode ?? frozen.exitCode).not.toBeNull();
    expect(launched).toHaveLength(2);
    expect(session.browserProcess).toBe(launched[1]!);
    // The same tabs, in the same order, under the same selection.
    expect(await openTabs()).toEqual(before);
    // The browser works again, and says so once.
    const typed = await call("browser_navigate", { url: url("/checkout") });
    expect(typed).toContain("/checkout");
    expect(typed).not.toContain("stopped answering");
    console.info(`restarted and answered in ${Math.round(took / 1000)} s`);
  } finally {
    for (const child of launched) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await broker.shutdown().catch(() => undefined);
    server.stop(true);
    if (network === undefined) delete process.env.OPENTEAM_COMPUTER_NETWORK; else process.env.OPENTEAM_COMPUTER_NETWORK = network;
    await rm(home, { recursive: true, force: true });
  }
}, 180_000);
