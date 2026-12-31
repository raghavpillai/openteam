# Evidence for native memory behavior

Grok Bot for macOS 1.15.1, December 29, 2026. All experiments used the built-in interface. The ranking fixtures contain fictional data. This report omits account identifiers, personal profile text, private transcripts and unneeded details of the user's other bots.

## How strong is each observation?

- The desktop app exposed chat replies and some client-side message definitions. The [inventory](client-1.15.1.json) records names and fields extracted from the installed application package. Run the command below to check for version drift.
- In the lab, the operator supplied facts and queries, then compared the replies with predictions. For the first 143 cases, a second pass checked transcription against 152 result lines in the desktop client's locally persisted lab replies, including repeats. It found no conflicts. Further fixtures were parsed from the displayed answers. A repeated copy of a reply is no independent confirmation of the underlying tool result.
- For shared memory, the second bot had to give a value absent from its test prompt. A separate recheck from the writer and changes in aggregate counts gave stronger evidence than an answer of “saved” or “forgotten” alone.
- Claims about which data was loaded into context, what happened on the hosted computer, and what a history tool returned are bot reports. We had no raw server execution logs, search scores, scheduler configuration, model inputs, database access or guarantees about permanent erasure.

## Dreaming

**Grok Bot recognizes a dream run type and attributes learned facts to dreams.** There is substantial evidence of a built-in feature. Whether that feature is currently running for a particular bot remains unresolved.

| Check | Observation | Interpretation |
| --- | --- | --- |
| Look up an ordinary run and paginate | In one Dec 1–29 sample the lab returned 18 turns, including 17 completed and one waiting, with nonoverlapping pages of three. It classified 16 starts as typed and two as automatic. | The interface can return real turn records. An automatic start alone does not establish a dream. |
| Use the same time bounds with different kinds | The lab accepted `dream` and returned zero. It rejected `marigold` and named `routine`, `helper`, `turn` and `dream`. Trigger was a separate filter. One bot initially denied having this capability, then ran the explicit comparison. | Strong evidence for a distinct kind. Searching for the word “dream” in messages would have produced false positives. |
| Check older coverage independently | One existing QA bot reported over 400 messages for Dec 14–28, yet zero ordinary runs for those dates. Two additional QA bots reported Dec 14 and Dec 7 messages, respectively, without corresponding older turns. | The reported 30-day scope did not yield full historical coverage. Empty results cannot establish inactivity. |
| Inspect provenance without revealing contents | Two bots reported the same shared profile of 20 facts. Twelve had the label “saved by a dream”. One was dated Sep 30, one Oct 19 and ten Dec 8. The other eight were unlabeled. | This is one shared sample. Learned dates do not establish run dates, originating bot, cadence, model or current enablement. |
| Separate ordinary automatic learning | The bot reported four saves inside the Quenby turn. The lab's bot-only facts showed no dream label in the corresponding check. | A fact saved without an explicit request can still be a foreground save. |
| Ask for an immediate native run | No on-demand action was available. The reported log covers reviews of the main chat and can skip nights without new material. | No dated successful execution was observed. A review that changes nothing may or may not produce a record. |

The [support explanation of conversion](https://forum.cursor.com/t/grok-bot-let-bots-and-owners-edit-or-delete-every-memory-fact-profile-and-journal-facts-are-read-only/178938/6) describes an overnight migration from old profile and journal facts after a chat. A [follow-up](https://forum.cursor.com/t/grok-bot-let-bots-and-owners-edit-or-delete-every-memory-fact-profile-and-journal-facts-are-read-only/178938/15) describes processing a limited number of the newest facts first. Neither identifies the migration as a dream.

To verify execution, require an actual dated dream entry for the bot in question. To establish the effect, record before and after facts linked to that entry, check foreground saves and other writers, and include a no-change control. Timing, inactivity thresholds, inputs from groups, extraction prompt, model, merging, deletion and interaction with corrections remain unknown. No overnight test or scheduled task was started.

**OpenTeam at `3c6d3088`** has [post-turn memory review and recovery](https://github.com/raghavpillai/openteam/blob/3c6d308880db19fd43c1b725f979b38ac44e4a89/apps/worker/src/worker.ts#L2392) and [revision and lease checks](https://github.com/raghavpillai/openteam/blob/3c6d308880db19fd43c1b725f979b38ac44e4a89/packages/messaging/src/agent-data.ts#L3398). Its [version note](https://github.com/raghavpillai/openteam/blob/3c6d308880db19fd43c1b725f979b38ac44e4a89/apps/landing/content/blog/ai-agent-memory.md#L15) explicitly records the removal of the older dreaming feature. A legacy environment flag in an old release fixture is insufficient evidence of a live scheduler.

## Which bots can read and forget a shared fact?

Grok's [overview](https://docs.grok.com/grok-bot/how-grok-bot-works) describes a shared user profile and bot-specific rules and logs. Its [memory guide](https://docs.grok.com/grok-bot/bots#what-a-bot-remembers) also covers access to private context in groups. It directs owners to the original writer for complete removal. The following two same-owner trials produced a broader **visible removal** result.

1. In a direct chat, B first searched for a new key and reported zero matches among 20 shared and 14 local facts. A saved one synthetic `user_profile` record in its own DM. B was given the key alone. It reproduced the exact withheld value and reported one match among 21 profile facts and zero among 14 local facts. At the owner's request, B forgot the record. A rechecked the key, returned no match and counted 20 shared facts.
2. Reverse the roles with a new key and value. A reported zero matches among 20 shared and 36 local facts. B saved the temporary fact in a DM. A was given only the key in a room with the same owner and both test bots. A reproduced the exact value, with one match among 21 profile facts and none among 36 local facts. A removed it from the room at the owner's request. B then checked privately, found neither key and counted 20 profile facts.

Both synthetic shared records were removed from visible recall. The messages may remain in history. No test involved a second human, another account, an enterprise team or permanent storage verification. The transport of a value could involve preloaded context. The experiment establishes what the second bot could retrieve and what disappeared after its action.

[Grok’s documentation](https://docs.grok.com/grok-bot/bots#what-a-bot-remembers) separately describes automatic sharing of personal facts such as the owner’s name and time zone. The [deletion section](https://docs.grok.com/grok-bot/bots#delete-a-bot) says deleting a bot removes the shared facts it saved and hiding it preserves its memory. These are documented behaviors. The two trials above tested deletion of individual facts, not deletion of a bot.

The original OpenTeam implementation used a [writer-specific namespace](https://github.com/raghavpillai/openteam/blob/3c6d308880db19fd43c1b725f979b38ac44e4a89/packages/messaging/src/agent-data.ts#L618), [deleted within the namespace](https://github.com/raghavpillai/openteam/blob/3c6d308880db19fd43c1b725f979b38ac44e4a89/packages/messaging/src/agent-data.ts#L2376) and [excluded shared user facts in shared conversations](https://github.com/raghavpillai/openteam/blob/3c6d308880db19fd43c1b725f979b38ac44e4a89/packages/messaging/src/agent-data.ts#L2845). The implementation now supports removing a shared user_profile fact by exact text and id during a typed owner turn in a direct chat. It retains the restriction in rooms because the lab did not establish multi-human authorization.

## Desktop client and hosted computer

```sh
python3 evals/memory/client_inventory.py '/Applications/Grok Bot.app' | diff -u evals/memory/client-1.15.1.json -
```

The script reads the bundle version and three packaged JavaScript files from the installed desktop application. It requires no account, network or client cache. A missing match can mean that the bundle layout or descriptor encoding changed. The snapshot covers ten client message definitions and two enums.

| Client observation | What it establishes |
| --- | --- |
| Fact and learned-entry messages have `fact_id`, `text`, `learned_at_ms`. | A record identifier can exist even when personal memory search does not display it. |
| Team context carries a memory version, generation time, summary prose and summary model. Its response has a staleness flag, skills, learned entries and count. | The client can distinguish a generated summary from individual learned entries. This does not tell us how often it regenerates. |
| Review changes have an action, text and memory type. A folder change also carries metadata JSON and path. Review items link actors, timestamps and a turn. | The client can represent write and forget proposals with pending, approved and rejected states. This is a team interface. It does not show the implementation of personal memory. |
| Connection policy includes sharing and held-back flags. Promotion returns created, already present and kept-private counts. | There are distinct controls for sharing and promoting records. No cross-account test was performed. |
| The coordinator and local execution runtime contain `RecallMemory`, `UpdateMemory` and `ReadAgentActivity`. The coordinator also contains `agents-bot-memory-facts`. | There is client integration for these operations. Separate inspection found handlers refreshing team context and shared memories for a bot. This does not prove a refresh of the model's prompt. |

The three checked bundles lacked the literal strings `kind:dream`, `saved by a dream` and `/bot/workstream/`. This says little about server behavior. The bot reported that it opened four records at `/bot/workstream/zircon-ledger` in memory, while existence checks on the hosted computer found no such path, no `/bot/rules` and no `/me/profile`. Treat memory paths as logical keys. The check only tested those paths on that machine. It did not locate any backing store.

One bot said the shared profile was present at chat start, that changes to behavior rules appeared later and that other local facts required retrieval. This is weak evidence for prompt construction. In particular, a bot recalling a no-save code from another conversation is not proof that the code was in either the profile or the initial prompt.
