/**
 * Strict-improvement gate: compares a candidate run against a baseline run and fails on any regression.
 *
 *   bun src/compare.ts --baseline A[,B] --candidate C[,D] [--out report.md] [--subset] [--strict]
 *
 * Quality. Pass counts per scenario and per critical check are compared as Beta(1+pass, 1+fail) posteriors. A drop
 * is a regression when P(candidate's rate < baseline's) ≥ 0.9, and a "watch" (rerun that scenario to settle it) at
 * ≥ 0.7. All runs pooled: regression at ≥ 0.95, so many small slips add up. With 3 runs a side, 3/3 → 1/3 is a
 * regression and 3/3 → 2/3 is a watch. The reference client compared with itself (run 1 vs runs 2–3) passes. `--strict` instead
 * fails on any drop at all, for a final confirmation run with many repeats.
 *
 * Latency. Per-turn samples are pooled across scenarios. Response and first-useful-speech latency are paired by
 * (scenario, step), so question difficulty cancels out. A metric regresses when the 95% bootstrap CI of
 * (candidate − baseline) for its p50 or p90 lies entirely above a practical margin, max(25 ms, 3% of the baseline
 * value); it improves when the CI lies entirely below minus that margin. The reference client against itself shows 4–17 ms
 * "significant" drifts in endpointing between batches, which is why the margin exists.
 *
 * Conversation faults (talk-overs, false endpoints) regress when their per-run mean CI lies above zero. Harness
 * errors are reported as warnings: they mean "rerun", not "the product got worse".
 *
 * Exit code: 0 no regression, 1 regression, 2 usage error.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  callSetups,
  endpoints,
  falseEndpoints,
  percentile,
  responseLatencies,
  taskPosts,
  yieldLatencies,
} from "./score";
import type { CallTrace, ScenarioResult } from "./types";

type Run = { scenarioId: string; result: ScenarioResult; trace: CallTrace };

export function loadRuns(dirs: string[]): Run[] {
  const runs: Run[] = [];
  for (const dir of dirs) {
    for (const file of readdirSync(dir)
      .filter((f) => f.endsWith(".result.json"))
      .sort()) {
      const tracePath = join(dir, file.replace(".result.json", ".trace.json"));
      if (!existsSync(tracePath)) throw new Error(`Missing trace: ${tracePath}`);
      const result: ScenarioResult = JSON.parse(readFileSync(join(dir, file), "utf8"));
      runs.push({
        scenarioId: result.scenarioId,
        result,
        trace: JSON.parse(readFileSync(tracePath, "utf8")),
      });
    }
  }
  return runs;
}

// ---------- statistics ----------

function rng(seed = 0x5eed) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const resample = <T>(xs: T[], r: () => number) => xs.map(() => xs[Math.floor(r() * xs.length)]);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/** 95% CI of stat(candidate) − stat(baseline), resampling each side independently. */
export function bootstrapDiff(
  base: number[],
  cand: number[],
  stat: (xs: number[]) => number,
  n = 2000
): [number, number] {
  if (base.length < 2 || cand.length < 2) return [NaN, NaN];
  const r = rng();
  const diffs = Array.from(
    { length: n },
    () => stat(resample(cand, r)) - stat(resample(base, r))
  ).sort((a, b) => a - b);
  return [diffs[Math.floor(0.025 * n)], diffs[Math.floor(0.975 * n)]];
}

/** 95% CI of stat over paired differences (candidate − baseline). */
export function bootstrapPaired(
  diffs: number[],
  stat: (xs: number[]) => number,
  n = 2000
): [number, number] {
  if (diffs.length < 3) return [NaN, NaN];
  const r = rng();
  const stats = Array.from({ length: n }, () => stat(resample(diffs, r))).sort((a, b) => a - b);
  return [stats[Math.floor(0.025 * n)], stats[Math.floor(0.975 * n)]];
}

// ---------- samples ----------

type Keyed = { key: string; value: number };

export const SAMPLES: Record<string, { paired: boolean; get: (run: Run) => Keyed[] }> = {
  "response latency": {
    paired: true,
    get: (run) =>
      responseLatencies(run.trace)
        .filter((l) => l.latencyMs !== null)
        .map((l) => ({ key: `${run.scenarioId}/${l.stepId}`, value: l.latencyMs! })),
  },
  "first useful speech": {
    paired: true,
    get: (run) =>
      run.result.checks
        .filter((c) => c.pass && typeof c.ms === "number")
        .map((c) => ({ key: `${run.scenarioId}/${c.id}`, value: c.ms! })),
  },
  "yield (barge-in → silence)": {
    paired: false,
    get: (run) => yieldLatencies(run.trace).map((v) => ({ key: run.scenarioId, value: v })),
  },
  "announce (result → speech)": {
    paired: false,
    get: (run) =>
      run.trace.deliveries
        .map((d) =>
          run.trace.turns.find(
            (t) =>
              t.kind === "assistant" && t.firstAudioMs >= d.atMs && t.firstAudioMs - d.atMs < 30_000
          )
        )
        .map((t, i) =>
          t && t.kind === "assistant" ? t.firstAudioMs - run.trace.deliveries[i].atMs : NaN
        )
        .filter(Number.isFinite)
        .map((v) => ({ key: run.scenarioId, value: v })),
  },
  "call setup (click → greeting)": {
    paired: false,
    get: (run) => callSetups(run.trace).map((v) => ({ key: run.scenarioId, value: v })),
  },
  "endpointing (speech end → VAD stop)": {
    paired: false,
    get: (run) => endpoints(run.trace).map((e) => ({ key: run.scenarioId, value: e.endpointMs })),
  },
  "model (VAD stop → audio)": {
    paired: false,
    get: (run) =>
      endpoints(run.trace).flatMap((e) =>
        e.modelMs === null ? [] : [{ key: run.scenarioId, value: e.modelMs }]
      ),
  },
  "task (handoff → post)": {
    paired: false,
    get: (run) => taskPosts(run.trace).map((v) => ({ key: run.scenarioId, value: v })),
  },
};

export const COUNTS: Record<string, (run: Run) => number> = {
  "talk-overs per run": (run) =>
    run.trace.turns.filter(
      (a) =>
        a.kind === "assistant" &&
        run.trace.turns.some(
          (c) =>
            c.kind === "caller" &&
            c.modality === "voice" &&
            a.firstAudioMs > c.startMs + 300 &&
            a.firstAudioMs < c.endMs - 150
        )
    ).length,
  "false endpoints per run": (run) => falseEndpoints(run.trace),
  "errors per run": (run) => run.trace.errors.length,
};

// ---------- comparison ----------

export type Verdict = "regressed" | "improved" | "same" | "n/a";
export type Comparison = {
  lines: string[];
  regressions: string[];
  improvements: string[];
  watch: string[];
  warnings: string[];
};

// ---------- Beta posteriors ----------

function lgamma(x: number): number {
  // Lanczos approximation, g = 7.
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x);
  x -= 1;
  let a = c[0];
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}
const lbeta = (a: number, b: number) => lgamma(a) + lgamma(b) - lgamma(a + b);

/**
 * P(rate_candidate < rate_baseline) under uniform priors, from pass/fail counts. Exact for integer counts:
 * P(Y > X) = Σ_{i<aY} B(aX+i, bX+bY) / ((bY+i) · B(1+i, bY) · B(aX, bX)), X = candidate, Y = baseline.
 */
export function probWorse(
  base: { pass: number; fail: number },
  cand: { pass: number; fail: number }
): number {
  const [aX, bX, aY, bY] = [1 + cand.pass, 1 + cand.fail, 1 + base.pass, 1 + base.fail];
  let p = 0;
  for (let i = 0; i < aY; i++)
    p += Math.exp(lbeta(aX + i, bX + bY) - Math.log(bY + i) - lbeta(1 + i, bY) - lbeta(aX, bX));
  return Math.min(1, Math.max(0, p));
}
const REGRESS = 0.9;
const WATCH = 0.7;
const POOLED = 0.95;

const fmt = (x: number) => (Number.isFinite(x) ? `${Math.round(x)}` : "–");
const ci = ([lo, hi]: [number, number]) => (Number.isFinite(lo) ? `[${fmt(lo)}, ${fmt(hi)}]` : "–");
const verdictOf = ([lo, hi]: [number, number], margin = 0): Verdict =>
  !Number.isFinite(lo) ? "n/a" : lo > margin ? "regressed" : hi < -margin ? "improved" : "same";
/** Smallest latency change worth acting on: 25 ms or 3% of the baseline value. */
const marginFor = (baseline: number) =>
  Math.max(25, 0.03 * (Number.isFinite(baseline) ? baseline : 0));
const MARK: Record<Verdict, string> = {
  regressed: "❌ worse",
  improved: "✅ better",
  same: "= no significant change",
  "n/a": "· too few samples",
};

export function compare(
  base: Run[],
  cand: Run[],
  options: { subset?: boolean; strict?: boolean } = {}
): Comparison {
  const lines: string[] = [];
  const regressions: string[] = [];
  const improvements: string[] = [];
  const byScenario = (runs: Run[]) => {
    const m = new Map<string, Run[]>();
    for (const r of runs) m.set(r.scenarioId, [...(m.get(r.scenarioId) ?? []), r]);
    return m;
  };
  const b = byScenario(base);
  const c = byScenario(cand);
  if (!base.length || !cand.length) throw new Error("Both inputs must contain scored runs");
  if (!base.some((r) => c.has(r.scenarioId))) throw new Error("No shared scenarios");
  const rate = (rs: Run[], f: (r: Run) => boolean | null) => {
    const graded = rs.map(f).filter((x): x is boolean => x !== null);
    return graded.length ? graded.filter(Boolean).length / graded.length : NaN;
  };

  // Quality
  const watch: string[] = [];
  const warnings: string[] = [];
  const counts = (rs: Run[], f: (r: Run) => boolean | null) => {
    const graded = rs.map(f).filter((x): x is boolean => x !== null);
    return { pass: graded.filter(Boolean).length, fail: graded.filter((x) => !x).length };
  };
  const pooled = { b: { pass: 0, fail: 0 }, c: { pass: 0, fail: 0 } };
  lines.push(
    `## Quality (${options.strict ? "strict: no drop allowed" : `regression at P(worse) ≥ ${REGRESS}, watch at ≥ ${WATCH}`})`,
    "",
    "| scenario | baseline pass | candidate pass | P(worse) | checks that dropped | verdict |",
    "|---|---|---|---|---|---|"
  );
  for (const [id, bRuns] of [...b].sort(([x], [y]) => x.localeCompare(y))) {
    const cRuns = c.get(id);
    if (!cRuns) {
      if (!options.subset) regressions.push(`${id}: not run by the candidate`);
      lines.push(
        `| ${id} | ${bRuns.filter((r) => r.result.pass).length}/${bRuns.length} | not run | | | ${options.subset ? "skipped" : "❌ missing"} |`
      );
      continue;
    }
    const bs = counts(bRuns, (r) => r.result.pass);
    const cs = counts(cRuns, (r) => r.result.pass);
    for (const k of ["pass", "fail"] as const) {
      pooled.b[k] += bs[k];
      pooled.c[k] += cs[k];
    }
    const pWorse = probWorse(bs, cs);
    const pBetter = probWorse(cs, bs);
    const rate = (x: { pass: number; fail: number }) => x.pass / Math.max(1, x.pass + x.fail);
    // Critical checks individually: a scenario can keep failing for an old reason while a new check breaks.
    const checkIds = [
      ...new Set(
        bRuns.flatMap((r) =>
          r.result.checks.filter((x) => options.strict || x.weight === "critical").map((x) => x.id)
        )
      ),
    ];
    const dropped: { id: string; p: number }[] = [];
    for (const cid of checkIds) {
      const f = (r: Run) => r.result.checks.find((x) => x.id === cid)?.pass ?? null;
      const bc = counts(bRuns, f);
      const cc = counts(cRuns, f);
      if (bc.pass + bc.fail === 0) continue;
      if (cc.pass + cc.fail === 0) {
        regressions.push(`${id}: no candidate grades for previously graded check ${cid}`);
        continue;
      }
      if (options.strict ? rate(cc) < rate(bc) : probWorse(bc, cc) >= WATCH)
        dropped.push({ id: cid, p: probWorse(bc, cc) });
    }
    const worse = options.strict
      ? rate(cs) < rate(bs) || dropped.length > 0
      : pWorse >= REGRESS || dropped.some((d) => d.p >= REGRESS);
    const watching = !worse && (pWorse >= WATCH || dropped.length > 0);
    const better = !worse && !watching && pBetter >= REGRESS;
    const pf = (x: { pass: number; fail: number }) => `${x.pass}/${x.pass + x.fail}`;
    const what = `${id}: pass ${pf(bs)} → ${pf(cs)}${dropped.length ? `; checks ${dropped.map((d) => `${d.id} (P ${d.p.toFixed(2)})`).join(", ")}` : ""}`;
    if (worse) regressions.push(what);
    if (watching) watch.push(what);
    if (better) improvements.push(`${id}: pass ${pf(bs)} → ${pf(cs)}`);
    lines.push(
      `| ${id} | ${pf(bs)} | ${pf(cs)} | ${pWorse.toFixed(2)} | ${dropped.map((d) => d.id).join(", ") || "–"} | ${worse ? "❌ worse" : watching ? "👀 watch" : better ? "✅ better" : "="} |`
    );
  }
  const pPooled = probWorse(pooled.b, pooled.c);
  const poolLine = `all runs pooled: pass ${pooled.b.pass}/${pooled.b.pass + pooled.b.fail} → ${pooled.c.pass}/${pooled.c.pass + pooled.c.fail} (P(worse) ${pPooled.toFixed(2)})`;
  lines.push("", `Pooled: ${poolLine}.`);
  if (!options.strict && pPooled >= POOLED) regressions.push(poolLine);
  if (probWorse(pooled.c, pooled.b) >= POOLED) improvements.push(poolLine);
  const extra = [...c.keys()].filter((id) => !b.has(id));
  if (extra.length)
    lines.push("", `Candidate-only scenarios (no baseline, not gated): ${extra.join(", ")}`);

  // Latency
  const shared = new Set([...b.keys()].filter((id) => c.has(id)));
  const bShared = base.filter((r) => shared.has(r.scenarioId));
  const cShared = cand.filter((r) => shared.has(r.scenarioId));
  lines.push(
    "",
    "## Latency (ms, lower is better; 95% bootstrap CI of candidate − baseline)",
    "",
    "| metric | n (b/c) | baseline p50 / p90 | candidate p50 / p90 | Δp50 CI | Δp90 CI | verdict |",
    "|---|---|---|---|---|---|---|"
  );
  for (const [name, spec] of Object.entries(SAMPLES)) {
    const bs = bShared.flatMap(spec.get);
    const cs = cShared.flatMap(spec.get);
    let ci50: [number, number];
    let ci90: [number, number];
    let pairNote = "";
    if (spec.paired) {
      // Pair by key: mean per key on each side, then bootstrap the per-key differences.
      const avg = (xs: Keyed[]) => {
        const m = new Map<string, number[]>();
        for (const x of xs) m.set(x.key, [...(m.get(x.key) ?? []), x.value]);
        return new Map([...m].map(([k, v]) => [k, mean(v)]));
      };
      const ba = avg(bs);
      const ca = avg(cs);
      const diffs = [...ba.keys()].filter((k) => ca.has(k)).map((k) => ca.get(k)! - ba.get(k)!);
      ci50 = bootstrapPaired(diffs, (xs) => percentile(xs, 50));
      ci90 = bootstrapDiff(
        bs.map((x) => x.value),
        cs.map((x) => x.value),
        (xs) => percentile(xs, 90)
      );
      pairNote = ` (${diffs.length} paired)`;
    } else {
      ci50 = bootstrapDiff(
        bs.map((x) => x.value),
        cs.map((x) => x.value),
        (xs) => percentile(xs, 50)
      );
      ci90 = bootstrapDiff(
        bs.map((x) => x.value),
        cs.map((x) => x.value),
        (xs) => percentile(xs, 90)
      );
    }
    const bv = bs.map((x) => x.value);
    const v50 = verdictOf(ci50, marginFor(percentile(bv, 50)));
    const v90 = verdictOf(ci90, marginFor(percentile(bv, 90)));
    const verdict: Verdict =
      v50 === "regressed" || v90 === "regressed"
        ? "regressed"
        : v50 === "improved" || v90 === "improved"
          ? "improved"
          : v50 === "n/a" && v90 === "n/a"
            ? "n/a"
            : "same";
    if (verdict === "regressed") regressions.push(`${name}: Δp50 ${ci(ci50)}, Δp90 ${ci(ci90)} ms`);
    if (verdict === "improved") improvements.push(`${name}: Δp50 ${ci(ci50)}, Δp90 ${ci(ci90)} ms`);
    const p = (xs: Keyed[]) =>
      `${fmt(
        percentile(
          xs.map((x) => x.value),
          50
        )
      )} / ${fmt(
        percentile(
          xs.map((x) => x.value),
          90
        )
      )}`;
    lines.push(
      `| ${name} | ${bs.length}/${cs.length}${pairNote} | ${p(bs)} | ${p(cs)} | ${ci(ci50)} | ${ci(ci90)} | ${MARK[verdict]} |`
    );
  }

  // Counts
  lines.push(
    "",
    "## Conversation faults (per run, lower is better)",
    "",
    "| metric | baseline mean | candidate mean | Δ CI | verdict |",
    "|---|---|---|---|---|"
  );
  for (const [name, f] of Object.entries(COUNTS)) {
    const bs = bShared.map(f);
    const cs = cShared.map(f);
    const interval = bootstrapDiff(bs, cs, mean);
    const allZero = bs.every((x) => x === 0) && cs.every((x) => x === 0);
    const verdict: Verdict = allZero ? "same" : verdictOf(interval);
    const harness = name.startsWith("errors");
    if (verdict === "regressed")
      (harness ? warnings : regressions).push(
        `${name}: ${mean(bs).toFixed(2)} → ${mean(cs).toFixed(2)}${harness ? " (harness errors: rerun the affected runs)" : ""}`
      );
    if (verdict === "improved")
      improvements.push(`${name}: ${mean(bs).toFixed(2)} → ${mean(cs).toFixed(2)}`);
    lines.push(
      `| ${name} | ${mean(bs).toFixed(2)} | ${mean(cs).toFixed(2)} | ${Number.isFinite(interval[0]) ? `[${interval[0].toFixed(2)}, ${interval[1].toFixed(2)}]` : "–"} | ${MARK[verdict]} |`
    );
  }

  // Per-scenario latency (informational, too few samples to gate on)
  lines.push(
    "",
    "## Per-scenario response latency p50 (informational)",
    "",
    "| scenario | baseline | candidate | Δ |",
    "|---|---|---|---|"
  );
  for (const id of [...shared].sort()) {
    const get = (rs: Run[]) =>
      percentile(
        rs
          .filter((r) => r.scenarioId === id)
          .flatMap((r) => SAMPLES["response latency"].get(r).map((x) => x.value)),
        50
      );
    const bv = get(base);
    const cv = get(cand);
    lines.push(
      `| ${id} | ${fmt(bv)} | ${fmt(cv)} | ${Number.isFinite(bv) && Number.isFinite(cv) ? `${cv - bv > 0 ? "+" : ""}${fmt(cv - bv)}` : "–"} |`
    );
  }

  const head = [
    "# Strict-improvement gate",
    "",
    regressions.length
      ? `**FAIL: ${regressions.length} regression(s)**`
      : "**PASS: no regressions**",
    "",
    ...regressions.map((r) => `- ❌ ${r}`),
    ...watch.map((r) => `- 👀 watch (rerun to settle): ${r}`),
    ...warnings.map((r) => `- ⚠️ ${r}`),
    ...improvements.map((r) => `- ✅ ${r}`),
    "",
  ];
  return { lines: [...head, ...lines], regressions, improvements, watch, warnings };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      baseline: { type: "string" },
      candidate: { type: "string" },
      out: { type: "string" },
      subset: { type: "boolean" },
      strict: { type: "boolean" },
    },
  });
  if (!values.baseline || !values.candidate) {
    console.error(
      "usage: bun src/compare.ts --baseline <dir[,dir]> --candidate <dir[,dir]> [--out file.md] [--subset] [--strict]"
    );
    process.exit(2);
  }
  const report = compare(
    loadRuns(values.baseline.split(",")),
    loadRuns(values.candidate.split(",")),
    { subset: values.subset, strict: values.strict }
  );
  const text = report.lines.join("\n") + "\n";
  if (values.out) writeFileSync(values.out, text);
  console.log(text);
  process.exit(report.regressions.length ? 1 : 0);
}
