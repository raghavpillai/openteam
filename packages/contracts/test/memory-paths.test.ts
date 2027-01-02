// Virtual memory paths: what is one file, what is refused, and how errors read.
import { expect, test } from "bun:test";
import { canonicalMemoryPath, memoryLocation } from "../src/memory-management";

test("an over-long path is rejected before any quadratic scan", () => {
  // The length check comes first: a long run of spaces must not be scanned repeatedly.
  const raw = `/bot/workstream/a${" ".repeat(12_000)}b`;
  const started = performance.now();
  expect(() => canonicalMemoryPath(raw)).toThrow();
  expect(performance.now() - started).toBeLessThan(100);
});

test("a wrong path for a fixed file names the path to use", () => {
  let message = "";
  try {
    memoryLocation("behavior", "/bot/rules/reporting");
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain("/bot/rules");
  expect(message).not.toContain("/bot/workstream/<name>");
});

test("an unknown memory type is rejected instead of becoming a legacy journal write", () => {
  expect(() => memoryLocation("log" as never)).toThrow();
  expect(() => memoryLocation("note" as never)).toThrow();
});

test("a folder path with one trailing slash is accepted for recall", () => {
  expect(canonicalMemoryPath("/bot/workstream/")).toBe("/bot/workstream");
});

test("names normalize to one file, and paths outside the layout are refused", () => {
  const file = (name: string) => canonicalMemoryPath(`/bot/workstream/${name}`);
  expect(file("Fog Finch")).toBe(file("Fog-Finch"));
  expect(file("Café / Étude 42")).toBe(file("Cafe Etude 42"));
  expect(file("Café / Étude 42")).toBe("/bot/workstream/cafe-etude-42");
  expect(canonicalMemoryPath("/bot/person/Rin Vale")).not.toBe(canonicalMemoryPath("/bot/place/Rin Vale"));
  expect(canonicalMemoryPath("/Bot/Workstream/X")).toBe("/bot/workstream/x");
  for (const bad of [
    "/bot/workstream/..",
    "/bot/../me/profile",
    "/bot/workstream/a\\b",
    "/bot/workstream/a\u0000b",
    "/bot/workstream/a\nb",
    "/bot//rules",
    "/bot/workstream/a/b",
    "/bot/workstream/!!!",
    "/bot/workstream/🙂",
    `/bot/workstream/${"a".repeat(101)}`,
    "/other/x",
    "bot/rules",
  ])
    expect(() => canonicalMemoryPath(bad)).toThrow();
  // Encoded separators stay inside one name; nothing is decoded.
  expect(file("..%2f..%2frules")).toBe("/bot/workstream/2f-2frules");
  for (const raw of ["/bot/workstream/東京 Blue", "/bot/person/İstanbul", "/bot/place/ΟΔΟΣ", "/me/profile"]) {
    const once = canonicalMemoryPath(raw);
    expect(canonicalMemoryPath(once)).toBe(once);
  }
  expect(() => memoryLocation("workstream", "/bot/person/x")).toThrow();
  expect(() => memoryLocation("world", "/bot/workstream/x")).toThrow();
  expect(() => memoryLocation("world", "/me/person/x")).toThrow();
  expect(() => memoryLocation("user_profile", "/bot/rules")).toThrow();
  for (const type of ["profile", "journal", "shared_profile", "shared_journal"])
    expect(() => memoryLocation(type as never)).toThrow("Unknown memory type");
});
