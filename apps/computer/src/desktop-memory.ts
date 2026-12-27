import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const COMPUTER = "/sys/fs/cgroup";
const ROOT = join(COMPUTER, "desktops");
/** Room left for OpenTeam's own processes above what they hold, once they outgrow their reserve. */
const SERVICE_HEADROOM = 1.25;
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
  const bytes = parseMemoryLimit(process.env.OPENTEAM_DESKTOP_MEMORY_LIMIT!);
  const group = desktopGroup(botId);
  // Never create a fake hierarchy on a normal filesystem or silently fall back.
  if (!readFileSync(join(ROOT, "cgroup.subtree_control"), "utf8").split(/\s+/).includes("memory")) {
    throw new Error("Desktop memory controller is not initialized");
  }
  try { mkdirSync(group, { mode: 0o755 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return configure(group, bytes);
}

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

/**
 * What all desktops together may use. The computer starts with a reserve for OpenTeam's own
 * processes (docker/openteam-memory-setup.py). When they outgrow it the desktops' limit follows
 * them down, so the desktops still run out first: a full computer stalls the service itself, and
 * with it every bot. Never under half the computer; a service that large is the fault.
 */
export const sharedDesktopLimit = (computer: number, reserve: number, serviceUse: number): number =>
  Math.max(Math.floor(computer / 2), computer - Math.max(reserve, Math.ceil(serviceUse * SERVICE_HEADROOM)));

/**
 * Bring the desktops' shared limit in step with what OpenTeam's own processes hold. Returns the
 * limit now set, or null where the computer started without one and there is nothing to keep.
 */
export async function fitSharedDesktopLimit(root = COMPUTER): Promise<number | null> {
  // "max" reads as NaN.
  const size = (path: string) => Number(readFileSync(join(root, path), "utf8"));
  const computer = size("memory.max"), reserve = size("supervisor/memory.min"), current = size("desktops/memory.max");
  const serviceUse = memoryInUse(join(root, "supervisor"));
  if (![computer, reserve, current].every(Number.isFinite) || reserve <= 0 || serviceUse === null) return null;
  const next = sharedDesktopLimit(computer, reserve, serviceUse);
  if (Math.abs(next - current) < computer / 100) return current;
  // Under what the desktops hold, the kernel reclaims and kills there before the write returns.
  // The asynchronous write keeps that wait off the event loop.
  await writeFile(join(root, "desktops/memory.max"), String(next));
  const mib = (bytes: number) => Math.round(bytes / 1024 ** 2);
  console.info(`OpenTeam's own processes hold ${mib(serviceUse)} MiB; desktops now share ${mib(next)} MiB (was ${mib(current)})`);
  return next;
}

let sharedLimitTimer: ReturnType<typeof setInterval> | undefined;

/** Keep the desktops' shared limit fitted. Stops for good where there is none or it cannot be written. */
export function startSharedDesktopLimit(everyMs = 5_000): void {
  if (sharedLimitTimer || !desktopMemoryEnabled()) return;
  let fitting = false;
  const stop = () => { clearInterval(sharedLimitTimer); sharedLimitTimer = undefined; };
  sharedLimitTimer = setInterval(() => {
    if (fitting) return;
    fitting = true;
    fitSharedDesktopLimit()
      .then((limit) => { if (limit === null) stop(); })
      .catch((error) => {
        console.warn(`Could not adjust the desktops' shared memory limit (${error instanceof Error ? error.message : String(error)}); leaving it as it is`);
        stop();
      })
      .finally(() => { fitting = false; });
  }, everyMs);
  sharedLimitTimer.unref?.();
}
