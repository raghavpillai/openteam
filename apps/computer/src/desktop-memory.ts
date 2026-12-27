import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rename, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const COMPUTER = "/sys/fs/cgroup";
const ROOT = join(COMPUTER, "desktops");
/** Where the memory-init helper reads the ceiling to set (docker/openteam-memory-init.c). */
const CEILING_REQUEST = "/run/openteam-memory-ceiling";
const GIB = 1024 ** 3;
/** The kernel stores limits in whole pages, so one read back can differ from the one written by up to a page. */
const PAGE = 65_536;
/** Room left for OpenTeam's own processes above what they hold, once they outgrow their reserve. */
const SERVICE_HEADROOM = 1.25;

/** Settings → Computers → Advanced, in GiB. null is Automatic. */
export type MemorySettings = { computerMemoryGb: number | null; desktopMemoryGb: number | null };
let settings: MemorySettings = { computerMemoryGb: null, desktopMemoryGb: null };
/** The ceiling last asked of the helper. */
let requestedCeiling: string | undefined;

/** Settings as the server sends them; anything else throws, and the last good answer stays. */
export function parseMemorySettings(value: unknown): MemorySettings {
  const { computerMemoryGb, desktopMemoryGb } = (value ?? {}) as Record<string, unknown>;
  const valid = (size: unknown): size is number | null => size === null || (Number.isSafeInteger(size) && (size as number) > 0);
  if (!valid(computerMemoryGb) || !valid(desktopMemoryGb)) throw new Error("Invalid computer memory settings");
  return { computerMemoryGb, desktopMemoryGb };
}

export function parseMemoryLimit(value: string): number {
  const match = /^(\d+)([kmgt]?)b?$/i.exec(value);
  const units = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };
  const bytes = match ? Number(match[1]) * units[match[2]!.toLowerCase() as keyof typeof units] : NaN;
  if (!Number.isSafeInteger(bytes) || bytes < 16 * 1024 ** 2) {
    throw new Error("OPENTEAM_DESKTOP_MEMORY_LIMIT must be an integer size of at least 16 MiB (for example 10g)");
  }
  return bytes;
}

function desktopGroup(botId: string): string {
  // Bot IDs are data, never filesystem paths. No agent can choose a parent group.
  return join(ROOT, createHash("sha256").update(botId).digest("hex"));
}

function desktopMemoryEnabled(): boolean {
  return Boolean(process.env.OPENTEAM_DESKTOP_MEMORY_LIMIT);
}

export function desktopMemoryForSpawn(botId: string): string | undefined {
  if (!desktopMemoryEnabled()) return undefined;
  if (process.platform !== "linux" || process.getuid?.() !== 0) {
    throw new Error("Per-desktop memory limits require the Linux computer supervisor");
  }
  if (!botId) throw new Error("A desktop ID is required for its memory limit");
  const bytes = desktopLimit();
  const group = desktopGroup(botId);
  // Never create a fake hierarchy on a normal filesystem or silently fall back.
  if (!readFileSync(join(ROOT, "cgroup.subtree_control"), "utf8").split(/\s+/).includes("memory")) {
    throw new Error("Desktop memory controller is not initialized");
  }
  try { mkdirSync(group, { mode: 0o755 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return configure(group, bytes);
}

/**
 * One desktop's limit: the setting, or 10 GiB when automatic. Never more than the desktops
 * share when the service keeps to its reserve, nor than a limit an install still has in `.env`.
 */
function desktopLimit(root = COMPUTER): number {
  const env = process.env.OPENTEAM_DESKTOP_MEMORY_LIMIT;
  let share = Infinity;
  try {
    // From the ceiling alone, not the reserve on disk: that one is a write behind while a new
    // ceiling is applied, and a desktop opened in between would get the difference as its limit.
    const ceiling = computerCeiling(root), most = ceiling - serviceReserve(ceiling);
    // NaN where the computer has no ceiling: nothing then bounds its desktops.
    if (most > 0) share = most;
  } catch { /* no ceiling to read */ }
  return Math.min((settings.desktopMemoryGb ?? 10) * GIB, env && env !== "auto" ? parseMemoryLimit(env) : Infinity, share);
}

/**
 * The ceiling the limits below it are sized from: the kernel's ("max" reads as NaN), or the one
 * chosen in Settings from the moment it is lower, before the helper has set it. The desktops
 * then give memory up first, and nothing is taken from the service.
 */
const computerCeiling = (root: string): number =>
  Math.min(Number(readFileSync(join(root, "memory.max"), "utf8")), settings.computerMemoryGb === null ? Infinity : settings.computerMemoryGb * GIB);

function configure(group: string, bytes: number): string {
  writeFileSync(join(group, "memory.max"), String(bytes));
  writeFileSync(join(group, "memory.swap.max"), "0");
  // Kill selection stays local to the over-budget desktop; do not kill its
  // entire GUI as a group when a single runaway process can be reclaimed.
  writeFileSync(join(group, "memory.oom.group"), "0");
  return group;
}

/** A desktop's memory group, or null when per-desktop groups are off. */
export const desktopMemoryGroup = (botId: string): string | null => desktopMemoryEnabled() ? desktopGroup(botId) : null;

/** Every process in a desktop's memory group, or null when per-desktop groups are off. */
export function desktopProcessIds(botId: string): number[] | null {
  if (!desktopMemoryEnabled()) return null;
  try {
    return readFileSync(join(desktopGroup(botId), "cgroup.procs"), "utf8").split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return null;
  }
}

export async function removeDesktopMemory(botId: string): Promise<void> {
  if (!desktopMemoryEnabled()) return;
  const group = desktopGroup(botId);
  try { await writeFile(join(group, "cgroup.kill"), "1"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  // Includes orphaned and double-forked descendants; PID reuse cannot target a
  // different desktop. Only called on explicit destroy or failed-session restart.
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await rmdir(group); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code !== "EBUSY") throw error;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  throw new Error("Desktop memory group is still populated after shutdown");
}

/**
 * Memory a cgroup cannot give back by dropping clean caches; null when it cannot be read.
 * Page cache is left out: it grows to fill any limit and says nothing about pressure.
 * Program code and libraries are file pages too (file_mapped) but stay in: dropped, they are read
 * straight back from disk, which is the stall itself. Counting them as free made a group pinned at
 * its limit read as 93% and never reach the tab unloader's last threshold.
 */
export function memoryInUse(group: string): number | null {
  try {
    const read = (name: string) => readFileSync(join(group, name), "utf8");
    const stat = new Map(read("memory.stat").split("\n").map((line) => line.split(" ") as [string, string]));
    const value = (key: string) => Number(stat.get(key) ?? 0);
    const cache = Math.max(0, value("active_file") + value("inactive_file") - value("file_mapped")) + value("slab_reclaimable");
    const used = Math.max(0, Number(read("memory.current")) - cache);
    return Number.isFinite(used) ? used : null;
  } catch {
    return null;
  }
}

/** What the service keeps of the computer: a fifth, at most 4 GiB. docker/openteam-memory-setup.py sets the same at start. */
export const serviceReserve = (computer: number): number => Math.min(Math.floor(computer / 5), 4 * GIB);

/**
 * What all desktops together may use. The computer starts with a reserve for OpenTeam's own
 * processes (docker/openteam-memory-setup.py). When they outgrow it the desktops' limit follows
 * them down, so the desktops still run out first: a full computer stalls the service itself, and
 * with it every bot. Never under half the computer; a service that large is the fault.
 */
export const sharedDesktopLimit = (computer: number, reserve: number, serviceUse: number): number =>
  Math.max(Math.floor(computer / 2), computer - Math.max(reserve, Math.ceil(serviceUse * SERVICE_HEADROOM)));

/**
 * Bring the desktops' shared limit in step with the computer's ceiling and with what OpenTeam's
 * own processes hold. Returns the limit now set, or null where the computer started without one
 * and there is nothing to keep.
 */
export async function fitSharedDesktopLimit(root = COMPUTER): Promise<number | null> {
  // "max" reads as NaN.
  const size = (path: string) => Number(readFileSync(join(root, path), "utf8"));
  const computer = computerCeiling(root);
  const started = size("supervisor/memory.min"), current = size("desktops/memory.max");
  const serviceUse = memoryInUse(join(root, "supervisor"));
  if (![computer, started, current].every(Number.isFinite) || started <= 0 || serviceUse === null) return null;
  const reserve = serviceReserve(computer);
  if (Math.abs(reserve - started) >= PAGE) await writeFile(join(root, "supervisor/memory.min"), String(reserve));
  const next = sharedDesktopLimit(computer, reserve, serviceUse);
  if (Math.abs(next - current) < computer / 100) return current;
  // Under what the desktops hold, the kernel reclaims and kills there before the write returns.
  // The asynchronous write keeps that wait off the event loop.
  await writeFile(join(root, "desktops/memory.max"), String(next));
  const mib = (bytes: number) => Math.round(bytes / 1024 ** 2);
  console.info(`Desktops now share ${mib(next)} MiB of the computer's ${mib(computer)} (was ${mib(current)}); OpenTeam's own processes hold ${mib(serviceUse)} MiB`);
  return next;
}

/**
 * Bring every memory limit in step with Settings: the desktops' shared limit, the computer's
 * ceiling, then each desktop's own limit. The computer cannot write its own ceiling (the kernel
 * refuses that from inside its cgroup namespace), so the memory-init helper is asked to. It sets
 * the smaller of the request and three quarters of the host's memory within a second, and the
 * limits below follow whatever ceiling is really there.
 */
export async function applyMemorySettings(next: MemorySettings, root = COMPUTER, request = CEILING_REQUEST): Promise<void> {
  settings = next;
  await fitSharedDesktopLimit(root);
  const ceiling = next.computerMemoryGb === null ? "max" : String(next.computerMemoryGb * GIB);
  if (ceiling !== requestedCeiling) {
    await writeFile(`${request}.new`, `${ceiling}\n`, { mode: 0o600 });
    await rename(`${request}.new`, request);
    requestedCeiling = ceiling;
  }
  const limit = desktopLimit(root);
  for (const entry of readdirSync(join(root, "desktops"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(root, "desktops", entry.name, "memory.max");
    try {
      // Under what the desktop holds, the kernel reclaims and kills there before the write returns.
      if (!(Math.abs(Number(readFileSync(file, "utf8")) - limit) < PAGE)) await writeFile(file, String(limit));
    } catch (error) {
      // A desktop closed meanwhile.
      if (!["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

let memoryLimitTimer: ReturnType<typeof setInterval> | undefined;

/**
 * Keep the memory limits fitted, and follow Settings within half a minute. A server that cannot
 * be asked changes nothing. A pass that fails is tried again: a full disk or a refused write can
 * pass, and without this loop the desktops' shared limit no longer follows the service.
 */
export function startMemoryLimits(load: () => Promise<unknown>, everyMs = 5_000): void {
  if (memoryLimitTimer || !desktopMemoryEnabled()) return;
  let fitting = false, loadAt = 0;
  let warned: string | undefined;
  const fit = () => {
    if (fitting) return;
    fitting = true;
    (async () => {
      if (performance.now() >= loadAt) {
        try { settings = parseMemorySettings(await load()); loadAt = performance.now() + 30_000; }
        catch { /* keep the last answer, and ask again on the next pass */ }
      }
      await applyMemorySettings(settings);
      warned = undefined;
    })()
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        // Said once per cause, not every five seconds.
        if (message !== warned) console.warn(`Could not adjust the computer's memory limits (${message}); leaving them as they are and trying again`);
        warned = message;
      })
      .finally(() => { fitting = false; });
  };
  memoryLimitTimer = setInterval(fit, everyMs);
  memoryLimitTimer.unref?.();
  fit();
}
