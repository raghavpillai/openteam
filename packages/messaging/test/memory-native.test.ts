import { expect, test } from "bun:test";
import { canonicalMemoryPath, memoryLocation } from "@openteam/contracts";
import { dreamDay } from "../src/memory-dream";
import { MemoryPlanRejected, parseMemoryPlan } from "../src/memory-plan";
import { recallMemoryResult } from "../src/recall-memory";

test("dream windows follow the owner's calendar and survive a missing local hour", () => {
  expect(dreamDay(new Date("2026-03-08T09:59:00Z"), "America/Los_Angeles")).toBeNull();
  expect(dreamDay(new Date("2026-03-08T10:00:00Z"), "America/Los_Angeles")).toBe("2026-03-08");
  expect(dreamDay(new Date("2026-03-08T13:00:00Z"), "America/Los_Angeles")).toBeNull();
  expect(dreamDay(new Date("2026-12-31T17:00:00Z"), "Asia/Tokyo")).toBe("2027-01-01");
});

test("typed memory destinations are canonical and cannot cross scopes", () => {
  expect(canonicalMemoryPath("/bot/workstream/Café / Étude 42")).toBe(
    "/bot/workstream/cafe-etude-42"
  );
  expect(canonicalMemoryPath("/bot/workstream/서울")).toBe("/bot/workstream/서울");
  expect(memoryLocation("behavior")).toEqual({
    path: "/bot/rules",
    scope: "agent",
    tier: "profile",
  });
  expect(memoryLocation("user_profile")).toEqual({
    path: "/me/profile",
    scope: "user",
    tier: "profile",
  });
  expect(() => memoryLocation("behavior", "/bot/profile")).toThrow();
  expect(() => memoryLocation("user_profile", "/me/journal")).toThrow();
  expect(() => memoryLocation("behavior", "/me/profile")).toThrow();
  for (const path of [
    "/me/profile",
    "/bot/place/item",
    "/bot/workstream/../rules",
    "/bot/workstream/",
    "/bot/workstream/..",
    "/bot/workstream/a/b",
    "/bot/workstream/a\\b",
  ]) {
    expect(() => memoryLocation("workstream", path)).toThrow();
  }
});

test("filters precede ranking and literal fallback, dates use half-open UTC ranges", () => {
  const rows = ["Ridge.", "Ridgeway.", "Ridge."].map((content, i) => ({
    content,
    scope: "agent" as const,
    tier: "log",
    path: i === 2 ? "/bot/workstream/finch-two" : "/bot/workstream/finch",
    createdAt: new Date(Date.UTC(2026, 11, 28 + i)),
  }));
  const query = { query: "ridge", after: "2026-12-29", before: "2026-12-30" };
  expect(recallMemoryResult(query, rows)).toContain("Ridgeway.");
  expect(recallMemoryResult({ query: "ridge", path: "/bot/workstream/finch" }, rows)).toContain(
    "2 facts searched"
  );
  expect(() => recallMemoryResult({ action: "open", path: "/bot/workstream/missing" }, rows)).toThrow(
    "Memory file not found"
  );
  expect(recallMemoryResult({ action: "open", path: "/bot/workstream/finch", after: "2026-12-31" }, rows))
    .toBe("No facts in /bot/workstream/finch.");
  expect(() => recallMemoryResult({ action: "open", path: "/bot/workstream" }, rows)).toThrow(
    "/bot/workstream is a folder. Use action list to see its files."
  );
  expect(() => recallMemoryResult({ action: "list", path: "/bot/workstreams" }, rows)).toThrow(
    "Unknown memory path /bot/workstreams"
  );
  // Optional fields a model fills with null or an empty string count as absent.
  expect(
    recallMemoryResult({ query: "ridge", path: "", type: null, cursor: "", after: " ", before: null }, rows)
  ).toBe(recallMemoryResult({ query: "ridge" }, rows));
  for (const [input, message] of [
    [{ query: "ridge", before: "2026-02-30" }, "Use a valid UTC date in YYYY-MM-DD format"],
    [{ query: "ridge", after: "yesterday" }, "Use a valid UTC date in YYYY-MM-DD format"],
    [{ action: "open" }, "Open requires a file path"],
    [{ action: "list", query: "ridge" }, "Only search accepts a query"],
    [{ action: "unknown" }, "Unknown RecallMemory action"],
  ] as const) {
    expect(() => recallMemoryResult(input, rows)).toThrow(message);
  }
});

test("automatic plans reject cross-scope writes, hidden ids, incomplete revisions, and cycles as a unit", () => {
  const shown = ["A", "B", "C"].map((id, i) => ({
    id,
    path: i < 2 ? "/bot/rules" : "/bot/place/lima",
    tier: i < 2 ? "profile" : "log",
    fact: id,
  }));
  const change = { action: "replace", id: "A", fact: "New A" };
  expect(parseMemoryPlan("NONE", shown)).toEqual([]);
  expect(parseMemoryPlan('[{"action":"merge","id":"A","into":"B"}]', shown)).toHaveLength(1);
  for (const invalid of [
    { action: "add", type: "user_profile", fact: "shared" },
    { action: "add", type: "behavior", scope: "user", fact: "shared" },
    { action: "add", type: "workstream", path: "/me/profile", fact: "shared" },
    { action: "replace", id: "unseen", fact: "hidden" },
    { action: "replace", id: "B", fact: "A" },
    { action: "merge", id: "B", into: "A" },
    { action: "merge", id: "B", into: "C" },
    { action: "forget", id: "C" },
    { ...change, fact: "different" },
  ])
    expect(() => parseMemoryPlan(JSON.stringify([change, invalid]), shown)).toThrow();
});

test("a reply in the earlier tagged-line format is refused whole, whatever its lines say", () => {
  const shown = [{ id: "A", fact: "Old.", path: "", tier: "profile" }];
  for (const reply of [
    "profile: Early riser.",
    "log: A valid observation.",
    "note: Event in March.",
    "note: nothing new to save here.",
    "profile: NONE",
    "remove: Old.",
    'replace: {"old":"Old.","fact":"New."}',
    '```text\n- profile: Early riser.\n\n2. note: Event in March.\nreplace: {"old":"Old.","fact":"New."}\n```',
    "user_profile: Unapproved sharing.",
    "Unstructured model explanation.",
  ])
    expect(() => parseMemoryPlan(reply, shown)).toThrow(MemoryPlanRejected);
});

test("automatic replacements cannot retype a record or merge across unfiled tiers", () => {
  const shown = [
    { id: "A", fact: "A preference.", path: "", tier: "profile" },
    { id: "B", fact: "A meeting.", path: "", tier: "log" },
    { id: "C", fact: "[note] Tentative.", path: "", tier: "note" },
  ];
  const replace = (id: string, fact: string) => ({ action: "replace", id, fact });
  const parse = (...changes: unknown[]) => parseMemoryPlan(JSON.stringify(changes), shown);
  expect(parse(replace("C", "[note] More detail."))).toHaveLength(1);
  for (const changes of [
    [replace("A", "a  MEETING.")],
    [replace("B", "A preference.")],
    [replace("C", "Now a journal fact.")],
    [replace("A", "[note] Downgrade.")],
    [replace("A", "Shared target."), replace("B", "Shared target.")],
    [{ action: "add", type: "profile", fact: "New target." }, replace("B", "New target.")],
    [{ action: "add", type: "behavior", fact: "[note] Wrong tier." }],
  ]) {
    expect(() => parse(...changes)).toThrow("Invalid memory review plan");
  }
});
