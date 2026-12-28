import { expect, test } from "bun:test";
import { compare } from "../src/compare";
import type { CallTrace, ScenarioResult } from "../src/types";

/** A synthetic run: n question/answer turns with the given latencies, pass flag and check outcomes. */
function run(
  scenarioId: string,
  latencies: number[],
  pass = true,
  checks: Record<string, boolean> = { ok: true }
) {
  const turns: CallTrace["turns"] = [];
  let t = 1000;
  latencies.forEach((lat, i) => {
    turns.push({
      kind: "caller",
      stepId: `s${i}`,
      text: "q",
      startMs: t,
      endMs: t + 1000,
      modality: "voice",
    });
    turns.push({
      kind: "assistant",
      itemId: `i${i}`,
      text: "a",
      heard: "a",
      truncated: false,
      firstAudioMs: t + 1000 + lat,
      playEndMs: t + 1500 + lat,
    });
    t += 5000;
  });
  const trace: CallTrace = {
    scenarioId,
    target: "x",
    startedAt: "",
    durationMs: t,
    vars: {},
    turns,
    toolCalls: [],
    chat: [],
    asr: [],
    deliveries: [],
    reconnects: [],
    calls: [],
    vad: [],
    interruptions: [],
    endedBy: "caller",
    stepsFired: [],
    stepsMissed: [],
    errors: [],
  };
  const result: ScenarioResult = {
    scenarioId,
    target: "x",
    pass,
    score: 1,
    metrics: {},
    checks: Object.entries(checks).map(([id, p]) => ({
      id,
      weight: "critical",
      pass: p,
      detail: "",
    })),
  };
  return { scenarioId, result, trace };
}

const jitter = (base: number, n: number, seed: number) =>
  Array.from({ length: n }, (_, i) => base + ((i * 37 + seed * 11) % 120));

test("identical runs pass the gate", () => {
  const a = [run("s", jitter(800, 20, 1)), run("s", jitter(800, 20, 2))];
  expect(compare(a, a).regressions).toEqual([]);
});

test("a slower candidate fails on latency", () => {
  const base = [run("s", jitter(800, 20, 1)), run("s", jitter(800, 20, 2))];
  const cand = [run("s", jitter(1100, 20, 1)), run("s", jitter(1100, 20, 2))];
  const report = compare(base, cand);
  expect(report.regressions.some((r) => r.startsWith("response latency"))).toBe(true);
});

test("a faster candidate is an improvement, not a regression", () => {
  const base = [run("s", jitter(1100, 20, 1)), run("s", jitter(1100, 20, 2))];
  const cand = [run("s", jitter(700, 20, 1)), run("s", jitter(700, 20, 2))];
  const report = compare(base, cand);
  expect(report.regressions).toEqual([]);
  expect(report.improvements.some((r) => r.startsWith("response latency"))).toBe(true);
});

test("--strict: any drop in pass rate or a check rate is a regression, even when faster", () => {
  const base = [
    run("s", jitter(900, 10, 1), true, { a: true, b: true }),
    run("s", jitter(900, 10, 2), true, { a: true, b: true }),
  ];
  const cand = [
    run("s", jitter(600, 10, 1), true, { a: true, b: true }),
    run("s", jitter(600, 10, 2), false, { a: true, b: false }),
  ];
  const report = compare(base, cand, { strict: true });
  expect(report.regressions.some((r) => r.startsWith("s: pass 2/2 → 1/2"))).toBe(true);
});

test("default: one flaky failure is a watch, a consistent failure is a regression", () => {
  const ok = (seed: number) => run("s", jitter(900, 10, seed), true, { a: true });
  const bad = (seed: number) => run("s", jitter(900, 10, seed), false, { a: false });
  const base = [ok(1), ok(2), ok(3)];
  const flaky = compare(base, [ok(4), ok(5), bad(6)]);
  expect(flaky.regressions).toEqual([]);
  expect(flaky.watch.length).toBe(1);
  const broken = compare(base, [bad(4), bad(5), ok(6)]);
  expect(broken.regressions.some((r) => r.startsWith("s: pass 3/3 → 1/3"))).toBe(true);
});

test("latency changes inside the practical margin are not verdicts", () => {
  const base = [run("s", jitter(800, 40, 1)), run("s", jitter(800, 40, 2))];
  const cand = [run("s", jitter(810, 40, 1)), run("s", jitter(810, 40, 2))]; // +10 ms, under the 25 ms margin
  const report = compare(base, cand);
  expect(report.regressions).toEqual([]);
  expect(report.improvements.some((r) => r.startsWith("response latency"))).toBe(false);
});

test("a scenario the candidate skipped fails unless --subset", () => {
  const base = [run("s", [800, 820, 840]), run("t", [800, 820, 840])];
  const cand = [run("s", [800, 820, 840])];
  expect(compare(base, cand).regressions).toContain("t: not run by the candidate");
  expect(compare(base, cand, { subset: true }).regressions).toEqual([]);
});

test("empty or disjoint inputs cannot pass the gate", () => {
  const rows = [run("s", [800])];
  expect(() => compare([], rows)).toThrow("scored runs");
  expect(() => compare(rows, [])).toThrow("scored runs");
  expect(() => compare(rows, [run("other", [800])], { subset: true })).toThrow("No shared");
});

test("dropping a graded critical check cannot hide a regression", () => {
  const baseline = [run("s", [800])];
  const candidate = [run("s", [800], true, {})];
  expect(compare(baseline, candidate).regressions).toContain(
    "s: no candidate grades for previously graded check ok"
  );
});
