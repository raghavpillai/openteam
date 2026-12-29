import type { NetworkEgress, NetworkQuality, NetworkConnectivity } from "@openteam/contracts/browser-network";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { createNetworkDiagnostics, sanitizeNetworkDiagnostic } from "@openteam/plugin-sdk/browser-network/diagnostics";
import { nodeBinary } from "./node-runtime";

const browserProxyPort = Number(process.env.OPENTEAM_BROWSER_PROXY_PORT ?? 18791);
if (!Number.isInteger(browserProxyPort) || browserProxyPort < 1024 || browserProxyPort > 65535)
  throw new Error("Invalid browser proxy port");
/** Chromium's network flags. `extensions` stay enabled when the proxy mode turns the rest off. */
export const managedBrowserNetworkArguments = (extensions: readonly string[] = [], port = browserProxyPort) =>
  process.env.OPENTEAM_COMPUTER_NETWORK === "1"
    ? ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]
    : [
        `--proxy-server=socks5://127.0.0.1:${port}`,
        "--proxy-bypass-list=<-loopback>",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--webrtc-ip-handling-policy=disable_non_proxied_udp",
        extensions.length ? `--disable-extensions-except=${extensions.join(",")}` : "--disable-extensions",
      ];

/** Start attempts, each with double the previous deadline, before the computer gives up. */
export const FIRST_START_ATTEMPTS = 3;

export async function startBrowserNetwork(
  serverUrl: string,
  token: string,
  timings: { startMs?: number; retryMs?: number } = {}
) {
  const startMs = timings.startMs ?? 10_000;
  const retryMs = timings.retryMs ?? 3000;
  const logNetwork = createNetworkDiagnostics("computer");
  const computerNetwork = process.env.OPENTEAM_COMPUTER_NETWORK === "1";
  if (computerNetwork && !existsSync("/run/openteam-network-ready"))
    throw new Error("Computer network routing is not initialized");
  // Use the image's Node runtime for TCP streams. Bun versions in existing images
  // can discard pending TCP bytes on half-close; browser downloads must not depend on it.
  let child: ChildProcess | undefined,
    stopping = false,
    retry: ReturnType<typeof setTimeout> | undefined,
    starting = true,
    tun: ChildProcess | undefined;
  type Diagnostic = NetworkEgress | NetworkQuality;
  const probes = new Map<
    string,
    {
      id: string;
      resolve: (result: Diagnostic) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      promise: Promise<Diagnostic>;
    }
  >();
  const failProbe = (kind: string) => {
    const probe = probes.get(kind);
    if (probe) {
      clearTimeout(probe.timer);
      probe.reject(new Error("Could not check browser exit connection"));
      probes.delete(kind);
    }
  };
  const failProbes = () => {
    for (const kind of probes.keys()) failProbe(kind);
  };
  let state: { ready: boolean; mode: string | null; activeConnections: number; routeEpoch?: string; connectivity?: NetworkConnectivity } = { ready: false, mode: null, activeConnections: 0 };
  const ensureTun = async () => {
    if (!computerNetwork) return;
    if (!tun || tun.exitCode !== null || tun.signalCode !== null || !tun.pid) {
      tun = spawn(
        "/usr/lib/openteam/bin/tun2socks",
        [
          "--device",
          "tun://openteam0",
          "--proxy",
          `socks5://127.0.0.1:${browserProxyPort}`,
          "--mtu",
          "1500",
          "--loglevel",
          "error",
        ],
        { env: { PATH: process.env.PATH }, stdio: "ignore" }
      );
      tun.once("error", () => {});
      tun.once("exit", () => {
        logNetwork({ event: "tunnel_exited", activeConnections: state.activeConnections, epoch: state.routeEpoch });
        state = { ready: false, mode: null, activeConnections: 0 };
        // Withdraw the applied route/lease as soon as the data path disappears.
        // The worker's exit handler restarts both paths, in order.
        child?.kill();
      });
    }
    for (let attempt = 0; attempt < 100; attempt++) {
      if (stopping || !tun.pid || tun.exitCode !== null || tun.signalCode !== null) break;
      try {
        if (readFileSync("/sys/class/net/openteam0/carrier", "utf8").trim() === "1") return;
      } catch {
        /* A persistent but detached TUN reports no carrier. */
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    tun.kill();
    throw new Error("Computer network interface did not become ready");
  };
  const launch = async (deadlineMs = startMs) => {
    await ensureTun();
    return new Promise<void>((resolve, reject) => {
      const adjacent = join(import.meta.dirname, "browser-network-worker.mjs");
      const workerPath = existsSync(adjacent)
        ? adjacent
        : join(import.meta.dirname, "../dist/browser-network-worker.mjs");
      const worker = spawn(nodeBinary(), [workerPath], {
        env: {
          PATH: process.env.PATH,
          ...(computerNetwork ? { LD_PRELOAD: "/usr/lib/openteam/lib/network-mark.so" } : {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      child = worker;
      // Keeping stdin open also ties the worker's lifetime to the gateway, even on SIGKILL.
      worker.stdin!.on("error", () => {});
      worker.stdin!.write(
        JSON.stringify({ serverUrl, token, port: browserProxyPort, computerNetwork }) + "\n"
      );
      let pending = "",
        started = false;
      const timeout = setTimeout(() => {
        worker.kill();
        reject(new Error("Browser network worker failed to start"));
      }, deadlineMs);
      worker.stdout!.setEncoding("utf8");
      worker.stdout!.on("data", (chunk: string) => {
        pending += chunk;
        let end: number;
        while ((end = pending.indexOf("\n")) !== -1) {
          if (end > 8192) { worker.kill(); return; }
          const line = pending.slice(0, end);
          pending = pending.slice(end + 1);
          try {
            const value = JSON.parse(line);
            const event = sanitizeNetworkDiagnostic(value.diagnostic);
            if (event) logNetwork(event);
            if (value.started && !started) {
              logNetwork({ event: "worker_started" });
              started = true;
              clearTimeout(timeout);
              resolve();
            }
            for (const [kind, current] of probes) {
              if (value.id !== current.id) continue;
              probes.delete(kind);
              clearTimeout(current.timer);
              if (value.result) current.resolve(value.result);
              else current.reject(new Error("Could not check browser exit connection"));
            }
            if (typeof value.ready === "boolean")
              state = {
                ready: value.ready,
                mode: value.mode ?? null,
                activeConnections: value.activeConnections ?? 0,
                routeEpoch: value.routeEpoch,
                connectivity: value.connectivity,
              };
          } catch {
            /* Never forward potentially sensitive child output. */
          }
        }
        if (pending.length > 8192) worker.kill();
      });
      worker.stderr!.resume();
      worker.on("error", () => {
        clearTimeout(timeout);
        reject(new Error("Could not start browser network worker"));
      });
      worker.once("exit", () => {
        logNetwork({ event: "worker_exited", activeConnections: state.activeConnections, epoch: state.routeEpoch });
        clearTimeout(timeout);
        failProbes();
        state = { ready: false, mode: null, activeConnections: 0 };
        if (!started) reject(new Error("Browser network worker exited before startup"));
        // A worker that timed out at startup exits after its launch already failed
        // and scheduled a restart; a superseded worker must not start another chain.
        if (child === worker) scheduleRestart();
      });
    });
  };
  // Exactly one pending restart: the startup-timeout and exit paths both ask for one.
  // The first start retries in place below, so nothing is scheduled until it succeeds.
  const scheduleRestart = () => {
    if (stopping || starting) return;
    clearTimeout(retry);
    retry = setTimeout(() => void restart(), retryMs);
    retry.unref();
  };
  const restart = async () => {
    if (stopping) return;
    try {
      await launch();
    } catch {
      scheduleRestart();
    }
  };
  // A starved host can miss one start deadline. Exiting would restart the whole
  // computer into the same race, so give the first start more time before failing.
  for (let attempt = 1; starting; attempt++) {
    try {
      await launch(startMs * 2 ** (attempt - 1));
      starting = false;
    } catch (error) {
      if (attempt < FIRST_START_ATTEMPTS) continue;
      stopping = true;
      tun?.kill();
      child?.kill();
      throw error;
    }
  }
  const diagnostic = <T extends Diagnostic>(kind: "egress" | "quality"): Promise<T> => {
    const existing = probes.get(kind);
    if (existing) return existing.promise as Promise<T>;
    // Status is an observation, not admission authority: it may lag a handover.
    // The worker checks its live lease before opening any diagnostic connection.
    if (stopping || !child?.stdin?.writable)
      return Promise.reject(new Error("Browser connection unavailable"));
    const id = randomUUID();
    let resolve!: (result: Diagnostic) => void, reject!: (error: Error) => void;
    const promise = new Promise<Diagnostic>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    probes.set(kind, {
      id,
      promise,
      resolve,
      reject,
      timer: setTimeout(() => failProbe(kind), kind === "quality" ? 22_000 : 9000),
    });
    child.stdin.write(JSON.stringify({ op: kind, id }) + "\n", (error) => {
      if (error) failProbe(kind);
    });
    return promise as Promise<T>;
  };
  return {
    status: () => ({
      ...state,
      ready:
        state.ready &&
        (!computerNetwork || (!!tun?.pid && tun.exitCode === null && tun.signalCode === null)),
    }),
    egress: () => diagnostic<NetworkEgress>("egress"),
    quality: () => diagnostic<NetworkQuality>("quality"),
    close: async () => {
      stopping = true;
      failProbes();
      clearTimeout(retry);
      tun?.kill();
      const worker = child;
      if (!worker || worker.exitCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          worker.kill("SIGKILL");
          resolve();
        }, 2000);
        worker.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        worker.kill("SIGTERM");
      });
    },
  };
}
