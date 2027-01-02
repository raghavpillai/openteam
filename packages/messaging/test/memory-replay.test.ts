// The recorded reference search orders, replayed through the shipping ranker on every
// test run. evals/ is not a workspace, so nothing else would run them.
import { expect, test } from "bun:test";
import "../../../evals/memory/replay.test";
import { cases } from "../../../evals/memory/cases";
import { fileRows } from "../../../evals/memory/hypothesis";
import { recallMemoryResult } from "../src/recall-memory";

// Term rarity and average length are measured inside the requested file. The recorded
// cases each hold one file, so on their own they cannot tell that apart from measuring
// across everything the bot remembers. Here every other recorded file is in memory too.
test("recorded orders hold when the other recorded files are in memory as well", () => {
  let checked = 0;
  for (const { path, facts, searches } of cases) {
    const others = cases
      .filter((other) => other.path !== path)
      .flatMap((other, file) =>
        fileRows(other.path, other.facts).map((row, i) => ({ ...row, id: `other${file}n${i}` }))
      );
    const candidates = [...fileRows(path, facts), ...others].map((row, i) => ({
      ...row,
      scope: "agent" as const,
      tier: "log",
      createdAt: new Date(2026, 11, 29, 12, 0, i),
    }));
    for (const [query, expected] of searches) {
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const text = recallMemoryResult({ path, query, cursor }, candidates);
        ids.push(...[...text.matchAll(/\[id: (\w+); active\]/g)].map((match) => match[1]!));
        cursor = text.match(/Next cursor: (\S+)/)?.[1];
      } while (cursor);
      expect({ path, query, order: ids.join("") }).toEqual({ path, query, order: expected });
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(300);
});
