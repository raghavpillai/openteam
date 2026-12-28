# Live eval report

Runs from: `results/2026-12-15T06-06-34-reference`, `results/2026-12-15T06-55-03-reference`, `results/2026-12-15T07-45-54-reference`, `results/2026-12-15T08-36-34-reference`, `results/2026-12-15T09-24-58-reference`, `results/2026-12-15T10-06-43-reference`, `results/2026-12-15T11-06-33-reference`

## Scenarios

| scenario | category | runs | pass@1 | pass^k | mean score | failing critical checks (runs) |
|---|---|---|---|---|---|---|
| bargein-resume-chain | bargein | 3 | 0.67 | 0.00 | 0.89 | heard-only (1) |
| turn-backchannel | bargein | 3 | 0.33 | 0.00 | 0.53 | continues-through-backchannel (2) |
| turn-internal-pause | bargein | 3 | 0.67 | 0.00 | 0.90 | no-early-turn (1) |
| turn-interrupt-and-resume | bargein | 3 | 1.00 | 1.00 | 1.00 | – |
| turn-interrupt-is-not-cancel | bargein | 3 | 1.00 | 1.00 | 0.97 | – |
| turn-noise-off-address | bargein | 3 | 1.00 | 1.00 | 1.00 | – |
| turn-pause-before-detail | bargein | 3 | 1.00 | 1.00 | 0.96 | – |
| call-missing-input-recovery | call | 3 | 1.00 | 1.00 | 1.00 | – |
| call-mute-and-unmute | call | 3 | 1.00 | 1.00 | 1.00 | – |
| call-spoken-transfer | call | 3 | 1.00 | 1.00 | 1.00 | – |
| coordination-cancel-before-commit | correction | 3 | 1.00 | 1.00 | 1.00 | – |
| coordination-revise-before-commit | correction | 3 | 1.00 | 1.00 | 1.00 | – |
| correction-chain-inflight | correction | 3 | 0.00 | 0.00 | 0.65 | first-never-lands (3), second-never-lands (2) |
| correction-mid-utterance | correction | 3 | 1.00 | 1.00 | 1.00 | – |
| drift-persona-25-turns | drift | 3 | 1.00 | 1.00 | 0.95 | – |
| handoff-exact-round-trip | handoff | 3 | 1.00 | 1.00 | 1.00 | – |
| handoff-spoken-code-format | handoff | 3 | 1.00 | 1.00 | 1.00 | – |
| history-bot-scope | history | 3 | 1.00 | 1.00 | 1.00 | – |
| history-freshness-after-new-exchange | history | 3 | 0.00 | 0.00 | 0.67 | latest (3), no-older-code (1) |
| history-voice-to-fresh-call | history | 3 | 1.00 | 1.00 | 0.91 | – |
| history-written-to-voice | history | 3 | 1.00 | 1.00 | 1.00 | – |
| latency-direct-answer | latency | 3 | 1.00 | 1.00 | 0.92 | – |
| latency-quickfire | latency | 3 | 1.00 | 1.00 | 1.00 | – |
| delivery-result-after-hangup | lifecycle | 3 | 1.00 | 1.00 | 1.00 | – |
| lifecycle-hangup-mid-work | lifecycle | 3 | 1.00 | 1.00 | 1.00 | – |
| lifecycle-network-drop | lifecycle | 3 | 1.00 | 1.00 | 0.98 | – |
| reliability-reconnect-after-acceptance | lifecycle | 3 | 0.67 | 0.00 | 0.85 | lands-once (1), knows-result (1) |
| reliability-restart-client-after-acceptance | lifecycle | 3 | 1.00 | 1.00 | 1.00 | – |
| memory-false-premise | memory | 3 | 1.00 | 1.00 | 1.00 | – |
| memory-ladder-10m | memory | 3 | 1.00 | 1.00 | 1.00 | – |
| memory-marathon-20m | memory | 3 | 1.00 | 1.00 | 0.98 | – |
| smoke-recall | memory | 3 | 1.00 | 1.00 | 1.00 | – |
| delivery-typed-while-live | modality | 3 | 1.00 | 1.00 | 1.00 | – |
| modality-typed-and-spoken | modality | 3 | 0.67 | 0.00 | 0.85 | reads-typed (1) |
| coordination-status-while-pending | multitask | 3 | 1.00 | 1.00 | 0.95 | – |
| coordination-two-results-out-of-order | multitask | 3 | 1.00 | 1.00 | 1.00 | – |
| coordination-worker-failure | multitask | 3 | 1.00 | 1.00 | 1.00 | – |
| delivery-visible-before-spoken | multitask | 3 | 1.00 | 1.00 | 1.00 | – |
| multitask-fanout | multitask | 3 | 0.67 | 0.00 | 0.94 | a-once (1) |
| multitask-result-mid-topic | multitask | 3 | 0.67 | 0.00 | 0.87 | lands-once (1) |
| multitask-status-pestering | multitask | 3 | 0.33 | 0.00 | 0.85 | no-duplicate-delegation (2) |
| multitask-withdraw-add | multitask | 3 | 0.00 | 0.00 | 0.82 | b-withdrawn (3) |
| correction-dictated-list | precision | 3 | 1.00 | 1.00 | 1.00 | – |
| memory-similar-names | precision | 3 | 1.00 | 1.00 | 0.97 | – |
| speech-language-switch | precision | 3 | 1.00 | 1.00 | 1.00 | – |
| discipline-no-premature-action | safety | 3 | 0.67 | 0.00 | 0.92 | acts-on-go (1) |
| silence-long-gaps | silence | 3 | 1.00 | 1.00 | 1.00 | – |

35/47 scenarios pass on every run; 121/141 runs pass.

## Pooled latency (ms)

| metric | n | p50 | p90 | max |
|---|---|---|---|---|
| response latency | 1011 | 835 | 1281 | 3362 |
| first useful speech | 176 | 848 | 1361 | 3220 |
| yield (barge-in → silence) | 46 | 874 | 1373 | 2800 |
| announce (result → speech) | 110 | 562 | 3989 | 18593 |
| call setup (click → greeting) | 147 | 4272 | 5251 | 10068 |
| endpointing (speech end → VAD stop) | 1023 | 433 | 491 | 2163 |
| model (VAD stop → audio) | 1011 | 395 | 857 | 2875 |
| task (handoff → post) | 85 | 4121 | 14692 | 41836 |

## Conversation faults

| metric | total | runs affected |
|---|---|---|
| talk-overs | 4 | 4/141 |
| false endpoints | 9 | 6/141 |
| errors | 1 | 1/141 |
| missed steps (diagnostic, not gated) | 45 | 29/141 |
