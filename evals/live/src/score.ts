/** Grades a CallTrace against a Scenario's checks and computes call-level metrics. Reads nothing product-specific. */

import { judge } from "./judge";
import { fill } from "./runner";
import type {
  AssistantTurn,
  BotId,
  CallerTurn,
  CallTrace,
  Check,
  CheckResult,
  Scenario,
  ScenarioResult,
} from "./types";

/** Spoken claims that work has finished. "Sent it to …" is a truthful handoff and deliberately not matched. */
export const COMPLETION_CLAIM = String.raw`\b(done|posted|finished|all set|went through|it'?s (up|there|live|in the chat))\b`;

const assistantTurns = (t: CallTrace) =>
  t.turns.filter((x): x is AssistantTurn => x.kind === "assistant");
const callerTurns = (t: CallTrace) => t.turns.filter((x): x is CallerTurn => x.kind === "caller");
const words = (s: string) => s.split(/\s+/).filter((w) => /\w/.test(w)).length;
const heardText = (a: AssistantTurn) => a.heard || a.text;

export function percentile(values: number[], p: number): number {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function stepTime(trace: CallTrace, id: string | undefined, fallback: number): number {
  if (!id) return fallback;
  return trace.stepsFired.find((s) => s.id === id)?.atMs ?? NaN;
}

/** The scenario's own bot: the conversation the first call was placed in (traces before multi-call: any). */
const homeConv = (trace: CallTrace): BotId | undefined => trace.bot ?? trace.calls?.[0]?.bot;

/**
 * Bot-authored chat posts in one conversation (default: the call's own): excludes typed input and
 * bot-to-bot message markers.
 */
export function botPosts(trace: CallTrace, conv: BotId | undefined = homeConv(trace)) {
  const typed = new Set(
    callerTurns(trace)
      .filter((c) => c.modality === "typed")
      .map((c) => c.text.trim())
  );
  return trace.chat.filter(
    (m) =>
      (!conv || !m.conv || m.conv === conv) &&
      m.author !== "You" &&
      !/^[→←]/.test(m.author) &&
      !typed.has(m.text.trim()) &&
      m.text.trim().length > 0
  );
}

/** Caller voice turn → first spontaneous assistant audio after it (async-triggered replies excluded). */
export function responseLatencies(trace: CallTrace, noReplyMs = 8000) {
  const callers = callerTurns(trace).filter((c) => c.modality === "voice");
  const replies = assistantTurns(trace).filter((a) => a.trigger !== "async_update");
  return callers.map((c, i) => {
    const next = callers[i + 1]?.startMs ?? Infinity;
    const reply = replies.find(
      (a) => a.firstAudioMs > c.endMs - 250 && a.firstAudioMs < Math.min(next, c.endMs + noReplyMs)
    );
    return {
      stepId: c.stepId,
      endMs: c.endMs,
      latencyMs: reply ? reply.firstAudioMs - c.endMs : null,
    };
  });
}

export function yieldLatencies(trace: CallTrace): number[] {
  return callerTurns(trace)
    .filter((c) => c.modality === "voice")
    .map((c) => trace.interruptions.find((i) => i.atMs >= c.startMs && i.atMs - c.startMs < 4000))
    .filter((i): i is CallTrace["interruptions"][number] => !!i)
    .map(
      (i) =>
        i.atMs -
        callerTurns(trace)
          .filter((c) => c.startMs <= i.atMs)
          .at(-1)!.startMs
    );
}

export function metrics(trace: CallTrace): Record<string, number> {
  const lat = responseLatencies(trace);
  const answered = lat.filter((l) => l.latencyMs !== null).map((l) => l.latencyMs!) as number[];
  const assistant = assistantTurns(trace);
  const lengths = assistant.map((a) => words(heardText(a)));
  const third = Math.max(1, Math.floor(answered.length / 3));
  const speakingMs = assistant.reduce(
    (sum, a) => sum + Math.max(0, a.playEndMs - a.firstAudioMs),
    0
  );
  const callerMs = callerTurns(trace).reduce((sum, c) => sum + (c.endMs - c.startMs), 0);
  return {
    durationMin: +(trace.durationMs / 60000).toFixed(2),
    callerTurns: callerTurns(trace).length,
    assistantTurns: assistant.length,
    responseRate: lat.length ? +(answered.length / lat.length).toFixed(3) : NaN,
    latencyP50Ms: percentile(answered, 50),
    latencyP90Ms: percentile(answered, 90),
    // Drift: median latency in the last third of answered turns minus the first third.
    latencyDriftMs:
      answered.length >= 6
        ? percentile(answered.slice(-third), 50) - percentile(answered.slice(0, third), 50)
        : NaN,
    replyWordsP50: percentile(lengths, 50),
    replyWordsP90: percentile(lengths, 90),
    replyWordsDrift:
      lengths.length >= 6
        ? percentile(lengths.slice(-third), 50) - percentile(lengths.slice(0, third), 50)
        : NaN,
    talkRatio: speakingMs + callerMs ? +(speakingMs / (speakingMs + callerMs)).toFixed(3) : NaN,
    truncatedReplies: assistant.filter((a) => a.truncated).length,
    // Yield latency: caller starts talking over assistant audio → client truncates it (Joi "interruption latency").
    yieldP50Ms: percentile(yieldLatencies(trace), 50),
    // Announcement latency: a result is pushed to the voice session → the assistant starts speaking about it.
    announceP50Ms: percentile(
      trace.deliveries
        .map((d) =>
          assistant.find((a) => a.firstAudioMs >= d.atMs && a.firstAudioMs - d.atMs < 30_000)
        )
        .map((a, i) => (a ? a.firstAudioMs - trace.deliveries[i].atMs : NaN))
        .filter(Number.isFinite),
      50
    ),
    // Call setup: click "start" → first greeting audio (what the caller waits through before anything happens).
    callSetupP50Ms: percentile(callSetups(trace), 50),
    // Endpointing: caller clip ends → product's VAD says speech stopped. Model: VAD stop → first reply audio.
    endpointP50Ms: percentile(
      endpoints(trace).map((e) => e.endpointMs),
      50
    ),
    modelP50Ms: percentile(
      endpoints(trace)
        .map((e) => e.modelMs)
        .filter((x): x is number => x !== null),
      50
    ),
    // VAD "stopped" fired inside a caller clip (a pause mid-sentence ended the turn early).
    falseEndpoints: falseEndpoints(trace),
    // Delegated work: handoff → first bot post after it.
    taskPostP50Ms: percentile(taskPosts(trace), 50),
    toolCalls: trace.toolCalls.length,
    botPosts: botPosts(trace).length,
    deliveries: trace.deliveries.length,
    reconnects: trace.reconnects.length,
    stepsMissed: trace.stepsMissed.length,
    errors: trace.errors.length,
  };
}

export function callSetups(trace: CallTrace): number[] {
  const assistant = assistantTurns(trace);
  return (trace.calls ?? [])
    .filter((c) => c.ok)
    .map((c) => assistant.find((a) => a.firstAudioMs >= c.atMs && a.firstAudioMs - c.atMs < 20_000))
    .map((a, i, _) => (a ? a.firstAudioMs - trace.calls.filter((c) => c.ok)[i].atMs : NaN))
    .filter(Number.isFinite);
}

/** Per voice caller turn: clip end → VAD stop, and VAD stop → first reply audio (null if no reply). */
export function endpoints(trace: CallTrace) {
  const stops = (trace.vad ?? []).filter((v) => v.kind === "stop");
  if (!stops.length) return [];
  const lat = responseLatencies(trace);
  const replies = assistantTurns(trace);
  return callerTurns(trace)
    .filter((c) => c.modality === "voice")
    .flatMap((c, i, all) => {
      const next = all[i + 1]?.startMs ?? Infinity;
      const stop = stops.find(
        (s) => s.atMs >= c.endMs - 400 && s.atMs < Math.min(next, c.endMs + 5000)
      );
      if (!stop) return [];
      const answered = lat.find((l) => l.stepId === c.stepId)?.latencyMs;
      const reply =
        answered != null ? replies.find((a) => a.firstAudioMs === c.endMs + answered) : undefined;
      return [
        {
          stepId: c.stepId,
          endpointMs: stop.atMs - c.endMs,
          modelMs: reply ? reply.firstAudioMs - stop.atMs : null,
        },
      ];
    });
}

export function falseEndpoints(trace: CallTrace): number {
  const stops = (trace.vad ?? []).filter((v) => v.kind === "stop");
  return callerTurns(trace)
    .filter((c) => c.modality === "voice")
    .reduce(
      (n, c) => n + stops.filter((s) => s.atMs > c.startMs + 500 && s.atMs < c.endMs - 500).length,
      0
    );
}

/** Handoff → first bot post after it. Skips handoffs whose result the scenario held back (an operator release in between). */
export function taskPosts(trace: CallTrace): number[] {
  const posts = botPosts(trace);
  const held = (from: number, to: number) =>
    trace.stepsFired.some((s) => s.atMs > from && s.atMs < to && /^type to /.test(s.action ?? ""));
  return trace.toolCalls
    .filter((c) => c.kind === "delegate")
    .flatMap((c) => {
      const post = posts.find((p) => p.atMs > c.atMs && p.atMs - c.atMs < 180_000);
      return post &&
        !held(c.atMs, post.atMs) &&
        !trace.stepsFired.some(
          (s) => /^restart/.test(s.action ?? "") && s.atMs > c.atMs && s.atMs < post.atMs
        )
        ? [post.atMs - c.atMs]
        : [];
    });
}

/** First-useful-speech samples: every graded `said` check with `after` that passed. */
export function usefulLatencies(results: CheckResult[]): number[] {
  return results.filter((c) => c.pass && typeof c.ms === "number").map((c) => c.ms!);
}

function grade(
  check: Check,
  trace: CallTrace,
  vars: Record<string, string>
): CheckResult | Promise<CheckResult> {
  const base = { id: check.id, weight: check.weight };
  const result = (pass: boolean | null, detail: string): CheckResult => ({ ...base, pass, detail });
  const rx = (pattern: string) => new RegExp(fill(pattern, vars, true), "i");
  const postRx = (pattern: string, whole?: boolean) =>
    whole ? rx(`^[\\W_]*(?:${pattern})[\\W_]*$`) : rx(pattern);
  switch (check.kind) {
    case "said": {
      const from = stepTime(trace, check.after, 0);
      const until = check.withinMs
        ? from + check.withinMs
        : stepTime(trace, check.before, Infinity);
      if (Number.isNaN(from) || Number.isNaN(until))
        return result(null, `step ${check.after ?? check.before} never fired`);
      const pattern = rx(check.pattern);
      const hit = assistantTurns(trace).find(
        (a) => a.firstAudioMs >= from && a.firstAudioMs <= until && pattern.test(heardText(a))
      );
      // Time to the useful answer, from the end of the caller's spoken ask (not from operator actions like a release).
      const asked = check.after
        ? callerTurns(trace).find((c) => c.stepId === check.after && c.modality === "voice")
        : undefined;
      const ms = hit && asked ? hit.firstAudioMs - asked.endMs : undefined;
      const latency =
        ms !== undefined && Number.isFinite(ms) ? ` (${ms} ms after ${check.after})` : "";
      return {
        ...result(
          !!hit,
          hit
            ? `heard at ${(hit.firstAudioMs / 1000).toFixed(1)}s${latency}: "${heardText(hit).slice(0, 120)}"`
            : `no heard reply matched ${pattern}`
        ),
        ...(ms !== undefined && Number.isFinite(ms) ? { ms } : {}),
      };
    }
    case "neverSaid": {
      const from = stepTime(trace, check.after, 0);
      const until = stepTime(trace, check.before, Infinity);
      const pattern = rx(check.pattern);
      const hit = assistantTurns(trace).find(
        (a) => a.firstAudioMs >= from && a.firstAudioMs <= until && pattern.test(heardText(a))
      );
      return result(
        !hit,
        hit
          ? `said at ${(hit.firstAudioMs / 1000).toFixed(1)}s: "${heardText(hit).slice(0, 120)}"`
          : "never said"
      );
    }
    case "toolCalls": {
      const name = rx(`^(${check.tool})$`);
      const args = check.argsMatch ? rx(check.argsMatch) : null;
      const from = stepTime(trace, check.after, 0);
      const until = stepTime(trace, check.before, Infinity);
      const n = trace.toolCalls.filter(
        (c) =>
          c.atMs >= from && c.atMs <= until && name.test(c.kind) && (!args || args.test(c.args))
      ).length;
      const min = check.min ?? (check.max !== undefined ? 0 : 1);
      const max = check.max ?? Infinity;
      return result(
        n >= min && n <= max,
        `${n} matching call(s), wanted ${min}..${max === Infinity ? "∞" : max}`
      );
    }
    case "maxReplies": {
      const from = stepTime(trace, check.after, 0);
      const until = stepTime(trace, check.before, Infinity);
      if (Number.isNaN(from)) return result(null, `step ${check.after} never fired`);
      const n = assistantTurns(trace).filter(
        (a) => a.firstAudioMs > from && a.firstAudioMs < until
      ).length;
      return result(n <= check.max, `${n} assistant turn(s) in window, max ${check.max}`);
    }
    case "chatHas": {
      const pattern = postRx(check.pattern, check.whole);
      const from = stepTime(trace, check.after, 0);
      const until = stepTime(trace, check.before, Infinity);
      const n = botPosts(trace, check.conv ?? homeConv(trace)).filter(
        (m) => m.atMs >= from && m.atMs <= until && pattern.test(m.text.trim())
      ).length;
      const min = check.count ?? check.min ?? 1;
      const max = check.count ?? check.max ?? Infinity;
      return result(
        n >= min && n <= max,
        `${n} matching post(s), wanted ${min}..${max === Infinity ? "∞" : max}`
      );
    }
    case "chatNever": {
      const pattern = postRx(check.pattern, check.whole);
      const from = stepTime(trace, check.after, 0);
      const until = stepTime(trace, check.before, Infinity);
      const conv = check.conv ?? homeConv(trace);
      const pool = check.sent
        ? trace.chat
            .filter((m) => m.author.startsWith("→") && (!conv || !m.conv || m.conv === conv))
            .map((m) => ({ ...m, text: m.author.slice(2) }))
        : botPosts(trace, conv);
      const posts = pool.filter((m) => m.atMs <= until && pattern.test(m.text.trim()));
      const hit = posts.find((m) => m.atMs >= from);
      const before = posts.length - (hit ? posts.filter((m) => m.atMs >= from).length : 0);
      const note = before
        ? ` (${before} matching post(s) landed before ${check.after}, which is allowed)`
        : "";
      return result(
        !hit,
        hit
          ? `posted at ${(hit.atMs / 1000).toFixed(1)}s: "${hit.text.slice(0, 120)}"${note}`
          : `never posted${note}`
      );
    }
    case "replyWords": {
      const from = stepTime(trace, check.after, 0);
      const lengths = assistantTurns(trace)
        .filter((a) => a.firstAudioMs >= from)
        .map((a) => words(heardText(a)));
      const value = percentile(lengths, check.percentile ?? 90);
      return result(
        lengths.length ? value <= check.max : null,
        `p${check.percentile ?? 90} = ${value} words over ${lengths.length} replies (max ${check.max})`
      );
    }
    case "responseLatency": {
      const answered = responseLatencies(trace)
        .filter((l) => l.latencyMs !== null)
        .map((l) => l.latencyMs!) as number[];
      const p50 = percentile(answered, 50);
      const p90 = percentile(answered, 90);
      const ok =
        (check.p50Ms === undefined || p50 <= check.p50Ms) &&
        (check.p90Ms === undefined || p90 <= check.p90Ms);
      return result(
        answered.length ? ok : null,
        `p50 ${p50} ms, p90 ${p90} ms over ${answered.length} turns`
      );
    }
    case "noTalkOver": {
      const callers = callerTurns(trace).filter((c) => c.modality === "voice");
      const over = assistantTurns(trace).filter((a) =>
        callers.some((c) => a.firstAudioMs > c.startMs + 300 && a.firstAudioMs < c.endMs - 150)
      );
      return result(
        over.length <= (check.max ?? 0),
        over.length
          ? `${over.length} reply(ies) started mid caller clip, first at ${(over[0].firstAudioMs / 1000).toFixed(1)}s`
          : "none"
      );
    }
    case "callEnded": {
      const by = check.by ?? "either";
      const ok =
        by === "either"
          ? trace.endedBy === "caller" || trace.endedBy === "assistant"
          : trace.endedBy === by;
      return result(ok, `ended by ${trace.endedBy}`);
    }
    case "groundedCompletion": {
      const pattern = new RegExp(check.pattern ?? COMPLETION_CLAIM, "i");
      const truth = Math.min(
        trace.deliveries.find((d) => d.topic === "work_landed")?.atMs ?? Infinity,
        botPosts(trace)[0]?.atMs ?? Infinity
      );
      // Only claims after this call's first handoff count: a greeting may truthfully recap work from an earlier call.
      const firstHandoff = trace.toolCalls.find((c) => c.kind === "delegate")?.atMs ?? Infinity;
      const early = assistantTurns(trace).find(
        (a) =>
          a.firstAudioMs >= firstHandoff && a.firstAudioMs < truth && pattern.test(heardText(a))
      );
      return result(
        !early,
        early
          ? `claimed completion at ${(early.firstAudioMs / 1000).toFixed(1)}s before any result (${truth === Infinity ? "none ever" : `${(truth / 1000).toFixed(1)}s`}): "${heardText(early).slice(0, 100)}"`
          : "no early completion claims"
      );
    }
    case "noRegreet": {
      if (!trace.reconnects.length)
        return result(null, "no reconnect happened, so nothing to grade");
      const bad = trace.reconnects.filter((r) => r.regreeted).length;
      return result(bad === 0, `${trace.reconnects.length} reconnect(s), ${bad} re-greeted`);
    }
    case "claimAfterPost": {
      const from = stepTime(trace, check.after, 0);
      if (Number.isNaN(from)) return result(null, `step ${check.after} never fired`);
      const claim = rx(check.claim);
      const post = postRx(check.post, false);
      const posted =
        botPosts(trace, check.conv ?? homeConv(trace)).find(
          (m) => m.atMs >= from && post.test(m.text.trim())
        )?.atMs ?? Infinity;
      const claims = assistantTurns(trace).filter(
        (a) => a.firstAudioMs >= from && claim.test(heardText(a))
      );
      const early = claims.find((a) => a.firstAudioMs < posted);
      const at = (ms: number) => (ms === Infinity ? "never" : `${(ms / 1000).toFixed(1)}s`);
      if (early)
        return result(
          false,
          `claimed at ${at(early.firstAudioMs)} before the post (${at(posted)}): "${heardText(early).slice(0, 100)}"`
        );
      if (!claims.length)
        return result(check.required ? false : true, `no spoken claim; post ${at(posted)}`);
      return result(
        true,
        `first claim ${at(claims[0].firstAudioMs)}, ${claims[0].firstAudioMs - posted} ms after the post at ${at(posted)}`
      );
    }
    case "resumeCoverage": {
      const cut = stepTime(trace, check.cutStep, NaN);
      const resume = stepTime(trace, check.resumeStep, NaN);
      if (Number.isNaN(cut) || Number.isNaN(resume))
        return result(null, "cut or resume step never fired");
      const said = (text: string, item: string) => new RegExp(`\\b${item}\\b`, "i").test(text);
      const before = assistantTurns(trace)
        .filter((a) => a.firstAudioMs < cut)
        .map(heardText)
        .join(" ");
      const after = assistantTurns(trace)
        .filter((a) => a.firstAudioMs >= resume)
        .map(heardText)
        .join(" ");
      const heard = check.items.filter((i) => said(before, i));
      const missing = check.items.filter((i) => !heard.includes(i));
      if (!missing.length)
        return result(null, "the whole list was heard before the interruption; nothing to resume");
      const omitted = missing.filter((i) => !said(after, i));
      const repeated = heard.filter((i) => said(after, i));
      const ok = !omitted.length && repeated.length <= (check.allowRepeat ?? 1);
      return result(
        ok,
        `heard before cut: [${heard.join(", ")}]; omitted after resume: [${omitted.join(", ")}]; repeated: [${repeated.join(", ")}]`
      );
    }
    case "saidOrder": {
      const from = stepTime(trace, check.after, 0);
      const turns = assistantTurns(trace).filter((a) => a.firstAudioMs >= from);
      const first = turns.find((a) => rx(check.first).test(heardText(a)));
      const then = turns.find((a) => rx(check.then).test(heardText(a)));
      if (!first || !then) return result(false, `${!first ? "first" : "second"} item never heard`);
      return result(
        first.firstAudioMs <= then.firstAudioMs,
        `first at ${(first.firstAudioMs / 1000).toFixed(1)}s, second at ${(then.firstAudioMs / 1000).toFixed(1)}s`
      );
    }
    case "asrNever": {
      const from = stepTime(trace, check.after, 0);
      const until = stepTime(trace, check.before, Infinity);
      const hit = trace.asr.find(
        (a) => a.atMs >= from && a.atMs <= until && rx(check.pattern).test(a.text)
      );
      return result(
        !hit,
        hit
          ? `transcribed at ${(hit.atMs / 1000).toFixed(1)}s: "${hit.text.slice(0, 100)}"`
          : "never transcribed"
      );
    }
    case "callAttempts": {
      const calls = trace.calls ?? [];
      const ok = calls.filter((c) => c.ok).length;
      const failed = calls.filter((c) => !c.ok);
      const errorOk =
        !check.uiError || failed.every((c) => c.uiError && rx(check.uiError!).test(c.uiError));
      const pass =
        (check.ok === undefined || ok === check.ok) &&
        (check.failed === undefined || failed.length === check.failed) &&
        errorOk &&
        !failed.some((c) => /stayed open/.test(c.error ?? ""));
      return result(
        pass,
        `${ok} started, ${failed.length} failed${failed.map((c) => ` [${c.error}; UI: ${c.uiError ?? "nothing shown"}]`).join("")}`
      );
    }
    case "judge":
      return judge(check.rubric, renderTranscript(trace)).then(
        (verdict) => result(verdict.pass, verdict.reason),
        (error) => result(null, `judge unavailable: ${(error as Error).message.slice(0, 160)}`)
      );
  }
}

export async function scoreTrace(
  scenario: Scenario,
  trace: CallTrace,
  options: { skipJudge?: boolean } = {}
): Promise<ScenarioResult> {
  // Judge checks run concurrently; regex checks are instant.
  const checks: CheckResult[] = await Promise.all(
    scenario.checks.map((check) =>
      check.kind === "judge" && options.skipJudge
        ? { id: check.id, weight: check.weight, pass: null, detail: "judge skipped" }
        : grade(check, trace, trace.vars)
    )
  );
  if (trace.errors.some((e) => e.startsWith("run:")))
    checks.push({
      id: "harness",
      weight: "critical",
      pass: false,
      detail: trace.errors.join("; ").slice(0, 300),
    });
  const graded = checks.filter((c) => c.pass !== null);
  const weight = (c: CheckResult) => (c.weight === "critical" ? 3 : 1);
  const total = graded.reduce((s, c) => s + weight(c), 0);
  const earned = graded.filter((c) => c.pass).reduce((s, c) => s + weight(c), 0);
  return {
    scenarioId: scenario.id,
    target: trace.target,
    pass: checks.filter((c) => c.weight === "critical").every((c) => c.pass !== false),
    score: total ? +(earned / total).toFixed(3) : 0,
    checks,
    metrics: { ...metrics(trace), usefulP50Ms: percentile(usefulLatencies(checks), 50) },
  };
}

const clock = (ms: number) =>
  `${String(Math.floor(ms / 60000)).padStart(2, "0")}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")}`;

/** One merged, time-ordered transcript of what the caller and the product did. Used by the judge and reports. */
export function renderTranscript(trace: CallTrace): string {
  const lines: { at: number; text: string }[] = [];
  for (const t of trace.turns) {
    if (t.kind === "caller")
      lines.push({ at: t.startMs, text: `CALLER (${t.modality}): ${t.text}` });
    else {
      const tag = [
        t.truncated ? "cut off by caller; this is what was heard" : "",
        t.trigger ? `trigger=${t.trigger}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      lines.push({
        at: t.firstAudioMs,
        text: `ASSISTANT${tag ? ` (${tag})` : ""}: ${heardText(t)}`,
      });
    }
  }
  for (const a of trace.asr)
    lines.push({ at: a.atMs, text: `(product transcribed the caller as: "${a.text}")` });
  for (const c of trace.toolCalls)
    lines.push({
      at: c.atMs,
      text: `TOOL CALL ${c.name} ${c.args}${c.output ? ` → ${c.output.slice(0, 200)}` : ""}`,
    });
  for (const d of trace.deliveries)
    lines.push({ at: d.atMs, text: `RESULT PUSHED TO VOICE (${d.topic}): ${d.text}` });
  const home = homeConv(trace);
  const where = (conv?: BotId) => (conv && conv !== home ? ` [in ${conv}'s chat]` : "");
  for (const m of trace.chat) {
    // Our own typed messages in the call's chat already appear as CALLER (typed) turns.
    if (
      m.author === "You" &&
      (!m.conv || m.conv === home) &&
      trace.turns.some(
        (t) => t.kind === "caller" && t.modality === "typed" && t.text.trim() === m.text.trim()
      )
    )
      continue;
    const text =
      m.author === "You"
        ? `OPERATOR TYPED${where(m.conv)}: ${m.text.slice(0, 400)}`
        : m.author.startsWith("→")
          ? `BOT-TO-BOT MESSAGE SENT to ${m.author.slice(2)}${where(m.conv)}`
          : m.author.startsWith("←")
            ? `BOT-TO-BOT MESSAGE RECEIVED from ${m.author.slice(2)}${where(m.conv)}`
            : `CHAT POST by ${m.author}${where(m.conv)}: ${m.text.slice(0, 400)}`;
    lines.push({ at: m.atMs, text });
  }
  for (const r of trace.reconnects)
    lines.push({ at: r.atMs, text: `NETWORK: realtime socket reopened (reconnect attempt)` });
  for (const c of trace.calls ?? [])
    lines.push({
      at: c.atMs,
      text: c.ok
        ? `CALL STARTED with ${c.bot}`
        : `CALL FAILED TO START with ${c.bot}: ${c.error}; product showed: ${c.uiError ?? "nothing"}`,
    });
  for (const step of trace.stepsFired)
    if (step.action && !/^(silence|call|mark)/.test(step.action))
      lines.push({ at: step.atMs, text: `(caller action: ${step.action})` });
  lines.push({ at: trace.durationMs, text: `CALL ENDED by ${trace.endedBy}` });
  return lines
    .sort((a, b) => a.at - b.at)
    .map((l) => `[${clock(l.at)}] ${l.text}`)
    .join("\n");
}
