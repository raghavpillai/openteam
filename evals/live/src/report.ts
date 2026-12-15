/**
 * Rolls several result directories (e.g. the batches of one baseline) into one report.
 *
 *   bun src/report.ts results/A,results/B,... [--out baselines/<date>-<target>-runs.md]
 *
 * Per scenario: runs, pass@1, pass^k (k = runs), mean score, failing critical checks with counts.
 * Pooled: the latency samples and fault counts the strict-improvement gate compares.
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { byId } from "../scenarios/catalog";
import { COUNTS, loadRuns, SAMPLES } from "./compare";
import { percentile } from "./score";

export function passHatK(passes: boolean[], k: number): number {
  const n = passes.length;
  const c = passes.filter(Boolean).length;
  if (k > n) return NaN;
  const choose = (a: number, b: number) => {
    if (b > a) return 0;
    let r = 1;
    for (let i = 0; i < b; i++) r = (r * (a - i)) / (i + 1);
    return r;
  };
  return choose(c, k) / choose(n, k);
}

const { values, positionals } = parseArgs({
  options: { out: { type: "string" } },
  allowPositionals: true,
});
const dirs = positionals.flatMap((p) => p.split(","));
if (!dirs.length) {
  console.error("usage: bun src/report.ts <dir[,dir...]> [--out file.md]");
  process.exit(2);
}
const runs = loadRuns(dirs);
const grouped = new Map<string, typeof runs>();
for (const r of runs) grouped.set(r.scenarioId, [...(grouped.get(r.scenarioId) ?? []), r]);

const lines = [
  "# Live eval report",
  "",
  `Runs from: ${dirs.map((d) => `\`${d}\``).join(", ")}`,
  "",
  "## Scenarios",
  "",
];
lines.push(
  "| scenario | category | runs | pass@1 | pass^k | mean score | failing critical checks (runs) |",
  "|---|---|---|---|---|---|---|"
);
let passK = 0;
const order = [...grouped.keys()].sort(
  (a, b) =>
    (byId.get(a)?.category ?? "").localeCompare(byId.get(b)?.category ?? "") || a.localeCompare(b)
);
for (const id of order) {
  const rs = grouped.get(id)!;
  const passes = rs.map((r) => r.result.pass);
  const fails = new Map<string, number>();
  for (const r of rs)
    for (const c of r.result.checks)
      if (c.weight === "critical" && c.pass === false) fails.set(c.id, (fails.get(c.id) ?? 0) + 1);
  const k = passHatK(passes, rs.length);
  if (k === 1) passK++;
  lines.push(
    `| ${id} | ${byId.get(id)?.category ?? "?"} | ${rs.length} | ${(passes.filter(Boolean).length / rs.length).toFixed(2)} | ${rs.length > 1 ? k.toFixed(2) : "–"} | ${(rs.reduce((s, r) => s + r.result.score, 0) / rs.length).toFixed(2)} | ${[...fails].map(([c, n]) => `${c} (${n})`).join(", ") || "–"} |`
  );
}
lines.push(
  "",
  `${passK}/${grouped.size} scenarios pass on every run; ${runs.filter((r) => r.result.pass).length}/${runs.length} runs pass.`
);

lines.push(
  "",
  "## Pooled latency (ms)",
  "",
  "| metric | n | p50 | p90 | max |",
  "|---|---|---|---|---|"
);
for (const [name, spec] of Object.entries(SAMPLES)) {
  const xs = runs.flatMap(spec.get).map((x) => x.value);
  lines.push(
    `| ${name} | ${xs.length} | ${percentile(xs, 50) ?? "–"} | ${percentile(xs, 90) ?? "–"} | ${xs.length ? Math.max(...xs) : "–"} |`
  );
}
lines.push("", "## Conversation faults", "", "| metric | total | runs affected |", "|---|---|---|");
for (const [name, f] of Object.entries({
  ...COUNTS,
  "missed steps (diagnostic, not gated) per run": (r: (typeof runs)[number]) =>
    r.trace.stepsMissed.length,
})) {
  const xs = runs.map(f);
  lines.push(
    `| ${name.replace(" per run", "")} | ${xs.reduce((a, b) => a + b, 0)} | ${xs.filter((x) => x > 0).length}/${xs.length} |`
  );
}
const text = lines.join("\n") + "\n";
if (values.out) writeFileSync(values.out, text);
console.log(text);
