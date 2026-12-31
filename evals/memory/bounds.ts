// Invert adjacent rank comparisons under the binary-frequency BM25 hypothesis.
// This conditions on the candidate tokenizer, path inclusion and IDF definition.
import assert from "node:assert/strict";
import { cases } from "./cases";
import { folder, folderSearches } from "./folder";
import { fileRows, tokens } from "./hypothesis";

type Boundary = { weight: number; query: string; pair: string; path: string };
let lower: Boundary = { weight: 0, query: "", pair: "", path: "" };
let upper: Boundary = { ...lower, weight: 1 };

function constrain(
  path: string,
  rows: ReturnType<typeof fileRows>,
  searches: [string, string][],
  separator: string
) {
  const keys = new Map(rows.map((row) => [row.id, tokens(`${row.content} ${row.path}`)]));
  const df = new Map<string, number>();
  for (const words of keys.values()) {
    for (const term of words) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const avg = [...keys.values()].reduce((sum, set) => sum + set.size, 0) / keys.size;
  for (const [query, result] of searches) {
    const terms = tokens(query);
    const matches = [...keys].filter(([, words]) => [...terms].some((term) => words.has(term)));
    if (!matches.length) continue; // Literal fallback does not constrain the weight.
    const order = result.split(separator);
    assert.deepEqual(new Set(order), new Set(matches.map(([id]) => id)), query);
    const values = order.map((id) => {
      const words = keys.get(id);
      assert.ok(words);
      let score = 0;
      for (const term of terms) {
        if (words.has(term)) score += Math.log((keys.size + 1) / ((df.get(term) ?? 0) + 0.5));
      }
      return { id, score, length: words.size / avg - 1 };
    });
    for (const [index, a] of values.entries()) {
      const b = values[index + 1];
      if (!b) continue;
      // a.score / (1 + w * a.length) >= b.score / (1 + w * b.length)
      const slope = a.score * b.length - b.score * a.length;
      if (Math.abs(slope) < 1e-12) {
        assert.ok(a.score >= b.score - 1e-12, query);
        continue;
      }
      const weight = (b.score - a.score) / slope;
      const edge = { weight, query, pair: `${a.id} before ${b.id}`, path };
      if (slope > 0 && weight > lower.weight) lower = edge;
      if (slope < 0 && weight < upper.weight) upper = edge;
    }
  }
}
for (const { path, facts, searches } of cases) constrain(path, fileRows(path, facts), searches, "");
constrain("/bot/workstream", folder, folderSearches, " ");
console.log("Necessary bounds for w = k1 * b / (1 + k1)", { lower, upper });
assert.ok(lower.weight <= upper.weight, "The observed orders contradict this scoring family");
