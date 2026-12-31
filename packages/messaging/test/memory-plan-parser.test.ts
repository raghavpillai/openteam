// What an automatic review may answer, and what the parser must refuse. No database needed.
// A refusal must be a MemoryPlanRejected: any other error is retried as a provider outage.
import { expect, test } from "bun:test";
import { MemoryPlanRejected, parseMemoryPlan, reviewRecords } from "../src/memory-plan";

const shown = [
  { id: "a", fact: "The user prefers tea.", path: "", tier: "profile" },
  { id: "b", fact: "The user prefers green tea.", path: "", tier: "profile" },
  { id: "c", fact: "Shipped v1 on Monday.", path: "", tier: "log" },
  { id: "d", fact: "[note] likes brevity", path: "", tier: "note" },
  { id: "e", fact: "Lead with decisions.", path: "/bot/rules", tier: "profile" },
  { id: "f", fact: "River uses cobalt.", path: "/bot/workstream/river", tier: "log" },
  { id: "g", fact: "River ships in May.", path: "/bot/workstream/river", tier: "log" },
];
const J = (value: unknown) => JSON.stringify(value);
const parse = (raw: string) => parseMemoryPlan(raw, shown);

for (const reply of ["None", "none", "NONE.", "", " \n", "```\nnone\n```"])
  test(`${J(reply)} is read as no change`, () => {
    expect(parse(reply)).toEqual([]);
  });

test("a replacement cannot be paired with re-adding the old value in another file", () => {
  // "Never append a conflicting fact alongside the previous one" is only checked within one file.
  expect(() =>
    parse(
      J([
        { action: "replace", id: "a", fact: "The user prefers coffee." },
        { action: "add", type: "behavior", fact: "The user prefers tea." },
      ])
    )
  ).toThrow(MemoryPlanRejected);
});

test("accepted shapes", () => {
  expect(parse("NONE")).toEqual([]);
  expect(parse("[]")).toEqual([]);
  expect(parse("```json\nNONE\n```")).toEqual([]);
  expect(parse("```JSON\r\n[]\r\n```")).toEqual([]);
  expect(
    parse(J(Array.from({ length: 16 }, (_, i) => ({ action: "add", type: "behavior", fact: `Fact ${i}.` }))))
  ).toHaveLength(16);
  // A replace whose text only differs in case or spacing is dropped as a no-op.
  expect(parse(J([{ action: "replace", id: "a", fact: "the user  PREFERS tea." }]))).toEqual([]);
  expect(parse(J([{ action: "merge", id: "f", into: "g" }]))).toHaveLength(1);
  expect(parse(J([{ action: "replace", id: "d", fact: "[note] other" }]))).toHaveLength(1);
});

const rejected: Record<string, unknown> = {
  "seventeen changes": Array.from({ length: 17 }, (_, i) => ({ action: "add", type: "behavior", fact: `Fact ${i}.` })),
  "a 501 character fact": [{ action: "add", type: "behavior", fact: "x".repeat(501) }],
  "a NUL": [{ action: "add", type: "behavior", fact: "a\u0000b" }],
  "a [note] prefix on a profile fact": [{ action: "add", type: "behavior", fact: "[note] sneaky" }],
  "a [note] prefix on a journal replacement": [{ action: "replace", id: "c", fact: "[note] x" }],
  "a note replaced by a plain fact": [{ action: "replace", id: "d", fact: "plain" }],
  "the shared profile type": [{ action: "add", type: "user_profile", fact: "x" }],
  "a shared type": [{ action: "add", type: "shared_profile", fact: "x" }],
  "a shared path": [{ action: "add", type: "world", path: "/me/profile", fact: "x" }],
  "path traversal": [{ action: "add", type: "world", path: "/bot/person/../rules", fact: "x" }],
  "a rule path for a project": [{ action: "add", type: "workstream", path: "/bot/rules", fact: "x" }],
  "a null path": [{ action: "add", type: "behavior", fact: "x", path: null }],
  "an extra field": [{ action: "add", type: "behavior", fact: "x", scope: "user" }],
  "an id that was not shown": [{ action: "replace", id: "zzz", fact: "x" }],
  "two replacements of one fact": [
    { action: "replace", id: "a", fact: "One." },
    { action: "replace", id: "a", fact: "Two." },
  ],
  "a tier change by text": [{ action: "replace", id: "a", fact: "Shipped v1 on Monday." }],
  "a chain": [
    { action: "replace", id: "a", fact: "The user prefers green tea." },
    { action: "replace", id: "b", fact: "Other." },
  ],
  "a merge cycle": [
    { action: "merge", id: "f", into: "g" },
    { action: "merge", id: "g", into: "f" },
  ],
  "a self merge": [{ action: "merge", id: "f", into: "f" }],
  "a merge across files": [{ action: "merge", id: "e", into: "a" }],
  "a merge across tiers": [{ action: "merge", id: "a", into: "c" }],
  "a merge target that is also replaced": [
    { action: "merge", id: "f", into: "g" },
    { action: "replace", id: "g", fact: "New." },
  ],
  "re-adding a replaced value in the same file": [
    { action: "replace", id: "f", fact: "River uses teal." },
    { action: "add", type: "workstream", path: "/bot/workstream/River", fact: "river uses COBALT." },
  ],
  "a delete action": [{ action: "delete", id: "a" }],
  "a nested array": [[{ action: "add", type: "behavior", fact: "x" }]],
  "an object": { action: "add", type: "behavior", fact: "x" },
};
for (const [name, plan] of Object.entries(rejected))
  test(`rejects ${name}`, () => {
    expect(() => parse(J(plan))).toThrow(MemoryPlanRejected);
  });

for (const [name, raw] of Object.entries({
  "an array inside prose": `Here is the plan:\n${J([{ action: "add", type: "behavior", fact: "x" }])}`,
  "text after a code fence": "```json\n[]\n```\nDone.",
  "two code fences": '```json\n[]\n```\n```json\n[{"action":"delete"}]\n```',
  "a tagged line before JSON": 'profile: x\n[{"action":"add","type":"behavior","fact":"y"}]',
  "a tagged profile line": "profile: The user lives in Lyon.",
  "a tagged note that is prose": "note: nothing new to save here.",
  "a tagged remove line": "remove: The user prefers tea.",
  "a tagged replace line": 'replace: {"old":"The user prefers tea.","fact":"The user prefers coffee."}',
  "a bulleted tagged line": "- log: Shipped v2 on Tuesday.",
  "a __proto__ field": '[{"action":"add","type":"behavior","fact":"x","__proto__":{"a":1}}]',
}))
  test(`rejects ${name}`, () => {
    expect(() => parse(raw)).toThrow(MemoryPlanRejected);
  });

test("a record newer than the evidence is left alone, and its date is shown to the reviewer", () => {
  const asOf = new Date("2026-12-01T00:00:00Z");
  const dated = [
    { ...shown[0]!, createdAt: new Date("2026-11-01T00:00:00Z") },
    { ...shown[1]!, createdAt: new Date("2026-12-20T00:00:00Z") },
  ];
  const plan = J([
    { action: "replace", id: "a", fact: "The user prefers coffee." },
    { action: "replace", id: "b", fact: "The user prefers oolong." },
  ]);
  expect(parseMemoryPlan(plan, dated, { asOf })).toEqual([
    { action: "replace", source: dated[0]!, fact: "The user prefers coffee." },
  ]);
  expect(reviewRecords(dated)).toContain('"learned":"2026-12-20"');
});
