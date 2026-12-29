import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { refreshSessionHealth, tcpPortAccepts, viewerHttpResponds, waitForProcessExit } from "../src/screen/processes";
import type { ScreenSession } from "../src/screen/types";

describe("screen endpoint health", () => {
  test("requires both a listening port and a healthy viewer response", async () => {
    let status = 200;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("viewer", { status }),
    });
    try {
      expect(await tcpPortAccepts(server.port!)).toBe(true);
      expect(await viewerHttpResponds(server.port!)).toBe(true);
      status = 503;
      expect(await viewerHttpResponds(server.port!)).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("transient endpoint failures recover; two separate failures restart only the viewer", async () => {
    let status = 503;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("viewer", { status }),
    });
    const viewer = [spawn("/bin/sleep", ["30"], { stdio: "ignore" }), spawn("/bin/sleep", ["30"], { stdio: "ignore" })];
    try {
      const session = {
        state: "ready",
        lastHealthCheckAt: 0,
        rfbPort: server.port,
        viewerPort: server.port,
        destroyed: false,
        stopping: false,
        error: null,
        viewerProcesses: viewer,
      } as unknown as ScreenSession;
      await Promise.all([refreshSessionHealth(session), refreshSessionHealth(session)]);
      expect(session.state).toBe("ready");
      status = 200;
      session.lastHealthCheckAt = 0;
      await refreshSessionHealth(session);
      expect(session.state).toBe("ready");
      status = 503;
      session.lastHealthCheckAt = 0;
      await refreshSessionHealth(session);
      expect(session.viewerProcesses).toHaveLength(2);
      session.lastHealthCheckAt = 0;
      await refreshSessionHealth(session);
      // The bot's desktop keeps running; the next VNC connection starts a fresh viewer.
      expect(session.state).toBe("ready");
      expect(session.error).toBeNull();
      expect(session.viewerProcesses).toEqual([]);
      await waitForProcessExit(viewer, 3_000);
      expect(viewer.every((child) => child.signalCode !== null)).toBe(true);
    } finally {
      for (const child of viewer) child.kill("SIGKILL");
      server.stop(true);
    }
  });
});

describe("screen health without a viewer", () => {
  test("a desktop nobody is watching has no viewer endpoints to probe", async () => {
    const session = {
      state: "ready",
      lastHealthCheckAt: 0,
      rfbPort: 1,
      viewerPort: 1,
      destroyed: false,
      stopping: false,
      error: null,
      viewerProcesses: [],
    } as unknown as ScreenSession;
    for (let i = 0; i < 3; i++) {
      session.lastHealthCheckAt = 0;
      await refreshSessionHealth(session);
    }
    expect(session.state).toBe("ready");
    expect(session.lastHealthCheckAt).toBe(0);
  });
});

describe("screen process exit waits", () => {
  test("timed out shutdown waits release only their own listeners", async () => {
    const child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    const unrelated = () => {};
    child.on("exit", unrelated);
    try {
      for (let i = 0; i < 12; i++) await waitForProcessExit([child], 1);
      expect(child.listeners("exit")).toEqual([unrelated]);
      const pending = waitForProcessExit([child, child], 2_000);
      child.kill("SIGKILL");
      await pending;
      expect(child.listeners("exit")).toEqual([unrelated]);
    } finally {
      child.kill("SIGKILL");
      child.removeListener("exit", unrelated);
    }
  });

});
