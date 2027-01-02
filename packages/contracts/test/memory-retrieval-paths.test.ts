// Virtual memory paths: no spelling escapes its folder, canonical forms are stable when
// canonicalized again, and inputs at the length limit are handled in linear time.
import { expect, test } from "bun:test";
import { canonicalMemoryPath, memoryLocation } from "../src/memory-management";

const attempt = (raw: string) => {
  try {
    return canonicalMemoryPath(raw);
  } catch {
    return undefined;
  }
};

test("no spelling of a path escapes its folder or reaches another scope", () => {
  for (const raw of [
    "/bot/workstream/../rules",
    "/bot/workstream/..",
    "/bot/./rules",
    "/bot//rules",
    "//bot/rules",
    "/bot/workstream//x",
    "/bot/workstream/x//",
    "/me/../bot/rules",
    "/bot/workstream/a\\..\\rules",
    "/bot/rules\u0000",
    "/bot/rules\u0085x",
    "/bot/workstream/a\tb\u0007",
    "bot/rules",
    "../bot/rules",
    "／bot／rules",
    "/bot∕rules",
    "/team/profile",
    "/bot/workstream/a/b",
    "/bot/person/a/b/c",
    "",
    " ",
    "/bot/workstream/́",
    "/bot/workstream/​",
    "/bot/workstream/🙂🙂",
    `/bot/workstream/${"a".repeat(101)}`,
    `/bot/workstream/${"a".repeat(2000)}`,
  ])
    expect({ raw, path: attempt(raw) }).toEqual({ raw, path: undefined });
  // Nothing is decoded, so an encoded separator stays inside one name.
  expect(canonicalMemoryPath("/bot/workstream/%2e%2e%2frules")).toBe("/bot/workstream/2e-2e-2frules");
  expect(canonicalMemoryPath("/bot/workstream/..%2f..%2fme%2fprofile")).toBe("/bot/workstream/2f-2fme-2fprofile");
  // A path that resolves is always /bot or /me with at most two more names of letters, digits, marks and hyphens.
  for (const raw of ["/BOT/Rules/", " /me/profile ", "/bot/person/Rin  Vale", "/bot/place/Rin_Vale!", "/bot/workstream/Café / Étude 42"])
    expect(canonicalMemoryPath(raw)).toMatch(/^\/(bot|me)(\/[\p{L}\p{N}\p{M}-]+){1,2}$/u);
  // A type never accepts a file of another type or scope.
  for (const [type, path] of [
    ["workstream", "/me/profile"],
    ["workstream", "/bot/rules"],
    ["world", "/bot/workstream/x"],
    ["world", "/me/person/x"],
    ["behavior", "/bot/workstream/x"],
    ["user_profile", "/bot/rules"],
    ["behavior", "/bot/profile"],
    ["user_profile", "/me/journal"],
    ["workstream", "/bot/journal"],
  ] as const)
    expect(() => memoryLocation(type, path)).toThrow();
});

test("canonical paths of single code points are stable when canonicalized again", () => {
  // Every code point below U+3000 and a sample above it, alone and beside a Latin letter.
  let stable = 0;
  for (let cp = 0x20; cp <= 0x1ffff; cp += cp < 0x3000 ? 1 : 17) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ch = String.fromCodePoint(cp);
    for (const name of [ch, `a${ch}`, `${ch}a`, `A${ch}B`]) {
      const once = attempt(`/bot/person/${name}`);
      if (once === undefined) continue;
      expect({ name, twice: canonicalMemoryPath(once) }).toEqual({ name, twice: once });
      stable++;
    }
  }
  expect(stable).toBeGreaterThan(20_000);
});

test("inputs at the length limit are handled in linear time", () => {
  const cost = (raw: string) => {
    const started = process.cpuUsage();
    for (let i = 0; i < 20; i++) attempt(raw);
    const used = process.cpuUsage(started);
    return (used.user + used.system) / 20_000;
  };
  for (const raw of [
    `/bot/workstream/a${" ".repeat(1000)}b`,
    `/bot/workstream/${" /".repeat(500)}`,
    `/bot/workstream/${" \t".repeat(500)}`,
    `/${" ".repeat(1022)}`,
    `/bot/workstream/${"á".repeat(120)}`,
    `/bot/workstream/${"́".repeat(230)}`,
    `/bot/workstream/${"é-".repeat(115)}`,
  ])
    expect(cost(raw)).toBeLessThan(50);
});

test("canonicalMemoryPath is idempotent for Greek capitals that have no composed capital form", () => {
  // ΜΑΪ́ΟΥ typed in capitals with dialytika and tonos. Lowercasing after NFC leaves ϊ + U+0301 uncomposed.
  const once = canonicalMemoryPath("/bot/place/ΜΑΪ́ΟΥ");
  expect(once.normalize("NFC")).toBe(once);
  expect(canonicalMemoryPath(once)).toBe(once);
});

test("a Greek name gives the same file however often its path is canonicalized", () => {
  const raw = "/bot/person/Ϋ́λη"; // Ϋ́λη
  const reported = memoryLocation("world", raw).path; // what UpdateMemory reports
  const stored = memoryLocation("world", reported).path; // what the store saves after its own check
  expect(stored).toBe(reported);
});
