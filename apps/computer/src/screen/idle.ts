import { execFile } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";

const DEFAULT_IDLE_MINUTES = 30;
/** A page that received data this recently is still live (a support chat, a feed, a call). */
export const LIVE_PAGE_WINDOW_MS = 2 * 60_000;

/**
 * How long a bot's browser and desktop may sit unused before they are closed to free memory
 * (OPENTEAM_DESKTOP_IDLE_MINUTES; 0 keeps them running).
 */
export function desktopIdleCloseMs(value = process.env.OPENTEAM_DESKTOP_IDLE_MINUTES): number {
  if (value === undefined || value.trim() === "") return DEFAULT_IDLE_MINUTES * 60_000;
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 60_000) : 0;
}

/**
 * Whether any of `pids` holds a download open: Chromium writes each one to `<name>.crdownload` and
 * keeps that file open until the download finishes or fails, even while it is stalled.
 */
export function downloadOpen(pids: Iterable<number>, proc = "/proc"): boolean {
  for (const pid of pids) {
    let fds: string[];
    try { fds = readdirSync(`${proc}/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      try { if (readlinkSync(`${proc}/${pid}/fd/${fd}`).endsWith(".crdownload")) return true; } catch { /* closed */ }
    }
  }
  return false;
}

/** Whether any client holds an established TCP connection to this local port (a VNC viewer). */
export function tcpClientsConnected(port: number, tables = ["/proc/net/tcp", "/proc/net/tcp6"]): boolean {
  for (const table of tables) {
    let text = "";
    try { text = readFileSync(table, "utf8"); } catch { continue; }
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      const local = fields[1];
      // State 01 is ESTABLISHED.
      if (!local || fields[3] !== "01") continue;
      if (Number.parseInt(local.slice(local.lastIndexOf(":") + 1), 16) === port) return true;
    }
  }
  return false;
}

// Helpers that outlive their parents: D-Bus activated services, and Chromium's crash handler.
const DESKTOP_HELPERS = new Set(["xfconfd", "chrome_crashpad", "at-spi-bus-laun", "at-spi2-registr", "dconf-service"]);

/**
 * Whether a process belongs to the desktop itself: one of its known helpers, or a descendant of
 * one of `parents` (D-Bus, the noVNC proxy, the bot browser). Children of the panel or the
 * desktop icons, such as apps a person opened, do not belong to it.
 */
export function ownedByDesktop(pid: number, parents: ReadonlySet<number>, proc = "/proc"): boolean {
  const comm = (() => { try { return readFileSync(`${proc}/${pid}/comm`, "utf8").trim(); } catch { return ""; } })();
  if (DESKTOP_HELPERS.has(comm)) return true;
  let current = pid;
  for (let depth = 0; depth < 32 && current > 1; depth++) {
    try {
      const stat = readFileSync(`${proc}/${current}/stat`, "utf8");
      current = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch {
      return false;
    }
    if (parents.has(current)) return true;
  }
  return false;
}

/** Established TCP sockets with their owning processes and per-socket timers (`ss -tinpH`). */
export function establishedSockets(): Promise<string> {
  return new Promise((resolve) => {
    execFile("ss", ["-tinpH", "state", "established"], { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, timeout: 5_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => resolve(error ? "" : stdout));
  });
}

/**
 * Whether any of `pids` holds a network connection that received data within `windowMs`: a page
 * still talking to a site (a chat waiting for an agent, live updates, polling, a call). Idle tabs
 * and pooled keep-alive sockets receive nothing. Connections to `ignoredLocalPort` (the browser's
 * DevTools port, which OpenTeam itself polls) don't count.
 */
/**
 * Whether one of `clients` (processes other than the browser) holds a connection to the browser's
 * DevTools port: a bot's own script driving the browser, which closing it would break.
 */
export function drivenBy(ss: string, clients: ReadonlySet<number>, debugPort: number): boolean {
  for (const line of ss.split("\n")) {
    if (!line || /^\s/.test(line)) continue;
    const peer = line.trim().split(/\s+/)[3] ?? "";
    if (Number(peer.slice(peer.lastIndexOf(":") + 1)) !== debugPort) continue;
    if ([...line.matchAll(/pid=(\d+)/g)].some((match) => clients.has(Number(match[1])))) return true;
  }
  return false;
}

export function receivedRecently(ss: string, pids: ReadonlySet<number>, ignoredLocalPort: number, windowMs = LIVE_PAGE_WINDOW_MS): boolean {
  const lines = ss.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!line || /^\s/.test(line)) continue;
    // The timers are on the indented line that follows each socket.
    const details = /^\s/.test(lines[index + 1] ?? "") ? lines[index + 1]! : "";
    const owners = [...line.matchAll(/pid=(\d+)/g)].map((match) => Number(match[1]));
    if (!owners.some((pid) => pids.has(pid))) continue;
    const local = line.trim().split(/\s+/)[2] ?? "";
    if (Number(local.slice(local.lastIndexOf(":") + 1)) === ignoredLocalPort) continue;
    const lastReceived = Number(details.match(/\blastrcv:(\d+)/)?.[1]);
    if (Number.isFinite(lastReceived) && lastReceived < windowMs) return true;
  }
  return false;
}

/** A process and all its descendants, from /proc. */
export function processTree(root: number, proc = "/proc"): Set<number> {
  const parents = new Map<number, number>();
  for (const name of (() => { try { return readdirSync(proc); } catch { return []; } })()) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`${proc}/${name}/stat`, "utf8");
      parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
    } catch { /* exited */ }
  }
  const tree = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, parent] of parents) if (tree.has(parent) && !tree.has(pid)) { tree.add(pid); grew = true; }
  }
  return tree;
}
