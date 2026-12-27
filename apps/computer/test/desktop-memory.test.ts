import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMemorySettings, fitSharedDesktopLimit, parseMemoryLimit, parseMemorySettings, serviceReserve, sharedDesktopLimit } from "../src/desktop-memory";

const MB = 1024 * 1024;
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** The computer's memory groups as the kernel shows them, in megabytes. */
function computer(values: { max: number | "max"; reserve: number; desktops: number | "max"; service: number; serviceCache?: number }): string {
  const root = mkdtempSync(join(tmpdir(), "openteam-computer-memory-"));
  roots.push(root);
  const size = (value: number | "max") => value === "max" ? "max\n" : `${value * MB}\n`;
  for (const group of ["supervisor", "desktops"]) mkdirSync(join(root, group));
  writeFileSync(join(root, "memory.max"), size(values.max));
  writeFileSync(join(root, "supervisor/memory.min"), size(values.reserve));
  writeFileSync(join(root, "supervisor/memory.current"), size(values.service));
  writeFileSync(join(root, "supervisor/memory.stat"), `inactive_file ${(values.serviceCache ?? 0) * MB}\n`);
  writeFileSync(join(root, "desktops/memory.max"), size(values.desktops));
  return root;
}
const desktopLimit = (root: string) => Number(readFileSync(join(root, "desktops/memory.max"), "utf8")) / MB;

test("desktop limit uses binary sizes and rejects unlimited, ambiguous and unsafe values", () => {
  expect(parseMemoryLimit("10g")).toBe(10 * 1024 ** 3);
  expect(parseMemoryLimit("256MB")).toBe(256 * 1024 ** 2);
  expect(parseMemoryLimit("10737418240")).toBe(10 * 1024 ** 3);
  for (const value of ["", "0", "-1", "max", "10 GB", "1.5g", "12garbage", "8m", "999999999999999999999g"]) {
    expect(() => parseMemoryLimit(value)).toThrow();
  }
});

test("desktops share what the service leaves: its reserve, or a quarter more than it holds", () => {
  expect(sharedDesktopLimit(10_000 * MB, 2_000 * MB, 500 * MB)).toBe(8_000 * MB);
  expect(sharedDesktopLimit(10_000 * MB, 2_000 * MB, 1_600 * MB)).toBe(8_000 * MB);
  expect(sharedDesktopLimit(10_000 * MB, 2_000 * MB, 3_200 * MB)).toBe(6_000 * MB);
  // A service that has grown past two fifths of the computer no longer takes from the desktops.
  expect(sharedDesktopLimit(10_000 * MB, 2_000 * MB, 8_000 * MB)).toBe(5_000 * MB);
});

test("the desktops' shared limit follows the service down and back up", async () => {
  const root = computer({ max: 2000, reserve: 400, desktops: 1600, service: 300 });
  expect(await fitSharedDesktopLimit(root)).toBe(1600 * MB);
  // The service's page cache is not memory it needs.
  writeFileSync(join(root, "supervisor/memory.current"), `${900 * MB}\n`);
  writeFileSync(join(root, "supervisor/memory.stat"), `inactive_file ${600 * MB}\n`);
  expect(await fitSharedDesktopLimit(root)).toBe(1600 * MB);
  writeFileSync(join(root, "supervisor/memory.stat"), `inactive_file ${100 * MB}\n`);
  expect(await fitSharedDesktopLimit(root)).toBe(1000 * MB);
  expect(desktopLimit(root)).toBe(1000);
  // Changes under 1% of the computer are not worth a write.
  writeFileSync(join(root, "supervisor/memory.current"), `${910 * MB}\n`);
  expect(await fitSharedDesktopLimit(root)).toBe(1000 * MB);
  expect(desktopLimit(root)).toBe(1000);
  writeFileSync(join(root, "supervisor/memory.current"), `${300 * MB}\n`);
  expect(await fitSharedDesktopLimit(root)).toBe(1600 * MB);
  expect(desktopLimit(root)).toBe(1600);
});

test("a computer that started without a shared desktop limit is left alone", async () => {
  for (const values of [
    { max: 2000, reserve: 400, desktops: "max", service: 900 },
    { max: 2000, reserve: 0, desktops: 1600, service: 900 },
    { max: "max", reserve: 400, desktops: 1600, service: 900 },
  ] as const) {
    const root = computer(values);
    expect(await fitSharedDesktopLimit(root)).toBeNull();
    expect(readFileSync(join(root, "desktops/memory.max"), "utf8")).toBe(values.desktops === "max" ? "max\n" : `${values.desktops * MB}\n`);
  }
  await expect(fitSharedDesktopLimit("/nonexistent/openteam-memory")).rejects.toThrow();
});

const GB = 1024 * MB;
/** A computer with a 24 GiB ceiling, as on a 32 GiB host, and two desktops at the automatic 10 GiB. */
function settingsComputer() {
  const root = computer({ max: 24 * 1024, reserve: 4096, desktops: 20 * 1024, service: 500 });
  for (const desktop of ["a", "b"]) {
    mkdirSync(join(root, "desktops", desktop));
    writeFileSync(join(root, "desktops", desktop, "memory.max"), `${10 * GB}\n`);
  }
  const read = (path: string) => Number(readFileSync(join(root, path), "utf8"));
  return {
    root, read, request: join(root, "ceiling-request"),
    limits: () => ({ reserve: read("supervisor/memory.min"), shared: read("desktops/memory.max"), a: read("desktops/a/memory.max"), b: read("desktops/b/memory.max") }),
  };
}

test("the reserve is a fifth of the computer up to 4 GiB, as the computer sets it at start", () => {
  // docker/openteam-memory-setup.py; scripts/test-computer-memory-setup.py holds it to the same numbers.
  expect(serviceReserve(2 * GB)).toBe(429496729);
  expect(serviceReserve(64 * GB)).toBe(4 * GB);
});

test("automatic settings leave a computer as it started and ask the helper for all it may have", async () => {
  const { root, request, limits } = settingsComputer();
  await applyMemorySettings({ computerMemoryGb: null, desktopMemoryGb: null }, root, request);
  expect(readFileSync(request, "utf8")).toBe("max\n");
  expect(limits()).toEqual({ reserve: 4 * GB, shared: 20 * GB, a: 10 * GB, b: 10 * GB });
});

test("a lower ceiling resizes the reserve, the desktops' share and every desktop before the helper sets it", async () => {
  const { root, read, request, limits } = settingsComputer();
  await applyMemorySettings({ computerMemoryGb: 8, desktopMemoryGb: null }, root, request);
  expect(readFileSync(request, "utf8")).toBe(`${8 * GB}\n`);
  // Only the helper can write the ceiling itself.
  expect(read("memory.max")).toBe(24 * GB);
  const reserve = serviceReserve(8 * GB);
  // An automatic desktop gets 10 GiB, never more than the desktops share.
  expect(limits()).toEqual({ reserve, shared: 8 * GB - reserve, a: 8 * GB - reserve, b: 8 * GB - reserve });
  // The helper has set it: nothing more to change.
  writeFileSync(join(root, "memory.max"), `${8 * GB}\n`);
  await applyMemorySettings({ computerMemoryGb: 8, desktopMemoryGb: null }, root, request);
  expect(limits()).toEqual({ reserve, shared: 8 * GB - reserve, a: 8 * GB - reserve, b: 8 * GB - reserve });
  await applyMemorySettings({ computerMemoryGb: 8, desktopMemoryGb: 2 }, root, request);
  expect(limits()).toEqual({ reserve, shared: 8 * GB - reserve, a: 2 * GB, b: 2 * GB });
});

test("a ceiling above what the helper allows changes nothing until the helper raises it, and then only that far", async () => {
  const { root, request, limits } = settingsComputer();
  writeFileSync(join(root, "memory.max"), `${8 * GB}\n`);
  await applyMemorySettings({ computerMemoryGb: 8, desktopMemoryGb: 16 }, root, request);
  const small = serviceReserve(8 * GB);
  expect(limits()).toEqual({ reserve: small, shared: 8 * GB - small, a: 8 * GB - small, b: 8 * GB - small });
  await applyMemorySettings({ computerMemoryGb: 64, desktopMemoryGb: 16 }, root, request);
  expect(readFileSync(request, "utf8")).toBe(`${64 * GB}\n`);
  expect(limits()).toEqual({ reserve: small, shared: 8 * GB - small, a: 8 * GB - small, b: 8 * GB - small });
  // Three quarters of the host is as far as the helper goes.
  writeFileSync(join(root, "memory.max"), `${24 * GB}\n`);
  await applyMemorySettings({ computerMemoryGb: 64, desktopMemoryGb: 16 }, root, request);
  expect(limits()).toEqual({ reserve: 4 * GB, shared: 20 * GB, a: 16 * GB, b: 16 * GB });
  await applyMemorySettings({ computerMemoryGb: null, desktopMemoryGb: null }, root, request);
  expect(readFileSync(request, "utf8")).toBe("max\n");
  expect(limits()).toEqual({ reserve: 4 * GB, shared: 20 * GB, a: 10 * GB, b: 10 * GB });
});

test("a desktop limit an install still has in .env bounds the setting", async () => {
  const { root, request, limits } = settingsComputer();
  const before = process.env.OPENTEAM_DESKTOP_MEMORY_LIMIT;
  try {
    process.env.OPENTEAM_DESKTOP_MEMORY_LIMIT = "3g";
    await applyMemorySettings({ computerMemoryGb: null, desktopMemoryGb: 16 }, root, request);
    expect(limits().a).toBe(3 * GB);
    await applyMemorySettings({ computerMemoryGb: null, desktopMemoryGb: 2 }, root, request);
    expect(limits().a).toBe(2 * GB);
    // What Compose passes when .env has no limit.
    process.env.OPENTEAM_DESKTOP_MEMORY_LIMIT = "auto";
    await applyMemorySettings({ computerMemoryGb: null, desktopMemoryGb: 16 }, root, request);
    expect(limits().a).toBe(16 * GB);
  } finally {
    if (before === undefined) delete process.env.OPENTEAM_DESKTOP_MEMORY_LIMIT;
    else process.env.OPENTEAM_DESKTOP_MEMORY_LIMIT = before;
    await applyMemorySettings({ computerMemoryGb: null, desktopMemoryGb: null }, root, request);
  }
});

test("a computer that started without a reserve still sizes its desktops from the setting", async () => {
  const root = computer({ max: 24 * 1024, reserve: 0, desktops: "max", service: 500 });
  mkdirSync(join(root, "desktops/a"));
  writeFileSync(join(root, "desktops/a/memory.max"), "max\n");
  try {
    await applyMemorySettings({ computerMemoryGb: null, desktopMemoryGb: 4 }, root, join(root, "ceiling-request"));
    expect(readFileSync(join(root, "desktops/memory.max"), "utf8")).toBe("max\n");
    expect(readFileSync(join(root, "desktops/a/memory.max"), "utf8")).toBe(String(4 * GB));
  } finally {
    await applyMemorySettings({ computerMemoryGb: null, desktopMemoryGb: null }, root, join(root, "ceiling-request"));
  }
});

test("only whole sizes or automatic are taken from the server", () => {
  expect(parseMemorySettings({ computerMemoryGb: null, desktopMemoryGb: 4, updatedAt: "ignored" })).toEqual({ computerMemoryGb: null, desktopMemoryGb: 4 });
  for (const bad of [null, {}, { computerMemoryGb: 8 }, { computerMemoryGb: 0, desktopMemoryGb: null }, { computerMemoryGb: null, desktopMemoryGb: 1.5 }, { computerMemoryGb: "8", desktopMemoryGb: null }])
    expect(() => parseMemorySettings(bad)).toThrow("Invalid computer memory settings");
});
