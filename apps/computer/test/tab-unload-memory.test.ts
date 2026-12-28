import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMemorySettings } from "../src/desktop-memory";
import { computerMemoryShare, CRITICAL_AT, EMERGENCY_AT, memoryShare, memoryStall } from "../src/screen/tab-unload";

const MB = 1024 * 1024;
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** A memory group as the kernel shows it, in megabytes. */
function group(values: { max: number | "max"; current: number; activeFile?: number; inactiveFile?: number; mapped?: number; slab?: number; stalled?: number | null }): string {
  const root = mkdtempSync(join(tmpdir(), "openteam-memory-"));
  roots.push(root);
  writeFileSync(join(root, "memory.max"), values.max === "max" ? "max\n" : `${values.max * MB}\n`);
  writeFileSync(join(root, "memory.current"), `${values.current * MB}\n`);
  writeFileSync(join(root, "memory.stat"), [
    `active_file ${(values.activeFile ?? 0) * MB}`, `inactive_file ${(values.inactiveFile ?? 0) * MB}`,
    `file_mapped ${(values.mapped ?? 0) * MB}`, `slab_reclaimable ${(values.slab ?? 0) * MB}`, "",
  ].join("\n"));
  if (values.stalled !== null && values.stalled !== undefined)
    writeFileSync(join(root, "memory.pressure"), `some avg10=${values.stalled + 5}.00 avg60=1.00 avg300=0.50 total=1\nfull avg10=${values.stalled}.00 avg60=1.00 avg300=0.50 total=1\n`);
  return root;
}

test("page cache does not count as pressure, and a group without a limit has no share", () => {
  // 1 GB limit, 900 MB in use of which 500 MB is files read once and never mapped.
  expect(memoryShare(group({ max: 1000, current: 900, activeFile: 200, inactiveFile: 300, slab: 50 }))).toBeCloseTo(0.35, 5);
  expect(memoryShare(group({ max: "max", current: 900 }))).toBeNull();
  expect(memoryShare("/nonexistent/openteam-memory")).toBeNull();
});

test("a group pinned at its limit reads as about to hit it: program pages are not free memory", () => {
  // Measured on a desktop held at its 2500 MB limit: what is left of the file pages is program code.
  const pinned = group({ max: 2500, current: 2488, activeFile: 59, inactiveFile: 85, mapped: 104, slab: 0 });
  expect(memoryShare(pinned)!).toBeGreaterThanOrEqual(EMERGENCY_AT);
  // More mapped than the file lists hold (shared memory is mapped too) never counts as negative cache.
  expect(memoryShare(group({ max: 1000, current: 800, activeFile: 10, inactiveFile: 10, mapped: 90 }))).toBeCloseTo(0.8, 5);
});

test("processes already stalling for memory count as at the limit, but only with little left to give back", () => {
  const near = { max: 1000, current: 900, activeFile: 5, inactiveFile: 5, mapped: 10 };
  expect(memoryShare(group({ ...near, stalled: 2 }))).toBeCloseTo(0.9, 5);
  expect(memoryShare(group({ ...near, stalled: 25 }))).toBe(EMERGENCY_AT);
  expect(memoryShare(group({ ...near, stalled: null }))).toBeCloseTo(0.9, 5);
  // Stalling on disk reads with plenty of memory free is not something unloading tabs helps.
  const roomy = group({ max: 1000, current: 600, stalled: 40 });
  expect(memoryShare(roomy)!).toBeLessThan(CRITICAL_AT);
  expect(memoryStall(roomy)).toBeCloseTo(0.4, 5);
  expect(memoryStall("/nonexistent/openteam-memory")).toBe(0);
});

test("the computer is as full as the fuller of itself and the desktops' shared group", () => {
  // The desktops' limit is below the computer's, so they can be at theirs while the computer has room.
  const computer = group({ max: 2000, current: 1500 });
  expect(computerMemoryShare(computer)).toBeCloseTo(0.75, 5);
  cpSync(group({ max: 1200, current: 1140 }), join(computer, "desktops"), { recursive: true });
  expect(computerMemoryShare(computer)).toBeCloseTo(0.95, 5);
  cpSync(group({ max: "max", current: 1140 }), join(computer, "desktops"), { recursive: true });
  expect(computerMemoryShare(computer)).toBeCloseTo(0.75, 5);
  expect(computerMemoryShare("/nonexistent/openteam-memory")).toBeNull();
});

test("a desktop is fuller under a limit lowered in Settings, with nothing more in use", async () => {
  const computer = group({ max: 24 * 1024, current: 4000 });
  mkdirSync(join(computer, "supervisor"));
  writeFileSync(join(computer, "supervisor/memory.min"), `${4096 * MB}\n`);
  cpSync(group({ max: 20 * 1024, current: 3072 }), join(computer, "desktops"), { recursive: true });
  const desktop = join(computer, "desktops/a");
  cpSync(group({ max: 10 * 1024, current: 3072 }), desktop, { recursive: true });
  expect(memoryShare(desktop)).toBeCloseTo(0.3, 5);
  try {
    await applyMemorySettings({ computerMemoryGb: null, desktopMemoryGb: 4 }, computer, join(computer, "ceiling-request"));
    expect(memoryShare(desktop)).toBeCloseTo(0.75, 5);
  } finally {
    await applyMemorySettings({ computerMemoryGb: null, desktopMemoryGb: null }, computer, join(computer, "ceiling-request"));
  }
  expect(memoryShare(desktop)).toBeCloseTo(0.3, 5);
});
