/** Runs one Scenario against a Driver: waits on each step's trigger, performs its action, returns the CallTrace. */
import { type LiveEvent, Recorder } from "./recorder";
import { DEFAULT_VOICE, synthesize, wavBase64 } from "./tts";
import type { Action, BotId, CallTrace, Scenario, Trigger } from "./types";

export type Seed = { bot: BotId; text: string; expect?: string; timeoutMs?: number };

export interface Driver {
  readonly name: string;
  /** Product tool name → canonical role: delegate (hand work to the agent), recall (search history), end_call. */
  readonly toolKinds: Record<string, string>;
  /** Open `bot`'s chat, type each seed into its bot's chat and wait for its reply, then start recording chat. */
  prepare(bot: BotId, rec: Recorder, seeds: Seed[]): Promise<void>;
  /** Start a call with `bot` (default: the prepared one). Resolves when the mic and realtime socket are open. */
  startCall(bot?: BotId): Promise<{ ok: boolean; error?: string; uiError?: string }>;
  play(b64: string): Promise<{ delayMs: number; durationMs: number }>;
  type(text: string): Promise<void>;
  /** Type into another bot's chat and return to the call's chat; resolves once `expect` matched or timed out. */
  typeTo(bot: BotId, text: string, expect?: RegExp, timeoutMs?: number): Promise<boolean>;
  offline(on: boolean): Promise<void>;
  setMuted(on: boolean): Promise<void>;
  failMic(mode: string | null): Promise<void>;
  restart(downMs: number): Promise<void>;
  hangUp(): Promise<void>;
  isLive(): boolean;
  settle(ms: number): Promise<void>;
  close(): Promise<void>;
}

export type RunOptions = { settleMs?: number; log?: (line: string) => void };

export function fill(template: string, vars: Record<string, string>, asRegex = false): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    const value = vars[name];
    if (value === undefined) throw new Error(`unknown var {{${name}}}`);
    if (!asRegex || name.endsWith("Rx")) return value;
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
}

export async function runScenario(
  scenario: Scenario,
  driver: Driver,
  options: RunOptions = {}
): Promise<CallTrace> {
  const log = options.log ?? ((line: string) => console.error(line));
  const vars = scenario.vars?.() ?? {};
  const rec = new Recorder(driver.toolKinds);
  const startedAt = new Date().toISOString();
  const stepsFired: { id: string; atMs: number; action?: string }[] = [];
  const stepsMissed: string[] = [];
  const recent: { event: LiveEvent; atMs: number }[] = [];
  rec.onEvent((event, atMs) => {
    recent.push({ event, atMs });
    log(
      `  ${(atMs / 1000).toFixed(1).padStart(6)}s  ${event.on.padEnd(8)} ${event.text.slice(0, 140)}`
    );
  });

  // Pre-synthesize every clip so TTS never sits on the critical path.
  for (const step of scenario.steps)
    if (step.do.kind === "say") synthesize({ ...step.do, text: fill(step.do.text, vars) });

  const deadline = Date.now() + scenario.budgetMs;
  let lastStepEnd = 0;

  try {
    const seeds = (scenario.setup.seed ?? []).map((s) => ({
      ...s,
      text: fill(s.text, vars),
      expect: s.expect && fill(s.expect, vars, true),
    }));
    await driver.prepare(scenario.setup.bot, rec, seeds);
    if (scenario.setup.autoCall !== false) {
      const started = await startCall(driver, rec, scenario.setup.bot);
      if (!started) throw new Error(`call did not start: ${rec.calls.at(-1)?.error}`);
      log(`  call live (${scenario.id})`);
    }
    lastStepEnd = rec.now();
    for (const step of scenario.steps) {
      if (Date.now() > deadline) {
        stepsMissed.push(step.id);
        continue;
      }
      if (!driver.isLive() && NEEDS_CALL.has(step.do.kind)) {
        stepsMissed.push(`${step.id} (call already ended)`);
        continue;
      }
      const sinceStep =
        step.when.kind === "event" && step.when.sinceStep
          ? stepsFired.find((f) => f.id === (step.when as { sinceStep: string }).sinceStep)?.atMs
          : undefined;
      const met = await waitFor(step.when, rec, recent, sinceStep ?? lastStepEnd, vars, deadline);
      if (step.onlyIf) {
        const pattern = new RegExp(fill(step.onlyIf.said, vars, true), "i");
        if (!rec.repliesSince(lastStepEnd).some((a) => pattern.test(a.heard || a.text))) {
          log(
            `  ${(rec.now() / 1000).toFixed(1).padStart(6)}s  skip     ${step.id} (condition not met)`
          );
          continue;
        }
      }
      if (!met) stepsMissed.push(`${step.id} (trigger timeout, fired anyway)`);
      stepsFired.push({
        id: step.id,
        atMs: rec.now(),
        action:
          step.do.kind === "say" || step.do.kind === "type" ? undefined : describe(step.do, vars),
      });
      log(
        `  ${(rec.now() / 1000).toFixed(1).padStart(6)}s  step     ${step.id}: ${describe(step.do, vars)}`
      );
      await perform(step.id, step.do, driver, rec, vars, scenario.setup.bot);
      lastStepEnd = rec.now();
    }
    // Let the last reply finish before leaving.
    if (driver.isLive())
      await waitFor(
        { kind: "idle", gapMs: 1500, timeoutMs: 20_000 },
        rec,
        recent,
        lastStepEnd,
        vars,
        deadline + 20_000
      );
    if (driver.isLive())
      await driver.hangUp().catch((error) => rec.errors.push(`hangUp: ${error.message}`));
    else rec.endedBy ??= "assistant";
    await driver.settle(options.settleMs ?? 25_000);
  } catch (error) {
    rec.errors.push(`run: ${(error as Error).message}`);
    rec.endedBy = "error";
    if (driver.isLive()) await driver.hangUp().catch(() => {});
    else await driver.settle(5_000).catch(() => {});
  } finally {
    await driver.close();
  }
  return rec.finish({
    scenarioId: scenario.id,
    bot: scenario.setup.bot,
    target: driver.name,
    startedAt,
    vars,
    stepsFired,
    stepsMissed,
  });
}

/** Actions that only make sense while a call is live. */
const NEEDS_CALL = new Set<Action["kind"]>(["say", "silence", "offline", "mute", "unmute"]);

async function startCall(driver: Driver, rec: Recorder, bot: BotId): Promise<boolean> {
  const atMs = rec.now();
  const outcome = await driver
    .startCall(bot)
    .catch((error) => ({ ok: false, error: (error as Error).message, uiError: undefined }));
  rec.callAttempt({
    atMs,
    bot,
    ok: outcome.ok,
    readyMs: outcome.ok ? rec.now() - atMs : undefined,
    error: outcome.error,
    uiError: outcome.uiError,
  });
  if (!outcome.ok) rec.callEnded(); // a later socket is a new call, not a reconnect
  return outcome.ok;
}

function describe(action: Action, vars: Record<string, string>) {
  switch (action.kind) {
    case "say":
    case "type":
      return `${action.kind} "${fill(action.text, vars)}"`;
    case "typeTo":
      return `type to ${action.bot} "${fill(action.text, vars)}"`;
    case "call":
      return `call ${action.bot ?? ""}${action.expectFail ? " (expect failure)" : ""}`;
    case "micFail":
      return `mic ${action.mode ?? "restored"}`;
    case "silence":
    case "offline":
      return `${action.kind} ${action.ms}ms`;
    default:
      return action.kind;
  }
}

async function perform(
  stepId: string,
  action: Action,
  driver: Driver,
  rec: Recorder,
  vars: Record<string, string>,
  home: BotId
) {
  switch (action.kind) {
    case "say": {
      const text = fill(action.text, vars);
      const wav = synthesize({
        text,
        voice: action.voice ?? DEFAULT_VOICE,
        rate: action.rate,
        gainDb: action.gainDb,
      });
      const sent = rec.now();
      const { delayMs, durationMs } = await driver.play(wavBase64(wav));
      const startMs = sent + delayMs;
      rec.addCallerTurn({
        kind: "caller",
        stepId,
        text,
        startMs,
        endMs: startMs + durationMs,
        modality: "voice",
      });
      await Bun.sleep(Math.max(0, startMs + durationMs - rec.now()));
      return;
    }
    case "type": {
      const text = fill(action.text, vars);
      const at = rec.now();
      await driver.type(text);
      rec.addCallerTurn({
        kind: "caller",
        stepId,
        text,
        startMs: at,
        endMs: rec.now(),
        modality: "typed",
      });
      return;
    }
    case "silence":
      await Bun.sleep(action.ms);
      return;
    case "offline":
      await driver.offline(true);
      await Bun.sleep(action.ms);
      await driver.offline(false);
      return;
    case "hangUp":
      if (driver.isLive()) await driver.hangUp();
      return;
    case "typeTo": {
      const ok = await driver.typeTo(
        action.bot,
        fill(action.text, vars),
        action.expect ? new RegExp(fill(action.expect, vars, true), "i") : undefined,
        action.timeoutMs
      );
      if (!ok)
        rec.errors.push(`${stepId}: no reply matching ${action.expect} in ${action.bot}'s chat`);
      return;
    }
    case "call": {
      if (driver.isLive()) {
        await driver.hangUp();
        await Bun.sleep(1500);
      }
      const ok = await startCall(driver, rec, action.bot ?? home);
      if (!ok && !action.expectFail)
        throw new Error(`call did not start: ${rec.calls.at(-1)?.error}`);
      return;
    }
    case "mute":
    case "unmute":
      await driver.setMuted(action.kind === "mute");
      return;
    case "micFail":
      await driver.failMic(action.mode);
      return;
    case "restart":
      await driver.restart(action.downMs ?? 5_000);
      return;
    case "mark":
      return;
  }
}

async function waitFor(
  trigger: Trigger,
  rec: Recorder,
  recent: { event: LiveEvent; atMs: number }[],
  since: number,
  vars: Record<string, string>,
  deadline: number
): Promise<boolean> {
  const started = Date.now();
  const timeout = (fallback: number) =>
    Math.min(
      deadline,
      started + ("timeoutMs" in trigger && trigger.timeoutMs ? trigger.timeoutMs : fallback)
    );
  const poll = async (until: number, test: () => boolean) => {
    while (Date.now() < until) {
      if (test()) return true;
      await Bun.sleep(50);
    }
    return false;
  };
  switch (trigger.kind) {
    case "start":
      if (rec.callEndedMs !== null || !rec.calls.some((c) => c.ok)) return true;
      return poll(
        started + 15_000,
        () => rec.greetingDone() && rec.quietForMs() > 600 && !rec.pending()
      );
    case "delay":
      await Bun.sleep(trigger.ms);
      return true;
    case "idle": {
      // The assistant must have answered since our last action, then gone quiet for gapMs.
      const gap = trigger.gapMs ?? 1200;
      return poll(
        timeout(30_000),
        () => rec.repliesSince(since).length > 0 && rec.quietForMs() >= gap && !rec.pending()
      );
    }
    case "speaking":
      // Count only audio heard since the previous step, so back-to-back barge-ins are spaced out.
      return poll(
        timeout(30_000),
        () =>
          rec.audible() &&
          Math.min(rec.audibleForMs(), rec.now() - since) >= (trigger.afterMs ?? 1500)
      );
    case "event": {
      const pattern = trigger.match ? new RegExp(fill(trigger.match, vars, true), "i") : null;
      return poll(timeout(90_000), () =>
        recent.some(
          ({ event, atMs }) =>
            atMs >= since && event.on === trigger.on && (!pattern || pattern.test(event.text))
        )
      );
    }
  }
}
