import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fitSharedDesktopLimit, parseMemoryLimit, sharedDesktopLimit } from "../src/desktop-memory";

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
