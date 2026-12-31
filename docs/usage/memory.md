# Memory

Bots remember useful context between tasks: your preferences, facts about your projects, and what happened in earlier work. Over time, this saves you from repeating yourself.

## How bots remember

As you work together, a bot notices facts worth keeping and saves them. You can also tell it directly:

> Remember that my weekly reports should lead with decisions, then blockers, then next steps. Keep each section brief.

Memory holds short facts, not a transcript. A fact is one statement of at most 500 characters. The bot is asked to split anything longer. After a turn, the bot reviews the message you typed and its reply for facts worth keeping. Only messages you type are reviewed this way. Card and form answers, routine runs, and group rounds started by another bot or a routine are not.

Learning from a completed turn resumes after a server restart. If a worker stops after saving facts, its replacement finishes the review without asking the model for a second answer. Later corrections and deletions take precedence over an interrupted review. If the model's answer to a turn's review is unusable three times, or the model provider fails eight tries in a row (about 45 minutes), the bot stops retrying that turn so later turns keep learning. Both retry counts survive worker restarts. An [overnight review](#overnight-reviews) can still read it. When an automatic retry answers an interrupted request, the reviewer can learn from your original message.

Both reviews can save your name, time zone and lasting personal preferences to the shared profile without asking. A bot can also save a dated work result, such as a completed order, in a project file or in `/bot/workstream/work-log`. A task does not guarantee a log entry. If a result matters, ask the bot to record it.

“Do not remember this” skips review of the exchange. “Never share my files without asking” can become a standing rule. OpenTeam also checks for recognizable credentials, payment details, email addresses, phone numbers and street addresses before review and before saving a fact. These checks depend on the wording and format. Keep sensitive information out of chat. When a page needs contact details, use a secure form. On iPhone, you can choose to save eligible fields for future forms. Refusing a memory does not save anything to the form vault.

## Rules, projects and people

A bot keeps standing instructions in `/bot/rules`. Your current request takes priority over those defaults. It can look up a project, person, organization or place by name when a task needs that context. These are virtual memory paths. They do not refer to files on the computer. Ask the bot in chat to see what it remembers. Ask in a direct chat if the answer should stay out of a group.

> Remember for Project Green Finch that the print run uses recycled paper.

> Open the Green Finch project memory. Which decisions have we made?

> Show me what you learned about Green Finch since December 1.

Rules and profile facts are placed at the start of a conversation, newest first: up to about 4,000 characters of rules and, separately, 4,000 of profile facts. When more exist, the bot is told how many are missing and how to read them. Named files are retrieved on demand. Clearing a chat keeps its saved facts.

## Import memory on desktop

Go to **Settings → General → Import**. Select the bot to receive the import, copy the prompt into your other assistant, then review its answer and remove anything sensitive before pasting it back. OpenTeam sends the text as a message in the selected bot’s direct chat. The bot is asked to save useful facts and check conflicts with you. The import stays in chat history, and facts about you can become available to your other bots.

The first import defaults to the oldest visible active bot. This device remembers your last successful choice for each server. Bot templates also support memory. Their instructions and setup notes go in `/bot/rules`, and their log entries go in `/bot/workstream/template-import`.

## Who can see a memory

| Memory | Holds | Available to |
| --- | --- | --- |
| Bot | The bot's role and what it has learned | That bot, in all its conversations |
| User | Facts about you | All your bots in direct chats and voice calls, and on request in the first round of your group message |

Facts about you learned in a direct chat go to `/me/profile` automatically. Instructions for one bot, project notes and details about named people, places and organizations stay with the bot that learned them. You can also ask a bot to save something explicitly.

> Remember for all bots: I'm in the Pacific time zone and prefer meetings after 10 AM.

In a direct chat, your bot can read and write the shared profile at `/me/profile`. That includes routines and background work started from your direct chat. A routine you set up there can read and write the profile even when an email or a webhook triggers it.

In a group, a bot responding directly to a message you typed can look up active profile facts on demand and forget them at your request. Its answer is visible to the group. The profile is never loaded into a group prompt automatically. This permission ends after the first round. A bot cannot add or replace shared facts from a group. Use a direct chat for those changes and for shared history. Each bot still has its own rules and project notes in groups, including facts it learned in direct chats.

In a voice call, the bot receives its standing rules separately from facts about you, with newer entries first in each section. Call notes retain the transcript supplied by the voice provider. The generated notes are excluded from automatic memory review.

Direct messages from other bots use a separate conversation for each sender. Those messages cannot access the shared profile or dream log. Work such a message starts keeps the same limits when it resumes later. This covers a finished background task or shell command, a progress check, your answer to a card that turn posted, and any routine that turn created or edited (until you edit the routine yourself). Delegated workers cannot call either memory tool.

A bot responding to another bot can read its own rules and work with its project and entity notes. It cannot change its standing rules or use transcript and activity tools to read your private history. A routine written from a group chat or changed outside a known turn, including by a detached job, runs with restricted access until you edit it from your direct chat. Editing a file by hand during a turn can attribute that edit to the running turn.

## Correct or remove a memory

Ask the bot what it remembers, then tell it what to change:

> What do you remember about my reporting preferences?

> Forget that I prefer PDF reports. I now want Markdown.

Corrections replace the old fact atomically. The previous version stays in memory history and is excluded from normal recall and future memory prompts. Corrections also refresh cached memory in ongoing conversations and take precedence over automatic learning already in progress. A correction stays in the same file. Ask for memory history when you want to know what was recorded before a change.

A tool can directly replace only a shared fact that bot wrote. To correct another bot's record in chat, the bot can forget the other writer’s copy and save the correction. If it cannot remove the other copy in that turn, it tells you the old one remains.

Automatic review can also apply a correction across bots when your own words support it. For example, if you told one bot you lived in Austin and then told another you moved to Denver, the reviewer can retire the Austin record and attribute the new fact to the second bot. A dated change can retain the previous value in the new sentence. If a previous value was a mistake, say so. You can ask the bot to check which facts are active.

For tool integrations, use `RecallMemory` search or list to get the active fact's full id (use `editable id` when shown), then call `UpdateMemory` with `action: "replace"`, that `id`, the corrected `fact`, and its memory `type`. The id names the file, so a project or entity fact needs no `path` here. Without an id, give the `path`. Use `write` for additional facts, not corrections. Two unrelated writes do not automatically supersede one another. A duplicate write returns a four-character reference. Use search or list to find the full id for editing. Ordinary file opens omit ids. `RecallMemory` accepts `includeHistory: true` to include explicitly labeled superseded facts. An assistant can replace only facts in its own memory or its own shard of shared user memory. When a newer peer copy represents identical shared text, recall preserves that peer's date and provenance and also exposes the caller's own editable id.

`forget` permanently deletes matching facts, their historical copies and the earlier versions they replaced. Deleting a memory doesn't remove it from chat history, files, or connected services. Check those separately if the information appears there too. New memory tool receipts and state-change events omit the fact text. Automatic reviews log a failure category without including the model provider’s error message. Older logs and backups may still contain it.

A bot can remove another writer’s shared fact using its active id and exact text. Ask in a message you type in a direct chat or in a group. In a group, only the first round of responses to your message qualifies. A routine, a background task or another bot’s message cannot remove another bot’s copy. Other copies may remain. Ask the bot to check again after removal. This permission does not apply to another bot’s private records.

Deleting a bot removes its private memory, the shared facts it saved, earlier versions, queued reviews and dream log. Copies independently saved by other bots remain. Hiding a bot preserves its memory.

## Overnight reviews

A dream is a background review of recent direct chats. It can save a lasting decision that was missed during a turn, correct a fact or merge redundant records in the same file. It can add personal facts to your shared profile and correct shared facts based on your messages. It cannot edit another bot’s private records, send messages or call tools. Ask the bot in a direct chat for the dates, outcomes and counts.

> Show me your recent dream reviews and what changed.

OpenTeam uses the configured inference model, which can incur usage charges. The worker checks once a minute between 2 and 6 AM in your configured time zone (UTC if unset). Once you have not messaged a bot directly for 30 minutes and it has nothing running or queued, it can complete one review per local day. Finished routine runs, group turns and messages from other bots do not delay it. It reads up to 24 eligible, previously unreviewed direct exchanges per pass, oldest first, and up to 100 active records from the bot’s own memory and the shared profile. Within that limit it reserves up to ten places for standing rules and ten for profile facts. It fills the remaining places by relevance to the messages, with newer facts first when scores are equal. The review uses the visible text of messages you typed and the bot's replies. It excludes group chats, reactions, card and form answers, routines, hidden prompts and other bots’ private facts. A turn that uses the memory tool to forget a fact or change shared memory, or tries to and is refused, is excluded from both automatic passes so that the bot cannot immediately relearn a removed value or create a private copy. The review log records timing and counts without copying chat text.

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

Dates use UTC. The start date is inclusive and the end date is exclusive. Search ranks matching terms from the path and text, falling back to a literal substring when nothing scores. Lists run newest first. Opening a file returns the newest page in chronological order. For more results, repeat the same filters with the returned `cursor`. You may change `limit` between pages. The default is 20 and the maximum is 50. A limit outside 1 to 50 falls back to 20. A page also ends at about 4,000 characters, so follow the cursor instead of counting results. A path outside the layout above is an error, and so is opening a folder. Older facts saved without a file are also reachable at `/bot/profile`, `/bot/journal` and `/me/journal`. Opening a named file that does not exist or has lost its last fact returns a missing-file message. Built-in files can be empty. A date filter can also return no facts from an existing file. If a fact is corrected, forgotten or deleted between pages of a list or an opened file, the cursor is refused, so restart the listing. Newer facts normally leave the cursor usable. A second copy of a shared fact can require a restart if it changes which results fall on each page. If matching facts or their ranking change between search pages, repeat the search without the cursor to avoid missing or repeating results.

## Run history

In a direct chat, ask the bot which turns, routines, helpers or dreams ran during a particular period. For example, `ReadAgentActivity {"kind":"dream","after":"2026-12-01","before":"2027-01-01"}` returns timing, status and counts. Run history excludes conversation text. The tool accepts `turn`, `routine`, `helper` and `dream` for `kind`, and `typed` or `automatic` for `trigger`. Dates use the same UTC boundaries as memory searches. Repeat the filters with the returned cursor to continue. Each page contains up to 20 runs by default. Set `limit` from 1 to 50 to change that.

Without any history parameters, `ReadAgentActivity` gives the usual overview of other bots’ activity. Keep the overview parameters separate from history filters.

## Keep facts current

Memory can go out of date, especially for prices, schedules, and project status. For anything that changes, ask the bot to check the source again instead of relying on what it remembers.

For a method you want followed every time, use a [skill](skills.md). For reference material, give the bot the [file](files.md) or link rather than expecting it to recall details.

## Long conversations

When a conversation gets very long, the bot summarizes the older part so it can keep working. This is separate from memory, and your full history stays in the chat.

Memory is stored on your server and included in your [backups](../manage/backups.md).
