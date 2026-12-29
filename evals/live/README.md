# Live voice evals

This is the end-to-end eval suite for OpenTeam Live (voice calls with a bot). It is built mainly for multi-turn and long
calls. It drives the real desktop app: a scripted caller talks into a synthetic microphone, reacts to what the
assistant says, and the run is graded from what the caller heard and what the product actually did.

- The 47 scenarios are in `scenarios/catalog.ts` (memory, corrections, multitask, long calls) and
  `scenarios/extended.ts` (latency, history, handoff, delivery, coordination, turn-taking, call controls, reliability:
  the remaining cases from the 32-case product catalog). Run `bun src/run.ts --list` to see them.
- The numbers to hit are in `targets.md`. Every OpenTeam change must also pass the strict-improvement gate
  (`src/compare.ts`, below) against the current baseline.
- External reference measurements are in `baselines/`. They do not measure OpenTeam Live.

## Run

```sh
cd evals/live && bun install
bun src/run.ts --list
# Live calls require a compatible reference client (see Targets and drivers).
export LIVE_EVAL_APP="/Applications/Your Reference Client.app"
bun src/run.ts --target reference --scenario smoke-recall           # ~1.5 min, check the harness first
bun src/run.ts --target reference --category multitask --repeat 3   # pass^3 per scenario
bun src/run.ts --rescore results/<run-dir>                     # re-grade saved traces (e.g. with judge credentials)
bun src/compare.ts --baseline results/<base-dirs> --candidate results/<new-dirs>   # strict-improvement gate
bun test                                                       # recorder replay + gate unit tests
```

Judge checks use Claude Opus 5.5, through the first of these that works: the Anthropic SDK when `ANTHROPIC_API_KEY` or an
`ant auth login` profile resolves; OpenRouter (`anthropic/claude-opus-5.5`) when `OPENROUTER_API_KEY` is set; the local
`claude` CLI in print mode with a JSON schema. `EVAL_JUDGE=sdk|openrouter|cli` pins one. If none works, judge checks
are reported as ungraded (`·`), not failed.

## The strict-improvement gate

`src/compare.ts` decides whether a candidate run (say, OpenTeam after a change) is at least as good as a baseline on
everything, and exits 1 if not.

- **Quality is Bayesian.** Each scenario and critical check gets a Beta(1+pass, 1+fail) posterior per side, and the
  gate computes P(candidate worse) exactly. Regression at ≥ 0.9, watch at ≥ 0.7, all runs pooled at ≥ 0.95. With 3 runs
  a side, 3/3 → 2/3 is a watch item and 3/3 → 1/3 a regression. `--strict` restores "no drop at all". A missing
  scenario is a regression unless `--subset` is passed. Rerun watch items with more `--repeat` to settle them.
- **Latency is statistical.** Per-turn samples are pooled across scenarios, and a 95% bootstrap CI of
  candidate − baseline is computed for p50 and p90. Response latency and first-useful-speech latency are paired by
  (scenario, step), so question difficulty cancels out. A metric regresses only when its whole CI is above a margin of
  max(25 ms, 3% of baseline), and improves only when it is wholly below the negative margin.
  Metrics: response, first useful speech, yield, announcement, call setup, endpointing (speech end → VAD stop), model
  (VAD stop → audio), and task (handoff → post).
- **Conversation faults.** Talk-overs and false endpoints per run regress when their CI is above zero. Harness errors
  are warnings; missed steps are a diagnostic only (`src/report.ts` shows them).

The reference runs passed both self-comparisons (run 1 vs runs 2–3, and all runs vs all runs). `bun src/report.ts dir1,dir2,… --out report.md` rolls several result directories into one pass^k
and pooled-latency report. The directory names in `.baseline-dirs` are anonymized. To replay the comparison, supply the actual paths to your private traces. See
`baselines/2026-12-15-reference-pass3.md`.

Collect at least 3 runs per scenario on both sides before trusting a latency verdict; `latency-quickfire` exists to
give the latency metrics enough paired samples.

Results go to `results/<timestamp>-<target>/`, which is gitignored. Each scenario writes three files:

- `*.trace.json`: the raw call trace.
- `*.transcript.txt`: the merged timeline, including how the product transcribed the caller.
- `*.result.json`: every check, with its evidence.

`summary.md` rolls up pass@1, pass^k, score and latency for the run.

## How it works

```
scenario steps ──► runner ──(trigger met?)──► driver.play(clip) ──► page mic shim ──► product's realtime socket
     ▲                                                                                        │
     └──── Recorder (live state: audible? replied? landed?) ◄── wire frames + chat rows ◄────┘
                          │
                          └──► CallTrace ──► score.ts (+ judge.ts) ──► result
```

- **The caller is reactive, not a tape.** Each step waits on a trigger (and may be conditional, `onlyIf`, e.g. "only
  if the assistant asked a question"):
  - `start` (the greeting has finished);
  - `idle` (the assistant has replied and gone quiet);
  - `speaking` (the assistant has been audible for N ms; this is how barge-in is scripted);
  - `event` (a tool call, a landed result, a phrase, a chat post);
  - `delay`.
- **The mic is a shim.** `src/mic.ts` replaces `getUserMedia` in every page before the app's own scripts run, using
  CDP `Target.setAutoAttach` plus `Page.addScriptToEvaluateOnNewDocument` and a reload. The app gets a silent
  `MediaStream`, and the driver plays TTS clips into it on demand. Clips are macOS `say` output, normalized to 48 kHz
  and cached under `.cache/audio`.
- **Playback is modeled from the wire.** Each `output_audio.delta` extends a playhead by its PCM duration, and a client
  `conversation.item.truncate` stops it. What the caller "heard" after a barge-in is the server's truncated transcript.
- **Values are fresh every run.** Codes such as "maple four seven two" come from `src/nonce.ts`, with regexes that
  accept digits, digit words and cardinals. A product can't pass by remembering a previous run.
- **Side effects are limited to chat posts in the two test bots' own chats.** The scraper reads `[role=log]
  [data-row-key]` rows of whichever bot is on screen and tags each with its conversation. It ignores rows that existed
  before the scenario. Authors are the bot's name, `You` (typed), `→ X` (message sent to bot X) and `← X` (received).
- **Actions beyond speaking:** type in the open chat, type into another bot's chat (`typeTo`, used for Worker
  releases; the driver navigates there and back mid-call), start another call (`call`, optionally with the other bot),
  mute and unmute, make the mic fail (`micFail`, injected in the shim), drop the network, kill and relaunch the client
  (`restart`), hang up.
- **The Worker is a test double.** Before the call, a scenario types a rule into Worker's own chat (`setup.seed`,
  builders in `scenarios/helpers.ts`): hold the reply to a tagged request until the operator types `RELEASE <tag>`,
  reply at once with a fixed text, or acknowledge only a byte-exact code. That gives scenarios exact control over when
  work lands, which is what status, cancel, out-of-order, hang-up and restart cases need.

## Targets and drivers

`--target reference` drives the reference desktop client through `src/reference-driver.ts`. The selectors were checked against the reference client
1.11.3 on 2026-12-14:

- start the call: `button[aria-label="Start voice chat"]`;
- hang up: `button[aria-label="Hang up"]`;
- the realtime socket is `/v1/realtime`, opened by `voice-host.html`, which also opens the mic.

The driver expects two test bots named "Live Research Relay" and "Live Research Worker" in the sidebar. Most scenarios
call Relay; the history cases also call Worker. Mute is `button[aria-label="Mute"]` / `"Unmute"`.

**Latency decomposition.** The recorder keeps the product's VAD events (`input_audio_buffer.speech_started/stopped`), so
response latency splits into endpointing (clip end → VAD stop) and model (VAD stop → first audio). Call setup is click →
first greeting audio. First useful speech is measured per `said` check from the end of the asking turn.

**OpenTeam Live** needs a driver that implements `Driver` in `src/runner.ts`: prepare, start the call, play, type, go
offline, hang up, and report whether the call is live, plus a `toolKinds` map from its tool names to `delegate`,
`recall` and `end_call`.

- **The desktop app is Electron as well.** Most of `ReferenceDriver` carries over: the CDP attach, the mic shim and the
  chat scrape.
- **The wire parser may carry over too.** `Recorder.frame` reads OpenAI-shaped realtime events. If OpenTeam's client
  uses that shape, it works as-is. Otherwise, feed the Recorder from OpenTeam's own call events.
- **Results arrive differently.** The reference client pushes them over the private `async_update.add` event, which is what
  `deliveries` and the `landed` trigger are built on. OpenTeam needs an equivalent signal: for example, a call event
  emitted when a voice wake (`voice:<callId>:<toolCallId>`) finishes.

## Setup and cleanup

Set `LIVE_EVAL_APP` to the absolute path of the reference macOS app bundle. The driver attaches to
an existing debugging port (default 9333). If the port is closed or you specify `--relaunch`, it
quits that app and reopens it with debugging enabled. Restart scenarios force-quit the same app.
Use a dedicated test client and quit and reopen it normally when finished.

## Known limits

- **TTS voice.** The caller is one synthetic voice (`Samantha`), so some failures are really ASR failures. The
  transcript prints how the product transcribed each caller turn, so check that before blaming memory. The reference client heard the
  nonce word "ember" as "number", and that word was removed from the pool.
- **Playback timing.** Playback is modeled, not captured from the speaker. Replaying a saved reference capture
  (`test/recorder.test.ts`) gives 5173 ms heard at barge-in, exactly the client's own `audio_end_ms`. A product that
  buffers audio differently would shift `speaking` triggers by up to a chunk.
- **Virtualized chat.** Only rendered rows can be scraped. A post that lands while the chat is scrolled away from the
  bottom could be missed, so the driver keeps polling for 25 s after the call.
- **Catalog cases not automated here.** `speech.nearby-names-and-numbers` needs two extra bots (Kate Lane, Cate
  Laine); `call.navigate-and-replace`, `context.explicit-screen-selection` and `ui.archive-and-motion` are UI checks;
  `approval.denied-fixture-action` and `reliability.duplicate-result-and-late-events` need OpenTeam's own fixtures and
  belong in OpenTeam's integration tests.
- **Worker rules accumulate.** Each Worker-backed run types a new "QA rule" into Worker's chat. Rules say they replace
  earlier ones and carry a fresh tag, but a long history is still context the Worker reads.
- **Network-drop scenario.** `lifecycle-network-drop` relies on DevTools offline emulation reaching the WebSocket. If no
  reconnect is observed, `noRegreet` is ungraded rather than passed.
