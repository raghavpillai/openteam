// Dec 31 follow-up. See drift.md for collection method and the limits of this sample.
// This diagnostic is separate from the original 457 searches. No network or database.
import assert from "node:assert/strict";
import { recallMemoryResult } from "../../packages/messaging/src/recall-memory";
import { folder } from "./folder";

const root = "/bot/workstream";
const maple = root + "/maple-window";
const prism = root + "/prism-script";
const rows = folder.map((row, i) => ({
  ...row,
  scope: "agent" as const,
  tier: "log",
  createdAt: new Date(Date.UTC(2026, 11, 29, 12, 0, i)),
}));
assert.equal(rows.length, 32);
assert.equal(rows.filter((row) => row.path === maple).length, 6);
assert.equal(rows.filter((row) => row.path === prism).length, 9);

// Results use folder.ts codes. Empty means the bot reported zero matches.
// Only the first two searches were limited to the first two hits.
export const probes: [path: string, query: string, observed: string, limit?: number][] = [
  [root, "ambergris stone bot drift", "ZD OE", 2],
  [root, "drift stone bot ambergris", "OE ZD", 2],
  [maple, "coffee zxvv", "MF ME MA MB"],
  [maple, "ｃｏｆｆｅｅ zxvv", ""],
  [maple, "co\uFB00ee zxvv", ""],
  [maple, "café zxvv", "ME MC"],
  [maple, "cafe\u0301 zxvv", "ME MC"],
  [maple, "lime zxvv", "MB MD"],
  [maple, "LİME zxvv", ""],
  [maple, "ＬＩＭＥ zxvv", ""],
  [prism, "カキ zxvv", "PG"],
  [prism, "ｶｷ zxvv", ""],
  [maple, "ｃｏｆｆｅｅ lime", "MB MD"],
  [maple, "coffee ＬＩＭＥ", "MF ME MA MB"],
  [maple, "LİME coffee", "MF ME MA MB"],
  [maple, "ＬＩＭＥ ｃｏｆｆｅｅ", ""],
  [maple, "lime coffee", "MB MD MF ME MA"],
];

export function replayProbe(path: string, query: string, limit?: number) {
  const answer = recallMemoryResult({ path, query, limit }, rows);
  const hits = [...answer.matchAll(/\[id: (\w+); active\]/g)].map((m) => m[1]);
  if (answer.startsWith("Top ")) assert.equal(hits.length, Number(answer.split(" ")[1]), answer);
  else assert.match(answer, /^No facts /);
  return hits.join(" ");
}

if (import.meta.main) {
  let differences = 0;
  for (const [path, query, observed, limit] of probes) {
    const actual = replayProbe(path, query, limit);
    if (actual === observed) continue;
    differences++;
    console.log(`${path} "${query}"   Grok Bot [${observed}]   OpenTeam [${actual}]`);
  }
  console.log(
    `${differences} differences in ${probes.length} targeted comparisons, including controls.`
  );
  assert.equal(differences, 0, "Grok Bot retrieval regression");
}
