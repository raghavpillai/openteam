// Offline differential evaluation. --strict fails on any production difference.
import assert from "node:assert/strict";
import { memoryFileId, memoryLogicalId } from "../../packages/messaging/src/memory-facts";
import { recallMemoryResult } from "../../packages/messaging/src/recall-memory";
import { cases } from "./cases";
import { folder, folderSearches } from "./folder";
import { fileRows, paginate, rank } from "./hypothesis";

function adapter(input: ReturnType<typeof fileRows>) {
  // Supply prefiltered records to isolate ranking from scope selection.
  const rows = input.map(({ id, content, path }, i) => ({
    id,
    content,
    path,
    name: path.slice(path.lastIndexOf("/") + 1).replaceAll("-", " "),
    createdAt: new Date(Date.UTC(2026, 11, 29, 12, 0, i)),
    scope: "agent" as const,
    tier: "log",
  }));
  return (query: string) => {
    const result = recallMemoryResult({ query }, rows);
    if (result.startsWith("No facts ")) return [];
    const [header, ...lines] = result.split("\n");
    assert.ok(header);
    assert.match(header, /^Top \d+ match/);
    assert.equal(lines.length, Number(header.split(" ")[1]));
    return lines.map((line) => {
      const found = rows.filter((row) => line.endsWith(` ${row.content} [id: ${row.id}; active]`));
      assert.equal(found.length, 1, `Unexpected recall format: ${line}`);
      assert.ok(found[0]);
      return found[0].id;
    });
  };
}

function compare(
  path: string,
  rows: ReturnType<typeof fileRows>,
  searches: [string, string][],
  separator: string
) {
  const recall = adapter(rows);
  const ids = new Set(rows.map((row) => row.id));
  assert.equal(ids.size, rows.length);
  assert.equal(new Set(searches.map(([q]) => q)).size, searches.length);
  return searches.map(([query, expected]) => {
    const ordered = expected ? expected.split(separator) : [];
    assert.ok(ordered.every((id) => ids.has(id)));
    assert.equal(new Set(ordered).size, ordered.length);
    return {
      path,
      size: rows.length,
      query,
      expected,
      separator,
      actual: recall(query).join(separator),
      model: rank(query, rows).join(separator),
    };
  });
}

const files = cases.flatMap(({ path, facts, searches }) =>
  compare(path, fileRows(path, facts), searches, "")
);
const folders = compare("/bot/workstream", folder, folderSearches, " ");
const results = [...files, ...folders];
for (const key of ["actual", "model"] as const) {
  const misses = results.filter((row) => row.expected !== row[key]);
  console.log(
    key === "actual" ? "OpenTeam" : "Candidate",
    results.length - misses.length,
    "of",
    results.length
  );
  for (const [name, set] of [
    ["file", files],
    ["folder", folders],
  ] as const) {
    console.log(" ", name, set.filter((row) => row.expected === row[key]).length, "of", set.length);
  }
  const rankOnly = misses.filter((row) => {
    const membership = (value: string) =>
      value.split(row.separator).filter(Boolean).sort().join(" ");
    return membership(row.expected) === membership(row[key]);
  });
  console.log(
    "  Different results",
    misses.length - rankOnly.length,
    "Order only",
    rankOnly.length
  );
  for (const row of misses) {
    console.log(
      row.path,
      row.size,
      JSON.stringify(row.query),
      "expected",
      row.expected,
      "got",
      JSON.stringify(row[key])
    );
  }
  if (misses.length && process.argv.includes(key === "actual" ? "--strict" : "--strict-model"))
    process.exitCode = 1;
}

const base = "KEL-371 uses cobalt.";
for (const [other, same] of [
  [base, true],
  [base.toLowerCase(), true],
  ["KEL-371   uses cobalt.", true],
  [base.slice(0, -1), false],
] as const) {
  // Filed facts and older unfiled ones use different identities. Both follow the reference.
  const file = "/bot/workstream/kel";
  assert.equal(memoryFileId(base, file) === memoryFileId(other, file), same, other);
  assert.equal(memoryLogicalId(base) === memoryLogicalId(other), same, other);
}
// The same sentence in another file is a separate fact.
assert.notEqual(memoryFileId(base, "/bot/workstream/kel"), memoryFileId(base, "/bot/place/kel"));
console.log("OpenTeam text normalization: 4 passed");
let count = 0;
for (const { path, facts, pages } of cases) {
  for (const [mode, limit, expected, query] of pages) {
    assert.deepEqual(paginate(mode, limit, path, facts, query), expected, `${path} ${mode}`);
    count++;
  }
}
console.log("Candidate page sequences:", count, "passed");
