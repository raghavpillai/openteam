#!/usr/bin/env bun
/**
 * bun src/run.ts --list
 * bun src/run.ts --target reference --scenario smoke-recall[,memory-ladder-10m] [--repeat 3] [--no-judge]
 * bun src/run.ts --target reference --category memory
 * bun src/run.ts --rescore results/<run-dir>          (re-grade saved traces, e.g. after adding a judge key)
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { byId, scenarios } from "../scenarios/catalog";
import { ReferenceDriver } from "./reference-driver";
import { type Driver, runScenario } from "./runner";
import { renderTranscript, scoreTrace } from "./score";
import type { CallTrace, Scenario, ScenarioResult } from "./types";

const { values } = parseArgs({
  options: {
    list: { type: "boolean" },
    target: { type: "string", default: "reference" },
    scenario: { type: "string" },
    category: { type: "string" },
    repeat: { type: "string", default: "1" },
    "no-judge": { type: "boolean" },
    rescore: { type: "string" },
    port: { type: "string", default: "9333" },
    relaunch: { type: "boolean" },
    pause: { type: "string", default: "8000" },
  },
});

const RESULTS = join(import.meta.dir, "..", "results");

if (values.list) {
  for (const s of scenarios)
    console.log(`${s.id.padEnd(34)} ${s.category.padEnd(11)} ${s.duration.padEnd(9)} ${s.title}`);
  process.exit(0);
}

function driverFor(target: string): Driver {
  if (target === "reference") return new ReferenceDriver(Number(values.port), values.relaunch);
  throw new Error(
    `no driver for target "${target}" (see README for supported clients)`
  );
}

/** pass^k per scenario (τ-bench): the chance all k runs pass, estimated from n runs with c passes as C(c,k)/C(n,k). */
function passHatK(passes: boolean[], k: number): number {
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

function summarize(dir: string, rows: { scenario: Scenario; result: ScenarioResult }[]) {
  const lines = [
    "# Live eval run",
    "",
    `Run: \`${dir}\``,
    "",
    "| scenario | runs | pass@1 | pass^k | mean score | p50 latency | p90 latency | p90 words | failed critical checks |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  const grouped = new Map<string, ScenarioResult[]>();
  for (const { result } of rows)
    grouped.set(result.scenarioId, [...(grouped.get(result.scenarioId) ?? []), result]);
  for (const [id, results] of grouped) {
    const passes = results.map((r) => r.pass);
    const mean = (f: (r: ScenarioResult) => number) => {
      const xs = results.map(f).filter((x) => Number.isFinite(x));
      return xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : NaN;
    };
    const failed = [
      ...new Set(
        results.flatMap((r) =>
          r.checks.filter((c) => c.weight === "critical" && c.pass === false).map((c) => c.id)
        )
      ),
    ];
    lines.push(
      `| ${id} | ${results.length} | ${(passes.filter(Boolean).length / passes.length).toFixed(2)} | ${results.length > 1 ? passHatK(passes, results.length).toFixed(2) : "–"} | ${(results.reduce((s, r) => s + r.score, 0) / results.length).toFixed(2)} | ${mean((r) => r.metrics.latencyP50Ms)} ms | ${mean((r) => r.metrics.latencyP90Ms)} ms | ${mean((r) => r.metrics.replyWordsP90)} | ${failed.join(", ") || "–"} |`
    );
  }
  lines.push(
    "",
    "Per-run detail: `*.result.json` (checks with evidence) and `*.transcript.txt` next to this file."
  );
  writeFileSync(join(dir, "summary.md"), lines.join("\n") + "\n");
  console.log("\n" + lines.join("\n"));
}

if (values.rescore) {
  const dir = values.rescore;
  const rows: { scenario: Scenario; result: ScenarioResult }[] = [];
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".trace.json"))
    .sort()) {
    const trace: CallTrace = JSON.parse(readFileSync(join(dir, file), "utf8"));
    const scenario = byId.get(trace.scenarioId);
    if (!scenario) continue;
    const result = await scoreTrace(scenario, trace, { skipJudge: values["no-judge"] });
    writeFileSync(
      join(dir, file.replace(".trace.json", ".result.json")),
      JSON.stringify(result, null, 2)
    );
    rows.push({ scenario, result });
  }
  summarize(dir, rows);
  process.exit(0);
}

const selected = scenarios.filter(
  (s) =>
    (!values.scenario || values.scenario.split(",").includes(s.id)) &&
    (!values.category || s.category === values.category)
);
if (!selected.length) throw new Error("no scenarios selected; try --list");

const dir = join(
  RESULTS,
  `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${values.target}`
);
mkdirSync(dir, { recursive: true });
const rows: { scenario: Scenario; result: ScenarioResult }[] = [];
const repeat = Number(values.repeat);

for (const scenario of selected) {
  for (let i = 1; i <= repeat; i++) {
    console.error(`\n▶ ${scenario.id} (${i}/${repeat}) — ${scenario.title}`);
    const trace = await runScenario(scenario, driverFor(values.target!));
    const base = join(dir, `${scenario.id}-${i}`);
    writeFileSync(`${base}.trace.json`, JSON.stringify(trace, null, 2));
    writeFileSync(`${base}.transcript.txt`, renderTranscript(trace) + "\n");
    const result = await scoreTrace(scenario, trace, { skipJudge: values["no-judge"] });
    writeFileSync(`${base}.result.json`, JSON.stringify(result, null, 2));
    rows.push({ scenario, result });
    for (const c of result.checks)
      console.error(
        `   ${c.pass === null ? "·" : c.pass ? "✓" : "✗"} ${c.weight === "critical" ? "!" : " "} ${c.id.padEnd(28)} ${c.detail}`
      );
    console.error(
      `   ${result.pass ? "PASS" : "FAIL"} score ${result.score}  ${JSON.stringify(result.metrics)}`
    );
    await Bun.sleep(Number(values.pause)); // let the product settle between calls
  }
}
summarize(dir, rows);
process.exit(0);
