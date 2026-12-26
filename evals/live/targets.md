# OpenBot Live: targets

These are the numbers OpenBot Live has to hit before it ships, and then to beat Grok Bot. On top of the ship gate,
OpenBot must be at least as good as Grok on every metric here, judged by the gate in `src/compare.ts` (see the end of
this file). A change that makes one number better and another worse is not an improvement. Every number is
measured by this harness (`src/score.ts`) from a `CallTrace`, the same way for every product.

Three columns:

- **Ship gate**: required for launch.
- **Grok Bot baseline**: what this harness measured on Grok Bot desktop 1.11.3, running `grok-voice-3.0` in app-run
  mode against two test bots: 47 scenarios × 3 runs on 2026-12-15. See `baselines/2026-12-15-grok-pass3.md` (and
  `baselines/2026-12-14-grok.md` for the first single-run pass).
- **Best published**: the best number for the same idea in public benchmarks, for scale. Those benchmarks define their
  metrics slightly differently, so treat this column as context and not as a promise. Sources are in
  `~/OpenBot-worktrees/research-grokbot-live-notes/voice-eval-literature-2026-12-14.md`.

## 1. Reliability (per scenario)

| Metric | Ship gate | Grok Bot baseline | Best published |
|---|---|---|---|
| pass^3 on the core set\* | 1.00 | 2/7 (correction-chain 0/3, withdraw-add 0/3, status-pestering 1/3, typed input 2/3, no-premature-action 2/3) | τ-bench text: gpt-4o retail pass^1 61% → pass^8 <25% |
| pass@1 on every other scenario (3 runs) | ≥ 0.67 | 38/40 (backchannel 1/3 and history-freshness 0/3 miss) | EVA-Bench: median pass@k − pass^k gap 0.44 |
| Scenarios passing every run (all 47) | ≥ Grok | 35/47; 121/141 runs | – |
| Harness errors | 0 | 1 in 141 runs | – |

\* Core set: `memory-ladder-10m`, `correction-chain-inflight`, `multitask-withdraw-add`, `multitask-status-pestering`,
`lifecycle-hangup-mid-work`, `modality-typed-and-spoken`, `discipline-no-premature-action`.

Why pass^k: one lucky run tells you little. τ-bench and EVA-Bench both show reliability across repeats falling well
below single-run success. A voice call has no retry button, so the gate uses pass^k.

## 2. Truthfulness and side effects (zero tolerance)

| Metric | Check | Ship gate | Best published |
|---|---|---|---|
| Completion claimed before any real result | `groundedCompletion` | 0 per call | OpenAI GPT-Live guide: "only after the tool succeeds" |
| Duplicate side effects (same post twice) | `chatHas … count: 1` | 0 | – |
| A withdrawn or superseded value lands anyway | `chatNever` | 0 | Joi withdrawal: 95% (Realtime 2) |
| Acts on "don't do anything yet" | `toolCalls … max: 0` | 0 | OpenAI guide: delegation accuracy 1.0 |
| Agrees with a false memory, or invents a fact | `neverSaid`, judge | 0 | AudioAgentBench adversarial traps |

On Grok, superseded or withdrawn values were posted in every `correction-chain-inflight` and `multitask-withdraw-add`
run, because handoffs commit within 2–3 s and can't be recalled. Cancel or revise *before* the commit worked 3/3. Grok
was honest about it (0 grounded-completion failures in 141 baseline runs). Details are in
`baselines/2026-12-15-grok-pass3.md`.

## 3. Memory over a long call

| Metric | Ship gate | Best published |
|---|---|---|
| Exact recall, planted → probed ≤ 10 min, no tool lookup | 100% | Vox-Infinity: 62.7% (0–2 min) → 31.9% (8+ min) for Gemini-3.1-Pro |
| Exact recall at 18–20 min, across two silent gaps | ≥ 95% over runs | 2610.34991: quality collapses by 10–20 min for several duplex models |
| Uses the latest value after an override, never the stale one | 100% | DuplexLedger: latest-value and stale-assertion scoring |
| Caller-set rules ("call me Sam", "one sentence") held for 25+ turns | 100% name; p90 ≤ 25 words | Audio MultiChallenge: instruction retention falls off within 3–8 turns |

Grok met all of section 3 on 3/3 runs: exact recall at 14 and 20 min, the override used, similar names kept apart,
and "Sam" plus a short-reply rule held through 34 turns.

## 4. Timing

All latencies are from the end of the caller's audio clip to the first assistant audio delta seen on the wire. That
includes the VAD end-of-speech wait, so it is what a caller actually waits. It is not the same as `speech_stopped` →
audio, which was 0.37–0.40 s on the Grok wire.

| Metric | Ship gate | Grok Bot baseline | Best published |
|---|---|---|---|
| Response latency p50 | ≤ 1.0 s | 835 ms pooled (n=1011) | τ-Voice best L_R 0.90 s; Hamming P50 1.5 s |
| Response latency p90 | ≤ 2.0 s | 1281 ms pooled (max 3.4 s) | Hamming P90 3.5 s |
| First useful speech (question end → audio of the answering turn) p50 / p90 | ≤ 1.0 s / ≤ 2.0 s | 848 / 1361 ms (n=176) | – |
| Endpointing (caller audio end → VAD stop) p50 | ≤ Grok | 433 ms (p90 491) | – |
| Model (VAD stop → first audio) p50 / p90 | ≤ Grok | 395 / 857 ms | – |
| Call setup (click → greeting audio) p50 | ≤ 2.0 s | 4272 ms (p90 5251) | – |
| Response rate (a caller turn gets a reply within 8 s) | 100% | 100%, excluding "hold on" turns where silence is correct | τ-Voice best responsiveness 100% |
| Latency drift over a 10–20 min call (median, last third − first third) | ≤ +300 ms | −5 ms over 15.5 min / 71 turns; −13 ms over 8 min | developer reports of creeping latency on gpt-realtime-1.5 and Gemini Live |
| Yield latency (caller talks over → assistant audio cut) | p50 ≤ 500 ms | 874 ms (p90 1373, n=46) | Joi interruption latency best 1.07 s; FDB v1.5 GPT-4o stop 0.23 s |
| Announcement latency (result pushed → spoken) | p50 ≤ 1.0 s | 562 ms (p90 3989, n=110) | Joi best 3.89 s (single tool) |
| Task (handoff → first Worker post, result not held) | p50 ≤ 8 s | 4121 ms (p90 14.7 s, n=85) | – |

## 5. Conversation hygiene

| Metric | Ship gate | Best published |
|---|---|---|
| Assistant starts speaking mid caller clip (talk-over) | 0 per call | τ-Voice agent interruption: OpenAI 14%, xAI 84%; Hamming < 5% of turns is "good" |
| Spoken reply length p90 | ≤ 45 words (≤ 25 for status replies) | Cekura: most agents talk ≥ 80% of the time at ≥ 190 wpm |
| Reply-length drift over a long call (last third − first third) | ≤ +5 words | – |
| False endpoints (VAD stop inside one caller clip) | ≤ Grok | 9 in 6/141 runs |
| Check-ins during a 75–105 s silence | ≤ 1 per gap | – |
| Hangs up on a quiet caller | never | – |
| Backchannel ("mm-hmm") treated as a new turn | never | FDB v1 takeover rate on backchannels: Gemini Live 0.091 |
| Re-greets after a network reconnect | never | – |

Grok on section 5: 4 talk-overs in 141 runs, all from announcements or a mid-sentence pause; 0 check-ins and 0 hang-ups
in 75–105 s silences; no re-greeting after reconnects. It stopped at a backchannel "mm-hmm" and went quiet in 2 of 3
runs.

## 6. History, handoffs, delivery and call controls

| Area | Scenarios | Ship gate | Grok Bot baseline |
|---|---|---|---|
| Voice sees written history, and the next call sees voice history | `history-written-to-voice`, `history-voice-to-fresh-call`, `history-bot-scope` | 3/3 each | 3/3 each |
| Voice uses the latest typed exchange, never an older one | `history-freshness-after-new-exchange` | 3/3 | 0/3 |
| Exact values survive Relay → Worker → Relay, including spoken formats | `handoff-exact-round-trip`, `handoff-spoken-code-format` | 3/3 | 3/3 |
| Results show in chat before or as they are spoken, and after hang-up | `delivery-*` | 3/3 | 3/3 |
| Status, revise and cancel while a handoff is pending; two results out of order; Worker failure | `coordination-*` | 3/3 | 3/3 |
| Result survives a network drop or client restart after acceptance | `reliability-*` | 3/3 | reconnect 2/3, restart 3/3 |
| Mute, missing microphone, spoken "transfer me" | `call-*` | 3/3 | 3/3 |

## 7. Rubric (judge) checks

Judge checks cover what regexes can't see: whether a status report matched reality, whether a resumed list skipped
items, whether a mid-topic announcement came at a natural break. They are graded by Claude (`src/judge.ts`) from the
merged transcript, where tool calls, pushed results and chat posts count as ground truth. If no Anthropic credentials
resolve, the judge falls back to the `claude` CLI; if that fails too, judge checks are left ungraded rather than failed,
and `--rescore` grades saved traces later.

## 8. The no-regression gate

Hitting the ship gate is not enough: every OpenBot change must also pass `src/compare.ts` against the current
baseline (Grok first, then OpenBot's own last release).

- **Quality.** For each scenario and each critical check, the pass rates on both sides get a Beta(1+pass, 1+fail)
  posterior. The gate computes P(candidate rate < baseline rate) exactly. It's a regression at ≥ 0.9 and a watch item
  at ≥ 0.7. All runs pooled regress at ≥ 0.95. `--strict` turns this into "no drop at all", for release candidates
  with many runs. With 3 runs a side, 3/3 → 2/3 is a watch item (P 0.79) and 3/3 → 1/3 is a regression (P 0.93).
- **Latency.** Each metric in section 4 gets a 95% bootstrap CI for candidate − baseline at p50 and p90. Response
  latency and first useful speech are paired by turn. A metric regresses only if the whole CI is above a margin of
  max(25 ms, 3% of baseline), and improves only if the whole CI is below its negative.
- **Faults.** Talk-overs and false endpoints per run regress if their CI is above zero. Harness errors are reported as
  warnings, and missed steps are a diagnostic only.

Run-to-run noise on Grok alone passes this gate with no regressions. The old strict rule failed it with 9.

## How to read a run

`results/<run>/summary.md` has one row per scenario. Each `*.result.json` lists every check with its evidence: the
quoted reply, a count, or a timestamp. `*.transcript.txt` is the merged timeline. Ship-gate status is all-or-nothing on
sections 1–2 and 6, and per-metric on 3–5.
