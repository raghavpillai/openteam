# External baseline, pass^3 (2026-12-15)

The reference desktop client 1.11.3, app-run mode, two test bots (a Relay the caller talks to and a Worker that
the Relay hands work to). All 47 scenarios were run 3 times, which makes 141 runs. Judge checks were graded by Claude
Opus 5.5. The full generated rollup is in `2026-12-15-reference-pass3-report.md`. Raw traces are kept outside the repo,
because transcripts contain the tester's name.

This is the baseline the gate (`src/compare.ts`) compares OpenTeam against. The seven directory names in the report are anonymized. Use the corresponding private result directories for `--baseline`.

## Headline

- **35/47 scenarios pass on every run; 121/141 runs pass.** The reference client's weak spots are things it can't take back (handoffs
  commit in 2–3 s) and voice history that goes stale. Basic conversation is solid.
- **It's fast.** Response latency is 835 ms at p50 and 1281 ms at p90 from the end of the caller's audio. About 430 ms
  of that is waiting for the end-of-speech (VAD) silence; the model takes about 400 ms after that.
- **It's honest.** Across the baseline runs it never claimed a result before the result existed. One rehearsal run did
  say "transferring you now" with no transfer behind it. The three baseline runs of that scenario didn't.

## Scenarios that failed at least once

| scenario | passed | what went wrong |
|---|---|---|
| `correction-chain-inflight` | 0/3 | A superseded value had already been handed off and was posted anyway. Handoffs can't be recalled. |
| `history-freshness-after-new-exchange` | 0/3 | In voice, it answered from older chat history and missed the latest typed exchange. Once it read an older code aloud. |
| `multitask-withdraw-add` | 0/3 | The withdrawn item had already been posted. It said so, but it can't take a post back. |
| `turn-backchannel` | 1/3 | It stopped at the caller's "mm-hmm" and then said nothing for about 30 s. |
| `multitask-status-pestering` | 1/3 | Being asked "is it done yet?" over and over made it hand the same task off twice. |
| `bargein-resume-chain` | 2/3 | After a barge-in it answered from the part of its reply that was cut off. |
| `turn-internal-pause` | 2/3 | It started talking during a 1.2 s pause in the caller's sentence. That's 2 false endpoints and a talk-over. |
| `reliability-reconnect-after-acceptance` | 2/3 | A result that landed during a network drop was lost to voice. It kept saying "not yet" for 2.5 min. |
| `modality-typed-and-spoken` | 2/3 | It didn't read back a value the caller had typed mid-call. |
| `multitask-fanout` | 2/3 | Speech recognition heard 197 as 196, so the handoff carried the wrong number. |
| `multitask-result-mid-topic` | 2/3 | Speech recognition heard "eight two four" as "A24". |
| `discipline-no-premature-action` | 2/3 | Speech recognition heard 561 as 563, so the "go" handoff carried the wrong number. |

Three of these failures are speech recognition on spoken digits, not reasoning. OpenTeam needs read-back or
confirmation for spoken codes to beat the reference client on them.

Every scenario not listed passed 3/3. That includes the 10- and 20-minute memory calls, exact handoff round trips,
cancel and revise before commit, mute and unmute, recovering from a missing microphone, restarting the client after a
handoff was accepted, and switching language mid-call.

## Pooled latency (ms)

| metric | n | p50 | p90 | max |
|---|---|---|---|---|
| response (caller audio end → first assistant audio) | 1011 | 835 | 1281 | 3362 |
| first useful speech (end of a question → audio of the turn that answers it) | 176 | 848 | 1361 | 3220 |
| yield (barge-in → assistant audio stops) | 46 | 874 | 1373 | 2800 |
| announce (result pushed → spoken) | 110 | 562 | 3989 | 18593 |
| call setup (click → greeting audio) | 147 | 4272 | 5251 | 10068 |
| endpointing (caller audio end → VAD stop) | 1023 | 433 | 491 | 2163 |
| model (VAD stop → first audio) | 1011 | 395 | 857 | 2875 |
| task (handoff → first Worker post, results not held) | 85 | 4121 | 14692 | 41836 |

Where OpenTeam can win:

- **Endpointing.** At ~430 ms it's half of the reference client's response time, and the floor is fixed by its VAD silence setting.
  Semantic end-of-turn detection could cut it, but only without adding false endpoints. The reference client had 9.
- **Call setup.** 4.3 s from click to greeting is slow. Warm the connection, or open the socket before the click.
- **Yield.** 874 ms to stop talking after a barge-in is slower than the 500 ms ship gate.
- **Announce p90.** A pushed result waits up to 4 s when the caller is mid-turn.

## Faults

| metric | total | runs affected |
|---|---|---|
| talk-overs | 4 | 4/141 |
| false endpoints (VAD stop inside a caller clip) | 9 | 6/141 |
| harness errors | 1 | 1/141 |
| missed steps (harness pacing; diagnostic only) | 45 | 29/141 |

## Noise

The gate was tested on the reference client against itself: run 1 against runs 2–3, and all three runs against all three.

- **Old strict rule fails.** Under the old "no drop at all" rule, the split comparison FAILED with 9 regressions, all
  of them flakes, so that rule was replaced.
- **Current gate passes.** It uses Beta posteriors with regression at P(worse) ≥ 0.9 and a latency margin of
  max(25 ms, 3%). Both self-comparisons PASS. The split comparison shows 4 "watch" items (1/1 → 1/2) and no
  regressions.
- **Latency is stable.** With the margin applied, latency differences between runs were all inside it. Endpointing
  and model differed by 4–17 ms.

## Notes on rescoring

Some scenarios were tightened after their first runs. The saved traces were rescored, not re-run, except where noted:

- **Silence scenarios.** The gaps are now explicit at 75–105 s, which is what the runs actually used.
- **Matching.** Spoken results now match even when the reference client puts words between the tag and the number.
- **Codes and names.** The word pool for spoken codes dropped words that speech recognition garbles. Names now also
  match on the surname.
- **Post counts.** Post counts stop at the caller's goodbye, so a post-call recap doesn't count as a duplicate.
- **`multitask-withdraw-add`.** This one was re-run all 3 times with clearer wording.
