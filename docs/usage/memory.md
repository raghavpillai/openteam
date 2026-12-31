# Memory

Bots remember useful context between tasks: your preferences, facts about your projects, and what happened in earlier work. Over time, this saves you from repeating yourself.

## How bots remember

As you work together, a bot notices facts worth keeping and saves them. You can also tell it directly:

> Remember that my weekly reports should lead with decisions, then blockers, then next steps. Keep each section brief.

Memory holds short facts, not a transcript. A fact is one statement of at most 500 characters. The bot is asked to split anything longer. After a turn, the bot reviews the message you typed and its reply for facts worth keeping. Only messages you type are reviewed this way. Card and form answers, routine runs, and group rounds started by another bot or a routine are not.

Learning from a completed turn resumes after a server restart. If a worker stops after saving facts, its replacement finishes the review without asking the model for a second answer. Later corrections and deletions take precedence over an interrupted review. If the model's answer to a turn's review is unusable three times, or the model provider fails eight tries in a row (about 45 minutes), the bot stops retrying that turn so later turns keep learning. Both retry counts survive worker restarts. An [overnight review](#overnight-reviews) can still read it. When an automatic retry answers an interrupted request, the reviewer can learn from your original message.

Both reviews can save your name, time zone and lasting personal preferences to the shared profile without asking. They skip explicit requests such as “do not remember this” and some recognizable credentials, such as a labeled password, before sending an exchange for review. These checks depend on wording. Keep secrets out of chat. The model can also misclassify a fact, so check with a bot if the distinction matters.

## Rules, projects and people

A bot keeps standing instructions in `/bot/rules`. Your current request takes priority over those defaults. It can look up a project, person, organization or place by name when a task needs that context. These are virtual memory paths. They do not refer to files on the computer. On desktop, open a bot’s conversation details and choose **Activity → Memories** to see each saved fact’s path and which facts came from a dream. It lists the bot's own memory. Shared profile facts are not shown there, so ask a bot for them.

> Remember for Project Green Finch that the print run uses recycled paper.

> Open the Green Finch project memory. Which decisions have we made?

> Show me what you learned about Green Finch since December 1.

Rules and profile facts are placed at the start of a conversation, newest first: up to about 4,000 characters of rules and, separately, 4,000 of profile facts. When more exist, the bot is told how many are missing and how to read them. Named files are retrieved on demand. Clearing a chat keeps its saved facts.

## Who can see a memory

| Memory | Holds | Available to |
| --- | --- | --- |
| Bot | The bot's role and what it has learned | That bot, in all its conversations |
| User | Facts about you | All your bots, in direct chats |

Facts about you learned in a direct chat go to `/me/profile` automatically. Instructions for one bot, project notes and details about named people, places and organizations stay with the bot that learned them. You can also ask a bot to save something explicitly.

> Remember for all bots: I'm in the Pacific time zone and prefer meetings after 10 AM.

Only your direct chats can use the shared profile at `/me/profile`. That includes routines and background work started from your direct chat. A routine you set up there can read and write the profile even when an email or a webhook triggers it. Group chats can't read or change your user memory, and a bot asked for `/me/profile` there is told it is unavailable. A bot's own memory is still available to it in groups, including what it learned in your direct chats. To keep something out of group chats, ask the bot to forget it.

Direct messages from other bots use a separate conversation for each sender. Those messages cannot access the shared profile or dream log. Work such a message starts keeps the same limits when it resumes later. This covers a finished background task or shell command, a progress check, your answer to a card that turn posted, and any routine that turn created or edited (until you edit the routine yourself). Delegated workers cannot call either memory tool.

A bot responding to another bot can read its own rules and work with its project and entity notes. It cannot change its standing rules or use transcript and activity tools to read your private history. A routine written from a group chat or changed outside a known turn, including by a detached job, runs with restricted access until you edit it from your direct chat. Editing a file by hand during a turn can attribute that edit to the running turn.

## Correct or remove a memory

Ask the bot what it remembers, then tell it what to change:

> What do you remember about my reporting preferences?

> Forget that I prefer PDF reports. I now want Markdown.

Corrections replace the old fact atomically. The previous version stays in memory history and is excluded from normal recall, the Memories panel, and future memory prompts. Corrections also refresh cached memory in ongoing conversations and take precedence over automatic learning already in progress. A correction stays in the same file. Ask for memory history when you want to know what was recorded before a change.

A bot can replace only its own copy of a shared fact. When another bot saved the fact you are correcting, the bot removes that copy (see below) and saves the corrected fact itself. If it cannot remove the other copy in that turn, it tells you the old one remains.

For tool integrations, call `RecallMemory` to get the active fact's id (use `editable id` when shown), then call `UpdateMemory` with `action: "replace"`, that `id`, the corrected `fact`, and its memory `type`. The id names the file, so a project or entity fact needs no `path` here. Without an id, give the `path`. Use `write` for additional facts, not corrections. Two unrelated writes do not automatically supersede one another. Writing a fact that is already recorded saves nothing and returns the existing fact's id. `RecallMemory` accepts `includeHistory: true` to include explicitly labeled superseded facts. An assistant can replace only facts in its own memory or its own shard of shared user memory. When a newer peer copy represents identical shared text, recall preserves that peer's date and provenance and also exposes the caller's own editable id.

`forget` permanently deletes matching facts, their historical copies and the earlier versions they replaced. Deleting a memory doesn't remove it from chat history, files, or connected services. Check those separately if the information appears there too. New memory tool receipts and state-change events omit the fact text. Automatic reviews log a failure category without including the model provider’s error message. Older logs and backups may still contain it.

When you ask a bot in a direct chat to forget a shared fact saved by another bot, it can remove that writer’s copy using its active id and exact text. This works only in a turn started by a message you typed there. A routine, a background task or another bot’s message cannot remove another bot’s copy. Other copies may remain. Ask the bot to check again after removal. This permission does not apply to another bot’s private records.

Deleting a bot removes its private memory, the shared facts it saved, earlier versions, queued reviews and dream log. Copies independently saved by other bots remain. Hiding a bot preserves its memory.

## Overnight reviews

A dream is a background review of recent direct chats. It can save a lasting decision that was missed during a turn, correct a fact or merge redundant records in the same file. It can add personal facts to your shared profile and revise the facts this bot saved there. It cannot edit another bot’s records, send messages or call tools. Ask the bot in a direct chat for the dates, outcomes and counts.

> Show me your recent dream reviews and what changed.

OpenTeam uses the configured inference model, which can incur usage charges. The worker checks once a minute between 2 and 6 AM in your configured time zone (UTC if unset). Once you have not messaged a bot directly for 30 minutes and it has nothing running or queued, it can complete one review per local day. Finished routine runs, group turns and messages from other bots do not delay it. It reads up to 24 eligible, previously unreviewed direct exchanges per pass, oldest first, and up to 100 active records that bot saved, including its own shared profile entries. Within that limit it reserves up to ten places for standing rules and ten for profile facts. It fills the remaining places by relevance to the messages, with newer facts first when scores are equal. The review uses the visible text of messages you typed and the bot's replies. It excludes group chats, reactions, card and form answers, routines, hidden prompts, and other bots’ facts. A turn that uses the memory tool to forget a fact or change shared memory, or tries to and is refused, is excluded from both automatic passes so that the bot cannot immediately relearn a removed value or create a private copy. The review log records timing and counts without copying chat text.

Both automatic reviews exclude bot-to-bot handoffs. Neither can delete a fact, and neither brings back text that a correction retired, in any file. Before a dream sends a request to the model or saves anything, it checks that the visible exchanges it read are still available and unchanged. This check includes text beyond the excerpts sent to the model. When you or a bot's memory tool delete or correct memory, older queued evidence and in-flight reviews are discarded. If a later turn also answers an interrupted message from before the correction or deletion, both reviews skip the old message and the combined reply, which could quote it. They can still learn from the new message. A review's own corrections and merges do not discard the queue.

A failed review can retry after 15 minutes, up to three attempts that night. Changing time zones cannot bypass the retry delay or start a second review while one is running. Each retry reads half as many exchanges. If the model's answer is unusable on all three attempts, the exchanges the last attempt read are released without changes so newer ones are not held up. After a timeout or provider error they stay queued for the next night. On every third failed night in a row, even if the worker crashed, the exchanges the last attempt read are released too, so one exchange the provider cannot process does not hold up the rest. No new exchanges means no new review. The schedule and limits are OpenTeam defaults.

Overnight review is on by default. To turn it off while retaining ordinary per-turn learning, set `OPENTEAM_MEMORY_DREAMING=false` in the server's `.env`, then run `openteam stop` and `openteam start`. This recreates the worker and interrupts running tasks.

## Memory tool reference

`UpdateMemory` accepts four types. Use `behavior` for a standing rule, `user_profile` for a shared personal fact, `workstream` for a named project and `world` for a person, organization or place.

| Operation | Example arguments |
| --- | --- |
| Save a shared preference | `UpdateMemory {"action":"write","type":"user_profile","fact":"I prefer metric units."}` |
| Save a standing instruction | `UpdateMemory {"action":"write","type":"behavior","fact":"Lead with decisions."}` |
| Save a project fact | `UpdateMemory {"action":"write","type":"workstream","path":"/bot/workstream/green-finch","fact":"Print on recycled paper."}` |
| Save a named entity | `UpdateMemory {"action":"write","type":"world","path":"/bot/place/alder-grove","fact":"Alder Grove hosts the launch."}` |
| List a folder | `RecallMemory {"action":"list","path":"/bot/workstream","limit":10}` |
| Open a file | `RecallMemory {"action":"open","path":"/bot/workstream/green-finch"}` |
| Search by date | `RecallMemory {"query":"paper","after":"2026-12-01","before":"2027-01-01"}` |
| Correct a fact | `UpdateMemory {"action":"replace","type":"workstream","id":"<id from RecallMemory>","fact":"Print on FSC paper."}` |
| Forget a fact | `UpdateMemory {"action":"forget","type":"workstream","path":"/bot/workstream/green-finch","fact":"Print on FSC paper."}` |
| Inspect review history | `RecallMemory {"action":"dreams","limit":10}` |

Dates use UTC. The start date is inclusive and the end date is exclusive. Search ranks matching terms from the path and text, falling back to a literal substring when nothing scores. Lists run newest first. Opening a file returns the newest page in chronological order. For more results, repeat the same filters with the returned `cursor`. You may change `limit` between pages. The default is 20 and the maximum is 50. A limit outside 1 to 50 falls back to 20. A page also ends at about 4,000 characters, so follow the cursor instead of counting results. A path outside the layout above is an error, and so is opening a folder. Older facts saved without a file are also reachable at `/bot/profile`, `/bot/journal` and `/me/journal`. A file with no facts opens as empty. If a fact is corrected, forgotten or deleted between pages of a list or an opened file, the cursor is refused, so restart the listing. Newer facts normally leave the cursor usable. A second copy of a shared fact can require a restart if it changes which results fall on each page. If matching facts or their ranking change between search pages, repeat the search without the cursor to avoid missing or repeating results.

## Keep facts current

Memory can go out of date, especially for prices, schedules, and project status. For anything that changes, ask the bot to check the source again instead of relying on what it remembers.

For a method you want followed every time, use a [skill](skills.md). For reference material, give the bot the [file](files.md) or link rather than expecting it to recall details.

## Long conversations

When a conversation gets very long, the bot summarizes the older part so it can keep working. This is separate from memory, and your full history stays in the chat.

Memory is stored on your server and included in your [backups](../manage/backups.md).
