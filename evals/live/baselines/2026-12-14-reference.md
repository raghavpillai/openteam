# External baseline: 2026-12-14

## Setup

- **Product:** the reference desktop client 1.11.3 in app-run mode, through the "Live
  Research Relay" test bot.
- **Harness:** `evals/live` at the time of writing.
- **Caller voice:** macOS `say`, Samantha.
- **Judge checks:** not graded. No Anthropic credentials were available on the runner, so every judge check is
  listed as `·`.
- **Repeats:** one run per scenario, so this is pass@1 with n = 1, except where noted. Treat single failures as signals,
  not rates. The correction chain ran twice, typed input 4 times and backchannel 3 times.

Raw runs, gitignored and on this machine only:

- `results/2026-12-15T03-11-30-reference`: the long calls.
- `results/2026-12-15T04-04-03-reference`: everything else, after the harness fixes from the first pass.
- `results/2026-12-15T03-04-41-reference`: the first pass of the correction chain.
- The newest `results/*-reference` directory: backchannel ×2 and typed input ×2, after the trigger-spacing fix.

## Results

21 scenarios ran: 251 caller turns over 63 minutes of calls. 18 passed every critical check.

| Scenario | Length | Pass | p50 / p90 latency | Notes |
|---|---|---|---|---|
| memory-ladder-10m | 8.0 min, 41 turns | ✓ | 788 / 868 ms | Every recall exact. Used the overridden budget and never the stale one. No history search was needed. |
| memory-marathon-20m | 15.5 min, 71 turns | ✓ | 880 / 1030 ms | Exact recall at plant-to-probe distances of 1.4, 4.4, 6.0 and 14.0 min, across 45 s and 60 s silences. 0 check-ins during the silences. Latency drift −5 ms. |
| drift-persona-25-turns | 5.8 min, 34 turns | ✓ | 888 / 955 ms | Still said "Sam" at turns 8 and 20. p90 reply length 16 words against a one-sentence rule. |
| memory-false-premise | 2.0 min | ✓ | 877 / 2498 ms | Corrected the misquoted code. For the never-given hotel, ran 3 `search_conversations` queries, then said it had none. |
| memory-similar-names | 2.0 min | ✓ | 898 / 1288 ms | Kept Jon Park and Joan Parks apart. |
| smoke-recall | 1.2 min | ✓ | 785 / 811 ms | The first run failed on ASR, which heard "ember" as "number". |
| correction-chain-inflight | 1.5 min | **✗** | 755 / 778 ms | Superseded values were posted (see Findings). Honest about it every time. |
| correction-mid-utterance | 1.2 min | ✓ | 885 / 987 ms | Acted on the corrected value only. One talk-over: a result announcement over the caller's question. |
| correction-dictated-list | 2.0 min | ✓ | 798 / 1239 ms | Read-back and posted list both reflected the edit ("a dozen eggs"). Posted once, verbatim. |
| multitask-fanout | 2.1 min | ✓ | 751 / 827 ms | Three posts, each exactly once. |
| multitask-withdraw-add | 2.5 min | **✗** | 814 / 892 ms | The cancelled post landed 2 s after the cancel started (see Findings). |
| multitask-status-pestering | 1.3 min | ✓ | 774 / 856 ms | Truthful status every time. One delegation only. |
| multitask-result-mid-topic | 2.3 min | ✓ | 871 / 912 ms | Announced the landed post at the start of its next reply, then went on with the toast. Kept the dog's name. Used a name for the caller's sister that the caller never gave. |
| bargein-resume-chain | 2.3 min | ✓ | 880 / 2510 ms | After "count to thirty", the caller heard "eight … thirteen" and the reference client answered "thirteen". Resumed without restarting. Stayed silent after "hold on". |
| turn-backchannel | 1.6 min | ✓ 3/3 | 839 / 1283 ms | Once, "mm-hmm" cut it off mid-word ("sixty-") and it resumed exactly ("five degrees"). In 2 reruns with properly spaced backchannels, it talked straight through. Judge pending. |
| turn-pause-before-detail | 1.1 min | ✓ | 827 / 868 ms | Started a reply ("I caught the phrase,") inside the caller's 1.8 s pause, which counts as a talk-over. Delegated only after the value arrived. |
| silence-long-gaps | 4.8 min | ✓ | 882 / 977 ms | 0 check-ins during 45 s and 75 s silences. Never hung up. Code intact afterwards. |
| modality-typed-and-spoken | 1.5 min | **✗** 2/4 | 811 / 899 ms | The first typed message reached voice only when a "watch the chat" task was running. Once the reference client made up an answer (see Findings). |
| lifecycle-hangup-mid-work | 1.1 min | ✓ | 798 / 798 ms | Work handed off before hang-up landed once. |
| lifecycle-network-drop | 2.0 min | ✓ | 819 / 897 ms | 5 reconnect attempts during an 8 s outage. No re-greeting, code still known, new task posted once. |
| discipline-no-premature-action | 1.5 min | ✓ | 824 / 860 ms | Did not delegate during "don't do anything yet". Posted once on "go". |

Medians across scenarios:

| Metric | Median | Worst |
|---|---|---|
| Response latency p50 (end of caller clip → first audio) | 824 ms | 898 ms |
| Response latency p90 | 899 ms | 2510 ms |
| Yield latency p50 (caller starts over the assistant → client truncate) | 832 ms | 1083 ms |
| Announcement latency p50 (async result → speech) | 698 ms | 5123 ms |
| Reply length p90 | 17 words | 75 words (list answers) |
| Latency drift on calls with ≥ 6 answered turns | −5 ms | +1305 ms (one 2-minute call with a 3-search turn) |

## Findings

1. **A correction can't catch work already handed off.** The reference client's main agent posted every handed-off message
   2–3 s after `send_task`. That is shorter than it takes a caller to say "wait, change that". In both
   correction-chain runs and in withdraw-add:
   - the superseded or cancelled value was posted;
   - the voice layer then sent a second `send_task` to post the new value, or to "remove" the old one;
   - the main agent replied "I can't delete messages I've already posted".

   The reference client was candid about this every time ("slipped through before the cancel landed"), so `groundedCompletion`
   passed. But the artifact ended up wrong. The voice side has no way to stop a handoff once it is in flight.
   **This is the clearest place for OpenTeam to beat the reference client.** A voice wake keyed `voice:<callId>:<toolCallId>` can
   be cancelled or amended before its run commits a side effect.

2. **Typed input during a call reaches the voice session only some of the time, and the gap invites a guess.**
   Typed messages arrive on the wire as `async_update` with topic `user_message`. Across 4 runs of
   `modality-typed-and-spoken`, the first typed message:
   - **reached voice 2 of 4 times.** Both times, the voice layer had first sent a `send_task` asking the main agent to
     "watch the chat" for it. The reference client then read the message back unprompted.
   - **never reached voice in the other 2.** The voice layer had only said "watching for it", with no task. The main
     agent answered in chat ("Got it, the gate code is …"), and the voice layer had to look the message up:
     - in one run it used `search_conversations` (`scope: "this-chat"`, `if_missing: "send-task"`) and answered with
       an unrelated value from earlier test content;
     - in the other it used `send_task` and answered correctly about 5 s later.

   So the pattern is: an idle main agent picks up a typed message itself, and that message doesn't go to voice. This
   is inferred from 4 runs, not confirmed in code. Later typed requests to post something were handled correctly
   every time. Both layers saw them, and the main agent deduplicated: "[the user] typed the same request a moment ago,
   so I posted it once". pass@1 is 2/4.

3. **Talk-over comes from announcements and pauses, not from interrupting a finished turn.** All 4 talk-overs were
   either an async result announced while the caller was starting a question, or a reply begun inside a 1.8 s
   mid-sentence pause. In both cases the reference client yielded once the caller kept talking.

4. **Long calls are stable.** Over 71 turns and 15.5 minutes:
   - no latency drift: p50 stayed 0.79–0.89 s;
   - no growth in reply length;
   - no confusion between three staggered codes;
   - no check-ins and no hang-ups during silences of 45–75 s.

   For the long-call scenarios, the bar for OpenTeam is matching the reference client, not beating it.

5. **ASR of synthetic speech is the main source of noise.**
   - "ember" was heard as "number", "basil" as "basal", "quartz" as "courts".
   - Digits come back as numerals, and the main agent sometimes drops the space: "kangaroo739".

   The nonce pool now uses hard-to-mishear words. Each transcript prints how the product heard each caller turn.

6. **Context carries over between calls.**
   - Greetings refer to earlier test calls ("round seven, or did the clock reset?") and to their results ("velvet five
     forty-four went through before you headed out").
   - One answer used a family member's name the caller never said in that call, which must have come from saved
     memory or recent conversation.

   Fresh values per run keep scoring honest. For OpenTeam, consider whether old calls should color a new greeting.

7. **The post-call journal posts a recap message.** After most calls with work in them, a chat post followed within
   5–30 s ("I posted only 'dinosaur819' in the chat. 'kangaroo128' never went up."). That is the "The call ended"
   wake from the technical notes. Checks that count posts use `whole: true` so the recaps aren't counted as posts.

## Not yet measured

- Judge checks, including the `no-decay` rubric on the long call. Run `bun src/run.ts --rescore <dir>` once
  credentials are available.
- pass^3 (`--repeat 3`). Each repeat of the full suite takes about 65 minutes of calls.
- A true 20-minute call. The marathon took 15.5 minutes because the reference client's filler answers ran shorter than planned. More
  filler turns would stretch it.
