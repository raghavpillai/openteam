/**
 * Replays a real call from the reference client (2026-12-14, Worker bot, redacted to the realtime events the recorder reads) and checks
 * the modeled playback against what the product's own client reported: when the caller barged in, the client sent
 * conversation.item.truncate with audio_end_ms = 5173, i.e. it had played 5.173 s of the counting reply.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Recorder } from "../src/recorder";
import { botPosts, metrics, renderTranscript } from "../src/score";
import type { CallTrace } from "../src/types";

const frames = readFileSync(join(import.meta.dir, "fixtures", "reference-bargein-wire.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as { t: number; dir: "in" | "out"; ev: any });

function replay(until = Infinity) {
  let now = 0;
  const rec = new Recorder(
    { send_task: "delegate", search_conversations: "recall", end_the_call: "end_call" },
    () => now
  );
  const modeledAtTruncate: number[] = [];
  for (const frame of frames) {
    if (frame.t * 1000 > until) break;
    now = frame.t * 1000;
    if (frame.dir === "out" && frame.ev.type === "conversation.item.truncate") {
      // Heard so far = item audio already played: from its first audio to now, capped by what arrived.
      const item = rec.repliesSince(0).find((a) => a.itemId === frame.ev.item_id)!;
      modeledAtTruncate.push(now - item.firstAudioMs);
    }
    rec.frame(frame.dir, frame.ev);
  }
  if (Number.isFinite(until)) now = until; // the clock keeps running after the last frame
  return { rec, modeledAtTruncate };
}

test("modeled playback matches the client's heard-ms ledger at barge-in", () => {
  const { modeledAtTruncate } = replay();
  const reported = frames.find((f) => f.ev.type === "conversation.item.truncate")!.ev.audio_end_ms;
  expect(reported).toBe(5173);
  expect(modeledAtTruncate).toHaveLength(1);
  // Measured 2026-12-14: modeled 5173 ms vs reported 5173 ms. The reference client's ledger also counts from first-delta arrival.
  expect(Math.abs(modeledAtTruncate[0] - reported)).toBeLessThan(50);
});

test("truncated reply keeps only what the caller heard", () => {
  const { rec } = replay();
  const trace: CallTrace = rec.finish({
    scenarioId: "replay",
    target: "reference",
    startedAt: "",
    vars: {},
    stepsFired: [],
    stepsMissed: [],
  });
  const counting = trace.turns.find((t) => t.kind === "assistant" && t.truncated);
  expect(counting && counting.kind === "assistant" && counting.heard).toBe(
    "One... two... three... four... five... six"
  );
  expect(counting && counting.kind === "assistant" && counting.text.length).toBeGreaterThan(200);
  expect(trace.interruptions).toHaveLength(1);
  expect(trace.toolCalls.map((c) => c.kind)).toEqual(["end_call"]);
  expect(trace.endedBy).toBe("assistant");
  expect(botPosts(trace)).toHaveLength(0);
  expect(metrics(trace).truncatedReplies).toBe(1);
  expect(renderTranscript(trace)).toContain("cut off by caller");
});

test("assistant is audible while audio is still playing out, quiet after", () => {
  // 46.7 s of counting audio arrived within ~1.7 s, so long after the last delta the model must still be "speaking".
  const firstCountingDelta =
    frames.find((f) => f.ev.type === "response.output_audio.delta" && f.t > 59)!.t * 1000;
  const { rec } = replay(firstCountingDelta + 3000);
  expect(rec.audible()).toBe(true);
  expect(rec.audibleForMs()).toBeGreaterThan(2000);
});
