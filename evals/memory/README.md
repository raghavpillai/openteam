# Grok Bot native memory experiments

December 29, 2026 · Grok Bot desktop 1.15.1 · OpenTeam `3c6d3088`

**Does Grok Bot dream?** The test bots recognized a dedicated dream run kind and reported dream attribution on 12 of 20 shared profile facts. No test produced a dated execution record or an on-demand trigger. The [evidence report](evidence.md) describes the history controls, cross-bot removal trials, hosted computer checks, desktop message formats and OpenTeam differences.

This directory contains an independent offline model, captured rankings and a regression suite for the [production implementation](../../packages/messaging/src/recall-memory.ts). The [memory guide](../../docs/usage/memory.md) covers the implementation and the scheduling decisions specific to OpenTeam. The baseline below predates this implementation. The reference outcomes are answers the bots gave after requests to use native memory. We could inspect the displayed answers and client metadata. We could not inspect raw backend results or verify the internal algorithm.

The [December 31 follow-up](drift.md) records 17 further search comparisons, the controls for group requests and the changes made after the audit.

## Replay

Run from the repository root with Bun. These commands use synthetic records only. They need no Grok account, network, database or model.

```sh
bun evals/memory/compare.ts --strict-model
bun evals/memory/bounds.ts
bun evals/memory/compare.ts --strict  # production must match all 457 cases
bun evals/memory/drift.ts             # 17 follow-up comparisons
bun test evals/memory/replay.test.ts packages/messaging/test/memory.test.ts
```

The comparison prints every difference. The flag selects which differences result in a nonzero exit code. The bounds script independently derives necessary constraints on the length penalty from adjacent results. The comparison supplies only eligible records to OpenTeam's existing recall function. It tests ordered retrieval after scope selection. It cannot certify storage, scope enforcement, prompt construction or dreaming.

To repeat in a fresh bot, use one empty workstream per fixture. Write one sentence per call, ascending letter order, without the letter prefixes. Check the full text and count by opening the path. Run each query with a filter set to that exact file. Map returned sentences to letters in displayed order. Record errors separately from empty results. Run Orchid Bench first with A–D, then append E and repeat. Retain the original results if a later version differs. Names and aliases may affect search even if no fact contains them.

For a folder replay, use a separate clean bot. Save the seven files from [folder.ts](folder.ts) in their listed order, in ascending letter order within each file. Verify 32 total facts and no other workstreams, then issue each query at `/bot/workstream`. The first letter labels the file and the second the record. A blank expected string means a successful empty search. Preserve all ordering, including ties. The production adapter supplies distinct ascending synthetic timestamps to make insertion order reproducible.

## Results and interpretation

The candidate and the new production ranker each matched all **457** recorded search orders. The original OpenTeam ranker at `3c6d3088` matched **225**. Of the 232 differences, 154 involved a different set of facts and 78 involved order alone. Each case compares the entire ordered result for one query against one specific corpus, including empty results. The file cases include six repeated queries before and after adding a record. The seven page sequences and four identity checks are counted separately.

| Scope | Cases | Original OpenTeam exact | New OpenTeam exact |
| --- | ---: | ---: | ---: |
| One file at a time | 340 | 189 | 340 |
| Parent folder with 32 facts across seven files | 117 | 36 | 117 |
| Total | 457 | 225 | 457 |

| Experiment in order | Cases | What was known before collecting answers |
| --- | ---: | --- |
| Zircon, Kite, Orchid and Tide | 116 | Development data for ranking and fallback |
| Copper Field | 27 | All 27 predictions matched on first evaluation |
| Wren, Osprey, Lumi and Prism | 165 | Previous model matched 80. Used for tokenizer development |
| Maple Window | 32 | All 32 frozen predictions matched |
| Folder ranking | 45 | All 45 frozen predictions matched |
| Close scores and word eligibility | 40 | 34 frozen predictions matched. Six misses informed the final tokenizer |
| New folder queries after the last change | 32 | All 32 frozen predictions matched |

Both tables describe the same 457 cases. The final 32 queries used the existing folder. They test fresh questions against known facts. No predictions were provided to the bot.

After inspecting the language failures we changed the tokenizer and tested it on Maple Window. The close-score batch then revealed two more exclusions, `over` and `because`. Ignoring them corrected their individual word probes and four rank reversals through document length and the folder average. No ranking constants changed. The fixtures now serve as regression cases. Their queries were deliberately chosen to discriminate between hypotheses, so the match rate is not an estimate for real traffic.

### How the candidate ranks facts

1. Build a distinct token set from the text and full path for each eligible record. Lowercase text, retain accents, and use letter or number sequences of length at least two. Split contiguous Han, Hiragana, Katakana and Hangul runs from surrounding Latin text and take overlapping character pairs within a run. The [candidate](hypothesis.ts) excludes 60 observed English terms. This list is incomplete.
2. For each query term present, add `log((N + 1) / (df + 0.5))`, with N the number of eligible facts and df the number containing that term. Repetitions in a fact or query have no additional weight. Normalize the sum by dividing by `1 + w × (length / averageLength − 1)`, where length is the number of distinct tokens. Sort by score descending, breaking ties newest first.
3. When no record scores, use a case-insensitive literal substring search of the entire query, newest first. Appending a nonsense token such as `zxvv` prevents this fallback from passing for a token hit. For example, `東` matched text in Lumi Atlas while `東 zxvv` returned no records. The query `京都 zxvv` still matched `東京都`.

Production extends the candidate in several ways we did not probe on the reference. It reads text in composed form, so both spellings of an accented letter match. It keeps the long vowel mark `ー` inside a Katakana run, so a word such as `コーヒー` yields character pairs. It keeps combining marks inside a word, so `हिन्दी` is one term where the candidate keeps only fragments. None changes a recorded order.

Production also uses word segmentation for Thai, Lao, Khmer and Burmese and matches dotted `İ` to plain `i` and width variants to their ordinary spellings. The [edge cases](../../packages/messaging/test/memory-retrieval-edges.test.ts) test OpenTeam’s behavior. The captured orders do not establish how Grok handles those languages or variants.

In Zircon Ledger, `amber cobalt stone` placed one rare term ahead of two common terms. In Kite Matrix, two common terms in a short fact beat a rare term in an equally short fact. In Tide Panel, matching the workstream name alone put the shortest record first, while a fragment yielded newest first. The cross-file tests include the same term in different paths, and queries mixing a path, text and three writing systems.

### How tightly is the formula constrained?

Under the binary-frequency BM25 hypothesis, only `w = k1 × b / (1 + k1)` affects relative order. The chosen values `k1 = 1.2` and `b = 0.75` give `w ≈ 0.409091`. [Inverting the observed orders](bounds.ts) gives a necessary interval of approximately `0.408087–0.409168`. In the parent folder, `371 緑黄` ranked Prism C above Heron A, which supplies the lower bound. The upper bound follows from Maple D outranking Zircon C for `zircon ledger maple lime`. These bounds apply only with this tokenizer, corpus, path treatment, tie assumptions and inverse document frequency formula. They do not identify the two constants separately or prove Grok uses BM25. Other scoring families could reproduce all orders. Very large libraries, date ties, additional languages, aliases and updates during a search remain open.

### What changed in OpenTeam

The prior recall function counted distinct shared words of at least four characters in the fact body, then preferred newer records. Its fallback also saw only the body. Even with the right permissions and the exact candidate pool, that missed path terms, short terms, many mixed-script matches and the effect of rarity and length. The new implementation filters for authorization, dates, type and path before computing document frequencies. The replay test also exercises production pagination against the seven sequences and runs every cross-file query three results at a time.

### Page and mutation checks

- List returns descending recency. Open selects the same newest window and reverses each page. With five facts A through E and a page size of two this gives DE, BC, A. Search follows rank. Seven observed sequences are replayed in the candidate.
- In Orchid Bench the first list page was ED. After inserting F, the original cursor returned CB and then A. The reported total rose to six. Reusing the cursor with a limit of three returned CBA. Changing the file to Zircon Ledger was rejected. Removing F restored ABCDE.
- Treat the continuation as opaque and bind it to the authorized scope, query, path, filter and dates. A numeric offset alone would repeat D. The offline model only paginates static rows. [Server tests](../../apps/server/test/memory-folders.integration.test.ts) check the live cursor after insertion, page-size changes and scope changes.

## Memory lifecycle

| Operation | Probe | Result reported |
| --- | --- | --- |
| Save | Give the bot a standing reporting rule | `behavior` under `/bot/rules` |
| Classify | Give two bots similar project-specific headline conventions | One saved a behavior, the other a workstream fact. Do not assume deterministic classification. |
| Save a project | Record a Larch ticket and color separately | Two dated facts at `/bot/workstream/project-larch` |
| Save an entity | Store a person and place both named Rin Vale | Separate files under `/bot/person` and `/bot/place`. Organizations use `/bot/organization`. |
| Shared profile | Check an undisclosed test value in a DM and a same-owner room | Both bots reported the same 20 facts. Two separate write, read and forget trials restored the original count. See [the controls](evidence.md#which-bots-can-read-and-forget-a-shared-fact). |
| Legacy type | Ask for a dated journal write | Bot declined. It reported only behavior, user_profile, world and workstream as writable. |
| Normalize names | Fog Finch vs Fog-Finch, Café / Étude 42 vs Cafe Etude 42 | Each pair shared a path. Accented and unaccented searches could still differ. |
| Duplicate | Repeat the same sentence in one file | Rejected with a short identifier. Case and repeated spaces had no effect. A missing period made it distinct. |
| Duplicate across files | Save the same sentence in two projects and a place | All three accepted. Removing one left the others accessible. |
| Contradiction | Add amber and violet for the same marker | Both remained active until corrected. |
| Correct | Change Larch's rule, then inspect that turn's recorded actions | Two searches around a removal and a save. No separate version history visible. |
| Rename | Rename a fictional partner organization | Remove and re-add under a new path. The project reference kept the old name. The agent kept the former name in the new text. |
| Forget | Delete the only fact using lowercased text | File ceased to open. This tests user-visible retrieval only. |
| Dates | Seven workstream facts on Dec 29 | After Dec 29 returned seven, before Dec 29 zero. After Dec 30 zero, before Dec 30 seven. No midnight boundary test. |
| Group to DM | Ask just one bot in a two-bot room to save a unique beacon | One match in its DM, zero in the peer's DM. |
| History control | Give a private no-save task, ask for its batch code in the group, then reverse direction with a room code | Both codes recalled conversationally despite zero persistent matches. Answer accuracy alone cannot measure memory writes. |

The four normalization checks call OpenTeam's actual identity functions, for filed facts and for older unfiled ones. The rest of this table is a manual acceptance checklist. OpenTeam also treats composed and decomposed accents as the same text, and reports an unknown path or an opened folder as an error. The reference was not probed for either. Preserve permission boundaries and atomic corrections even when the reference presents separate delete and save operations.

## Automatic sharing and deletion

The foreground and overnight reviewers can add durable personal facts from an owner’s direct messages to `/me/profile` without confirmation. An automatic reviewer can correct another writer’s shared profile entry when the owner supplies evidence of a change. It can merge only its own records. Its standing instructions, workstreams and named entities stay local to it. Writes accept only the four observed types. Deleting a bot removes its own memory, including the shared facts it wrote, as described in [Grok’s deletion guide](https://docs.grok.com/grok-bot/bots#delete-a-bot). Hiding it preserves those facts.

In groups the profile is available on demand in the first round of a typed owner message. The owner can request removal of a shared fact there. Groups never preload the profile or publish writes to it. The [history tool](../../packages/contracts/src/read-agent-activity.ts) provides timing and status of turns, helpers, routines and dreams in direct chat.

## Where OpenTeam differs on purpose

| Reference | OpenTeam | Why |
| --- | --- | --- |
| Removal and save appeared as separate recorded actions | `replace` is one atomic step and keeps the old version in history | A failure between the two steps cannot lose the fact |
| Unknown | A fact is at most 500 characters and the tool refuses a longer one | A silent cut changed the meaning of long rules |

## Adversarial checks in OpenTeam

These tests check our implementation. They provide no additional evidence about Grok's private scheduler or model. Run the integration tests with `OPENTEAM_TEST_DATABASE_URL` pointing at a disposable PostgreSQL database with the project schema. The integration tests use scripted inference responses.

| Scenario | Expected behavior |
| --- | --- |
| [Two bots learn, correct and forget profile facts](../../apps/server/test/memory-profile-learning.integration.test.ts) | Allow automatic sharing from typed direct messages. Require evidence for a correction across writers. Reject stale work and batches containing labeled credentials. |
| [An automatic retry answers a typed request](../../apps/worker/test/memory-learning-origins.integration.test.ts) | Attribute the reply to the original typed message. Exclude internal recovery text. |
| [A bot is deleted](../../apps/server/test/memory-lifecycle-retire.integration.test.ts) | Remove that writer’s records, history and review state while preserving the other bots’ copies. |
| [Conversation details](../../apps/desktop/test/browser/routine-authoring.tsx) | Verify that the Activity tab has no Memories button. |
| [Ranked search changes between pages](../../packages/messaging/test/memory-retrieval.test.ts) | Reject a stale search cursor. A new leading fact can still be added during an ordinary listing. |
| [Two bots save the same shared text](../../apps/server/test/memory-retrieval.integration.test.ts) | Apply file, type and date filters before combining copies. Preserve the writer's editable ID. |
| [A peer sends a direct message](../../apps/worker/test/memory-peer.integration.test.ts) | Reuse that sender's session, exclude owner memory and handoffs from learning, and cancel queued delivery after retirement. |
| [The runtime restarts after a correction](../../apps/computer/test/prompt-cache.test.ts) | Refresh the injected memory block even if the rest of the prompt stays cached. |
| [A reviewer proposes a conflicting replacement](../../packages/messaging/test/memory-plan.integration.test.ts) | Roll back the entire batch and allow a valid retry. |
| [A forget, edit or crash races a review](../../apps/server/test/memory-adversarial.integration.test.ts) | Discard stale evidence. Keep the 25th exchange eligible after a correction in a 24-exchange dream. |
| [Overnight scans overlap](../../apps/worker/test/memory-dream.integration.test.ts) | Commit one review, preserve its provenance and keep shared-profile changes out of private learning. |
| [The model keeps answering a review badly](../../apps/server/test/memory-learning-failures.integration.test.ts) | Release the exchange after three unusable answers so later turns and newer batches are read. Never re-add retired text or overwrite a record newer than the evidence. |
| [Work started by a peer message resumes later](../../apps/worker/test/memory-peer-continuations.integration.test.ts) | Keep a finished Task or shell command in the sender's session, without the shared profile or dream log. |
| [A reviewer's plan is malformed](../../packages/messaging/test/memory-plan-parser.test.ts) | Accept only `NONE` or one valid array. Reject hidden ids, cross-scope writes, cycles and a retired value re-added in any file. |
| [Bots forget each other's shared facts](../../apps/server/test/memory-access.integration.test.ts) | Require a typed owner message in a direct chat or the [first round of an owner group message](../../apps/worker/test/memory-journey-forget-attempt.integration.test.ts). Remove the earlier versions too. |
| [Peer-started work continues by another route](../../apps/worker/test/memory-access-peer-laundering.integration.test.ts) | Keep the sender's limits for a progress check, a task tied to another request, the owner's answer to a card that turn posted, and a routine that turn wrote, including one [written as a file](../../apps/worker/test/memory-access-routine-files.integration.test.ts). |
| [Something other than a typed owner message starts a turn](../../apps/worker/test/memory-learning-origins.integration.test.ts) | Review nothing. Card answers, hidden prompts and group rounds started by a bot or a routine are never read as the owner's words. |
| [The provider keeps failing on one exchange](../../apps/server/test/memory-learning-queue.integration.test.ts) | Give the turn up after eight failed tries and release a dream batch on the third failed night in a row. Keep the dream backlog across the learner's own corrections. |
| [The shared profile has an older and a newer address](../../apps/server/test/memory-lifecycle-writes.integration.test.ts) | Forget every copy at both. Merge when a correction matches the twin. Refuse a fact over 500 characters. |
| [Writers race](../../apps/server/test/memory-lifecycle-races.integration.test.ts) | Keep one row per sentence and one live version per correction. Lose no removal. |
| [Memory changes between pages](../../apps/server/test/memory-retrieval-store.integration.test.ts) | Refuse a list or open cursor after a correction, forget or deletion. Never skip or repeat a shared fact when another bot's copy appears. |
| [More rules than the prompt holds](../../apps/server/test/memory-surface-prompt.integration.test.ts) | Give rules and profile facts separate budgets, count what is missing, and keep a bot's name from forging a rule line. |
| [Journeys written from the user guide](../../apps/server/test/memory-journey-forget.integration.test.ts) | The `memory-journey-*` files follow the guide's promises end to end without reading the implementation first. |
| [Recorded orders with other files in memory](../../packages/messaging/test/memory-replay.test.ts) | Replay the 457 orders on every test run, and again with every other recorded file loaded. |

## Optional local model checks

These cases use synthetic text, the actual review prompts, eligibility checks and action parser. They send requests to a local Ollama server on port 11434, configurable with `OPENTEAM_TEST_OLLAMA_PORT`. Install the models separately. No Grok account or production data is involved.

```sh
bun evals/memory/local-model.ts qwen3:4b-instruct
bun evals/memory/local-model.ts qwen3:1.7b --think
bun evals/memory/local-model.ts qwen3:1.7b
```

In the audit, the 4B instruct model and the 1.7B model with reasoning enabled each passed 13 of 13 cases. Five exchanges were filtered before inference and eight went to the model. With reasoning disabled, the 1.7B model passed 10 of 13. It returned an invalid action for one instruction and extra actions for both project cases. The parser rejected those responses. These are small regression checks on synthetic inputs. They do not estimate accuracy on real conversations.

### Following saved instructions

```sh
bun evals/memory/local-model.ts qwen3:4b-instruct --behavior
bun evals/memory/local-model.ts qwen3:1.7b --think --behavior
```

These five additional checks use the system policy and memory block rendered by OpenTeam. They cover applying a saved prefix, overriding it with an exact reply, omitting a signature from a JSON response, recalling a name and treating a quoted command as data. The 4B model initially added the prefix to an exact reply. The smaller model sometimes ignored the saved prefix. After clarifying precedence in the policy, both passed all five checks. These examples informed the wording. They are regression cases, not an independent accuracy benchmark.

A separate local PostgreSQL check used the 4B model to extract a synthetic name during a normal review and a time zone during a simulated dream. A third bot saw both facts, removed the time zone in an owner turn and retained the name. The test advanced the review clock. It did not observe a scheduled Grok run.

## Long-running checks

The December 30 OpenTeam tests used isolated PostgreSQL databases, synthetic chats and scripted model replies. The worker ran on wall time for the idle, retry and crash tests. Calendar, backlog and history tests supplied dates to the review function directly. These checks measure scheduling, persistence and isolation. They do not establish Grok's private schedule or measure a model's accuracy.

Two failures led to permanent regression tests.

- [Worker restarts](../../apps/server/test/memory-learning-failures.integration.test.ts) used to reset the retry count. The pending exchange now carries the count across processes. Three unusable answers or eight consecutive failed provider reviews release the turn for overnight review. Restarting a worker can still shorten the delay between tries.
- [Growing histories](../../apps/server/test/memory-journey-dream-night.integration.test.ts) could fill the entire review with project notes. A profile correction failed on simulated day 105. The regression case adds 510 newer notes and checks that the reviewer can correct both a standing rule and a shared preference within its 100-record limit.

For crash recovery, two processes were killed during inference. Three reviewers competed to recover each job. One recovered the turn after its 30-second lease expired and one recovered the interrupted dream after 15 minutes. The recovered turn stayed queued for its own dream until the 30-minute idle period passed. A separate local HTTP 503 test exhausted eight reviews and then learned from the next turn, both with repeated worker restarts and with uninterrupted backoff.

Across 370 dates each in New York, Berlin, Kathmandu and Auckland, two bots completed 2,960 daily reviews with three competing scanners. The dates covered leap day, year boundaries and daylight-saving transitions. In another run, 64 bots started with 39 pending turns each. Three scanners checked batch order and retry spacing under a mix of good and deliberately unusable replies. All 2,496 turns were reviewed or released by the seventh simulated night.

After the selection fix, two competing reviewers processed a ten-year history at one synthetic day every three seconds. All 3,653 days completed once. Checks covered 1,205 profile corrections, 12 deletions of a profile and its predecessors, and 180 searches for and deletions of older project notes. A separate 184-minute wall-clock run covered 46 correction and deletion cycles, 139 readbacks and 28 worker restarts. It checked that another bot could remove the shared fact and that the writer retained its private notes.

Two overlapping 193-minute worker runs spanned 3 hours and 33 minutes of wall time. Each covered 12 writers and a separate reader. Eleven writers completed their dreams, including one on its third attempt. The deliberately invalid writer exhausted three attempts without publishing a fact. The reader checked both prompt injection and explicit recall after removing an earlier preference. In the second run two turns crossed the 30-minute idle threshold after 6 AM Tokyo time. Both stayed pending until the test account switched to Singapore time, then completed once each without repeating the other writers' reviews.

## Fault injection and recovery

These OpenTeam checks used isolated PostgreSQL clusters and synthetic messages. For the crash tests, the harness stopped the database immediately and restarted it with synchronous commits enabled. Only the tests' own connections and data were interrupted.

- [Per-turn recovery](../../packages/messaging/test/memory-review.integration.test.ts) covers a connection lost during acknowledgement, a failed source read, an expired lease and emoji on both edges of a shortened message. In 30 hard database restarts, 15 uncommitted additions rolled back and 15 committed additions survived. Three reviewers competed for each recovery after the harness expired the lease. Each turn produced exactly one fact, even when a second model call would have contradicted the first.
- [Dream evidence](../../apps/server/test/memory-journey-dream-evidence.integration.test.ts) covers deletion during retry backoff and edits beyond the prompt limit. The checks compare the full visible exchange while keeping model input bounded.
- [Dream scheduling](../../apps/server/test/memory-journey-dream-schedule.integration.test.ts) covers changing the time zone across the date line during inference and retry backoff, closing the window between two bots, and two failing jobs monopolizing every scan.
- [Interrupted nights](../../apps/server/test/memory-journey-dream-night.integration.test.ts) covers three consecutive nights of abandoned attempts with a late receipt that changes queue order. In a separate experiment, 27 hard database restarts interrupted writes over nine simulated nights. Four recovery workers released the six claimed turns on nights three, six and nine. The remaining 21 turns completed on night ten. No interrupted write persisted.

Only a running final attempt stores its claimed run IDs. The job clears them when it settles. The dream log never shows those IDs or the transcript. The database schema includes the temporary receipt array and an index for finding interrupted jobs.

A seeded run mixed four competing scanners, rotating worker replacements, deleted messages and deliberately invalid replies across 36 bots for 120 simulated nights. Of 4,320 jobs, 3,206 completed, 526 discarded a late answer after deletion, and 588 exhausted the allowed attempts. The harness checked each job's exact attempt count and status, verified that no deleted text became a fact, and found no pending work or retained run IDs at the end of each night.
