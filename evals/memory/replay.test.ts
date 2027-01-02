import { expect, test } from "bun:test";
import { recallMemoryResult } from "../../packages/messaging/src/recall-memory";
import { cases } from "./cases";
import { probes, replayProbe } from "./drift";
import { folder, folderSearches } from "./folder";
import { observed, queries } from "./holdout";
import { fileRows, paginate, predict, rank } from "./hypothesis";

test("holdout results cover all probes", () => {
  expect(observed.length).toBe(queries.length);
});

for (const { path, facts, searches, pages } of cases) {
  const prefix = `${path} (${Object.keys(facts).length} facts)`;
  for (const [query, expected] of searches) {
    test(`${prefix} search ${query}`, () => {
      expect(predict(query, path, facts)).toBe(expected);
    });
  }
  for (const [mode, limit, results, query] of pages) {
    test(`${prefix} ${mode} limit ${limit}`, () => {
      expect(paginate(mode, limit, path, facts, query)).toEqual(results);
    });
  }
}

test("the lab folder contains the seven enumerated files and 32 facts", () => {
  expect(folder).toHaveLength(32);
  expect(new Set(folder.map((row) => row.path)).size).toBe(7);
  expect(new Set(folder.map((row) => row.id)).size).toBe(folder.length);
});
for (const [query, expected] of folderSearches) {
  test(`/bot/workstream search ${query}`, () => {
    expect(rank(query, folder).join(" ")).toBe(expected);
  });
}

// Exercise the shipping parser, ranker, output and pagination independently of
// the research hypothesis. Inputs are always in insertion order.
function production(rows: ReturnType<typeof fileRows>, request: Record<string, unknown>) {
  const candidates = rows.map((row, i) => ({
    ...row,
    scope: "agent" as const,
    tier: "log",
    createdAt: new Date(2026, 11, 29, 12, 0, i),
  }));
  const pages: string[] = [];
  let cursor: string | undefined;
  do {
    const text = recallMemoryResult({ ...request, cursor }, candidates);
    const ids = request.action === "open"
      ? text.split("\n").filter((line) => line.startsWith("- ")).map((line) => {
          const row = rows.find(({ path, content }) => line.endsWith(` ${path} ${content}`));
          if (!row) throw new Error(`Unexpected file entry: ${line}`);
          return row.id;
        })
      : [...text.matchAll(/\[id: (\w+); active\]/g)].map((match) => match[1]);
    if (!ids.length && !text.startsWith("No facts")) throw new Error(text);
    pages.push(ids.join(""));
    cursor = text.match(/Next cursor: (\S+)/)?.[1];
    if (pages.length > rows.length + 1) throw new Error("Memory pagination loop");
  } while (cursor);
  return pages;
}

for (const { path, facts, searches, pages } of cases) {
  const rows = fileRows(path, facts);
  test(`production ranking and paging in ${path} (${rows.length} facts)`, () => {
    for (const [query, expected] of searches)
      expect(production(rows, { path, query }).join("")).toBe(expected);
    for (const [action, limit, expected, query] of pages)
      expect(production(rows, { action, path, limit, query })).toEqual(expected);
  });
}
test("production folder searches with continuations", () => {
  for (const [query, expected] of folderSearches) {
    expect(production(folder, { query, path: "/bot/workstream", limit: 3 }).join("")).toBe(
      expected.replaceAll(" ", "")
    );
  }
});

for (const [path, query, observed, limit] of probes) {
  test(`follow-up search in ${path}: ${query}`, () => {
    expect(replayProbe(path, query, limit)).toBe(observed);
  });
}
