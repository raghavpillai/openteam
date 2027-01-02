# Routines

A routine is a task that a bot or group runs on a schedule, when a webhook arrives, when a connected Mac receives an iMessage, or when new mail arrives in a connected inbox.

## Start with a task that works

Run the task in chat first. Connect any accounts it needs and check the result. Once you're happy with it, turn it into a routine.

## Create a routine

Ask the bot in chat:

> Every Monday at 9 AM, review the issues assigned to me. Summarize new blockers and upcoming deadlines, with links, in this conversation.

Say what the result should be and any limits, such as "prepare drafts, but don't send anything."

The bot sets up the routine. To see it on desktop, choose the computer button at the top right of the conversation (for a group, select its name), and look under **Routines**. On iPhone and iPad, tap the conversation's name at the top and scroll to **Routines**.

On desktop, **Create a routine** appears under **Suggested** in the conversation details when the bot has no routines. It opens an editable question in the message composer. Send it when you're ready, or replace it with the routine you want. You can also ask for a new routine directly in chat.

## Edit a routine

Open a saved routine from the Activity panel or the confirmation in chat. Choose **Edit** to draft a message about that routine. Describe the change and send the message to the bot, which updates the routine.

On desktop:

- **Test run** runs it once now, so you can check the result.
- Use the switch next to a routine in the list, or choose **Pause** or **Resume** in its details.
- **Next run** shows the next scheduled time or whether the routine is waiting for an event. Open **Instructions** to read the saved prompt.
- **Run history** shows each past run and whether it succeeded.

On iPhone and iPad, use **Run now**, **Active**, and **Recent runs**. You can also swipe a routine in the full **Routines** list to pause or resume it.

## Schedules

Ask the bot for a schedule in plain language, such as “every weekday at 8 AM” or “every two hours.” A routine can have up to eight triggers and can run at most once every five minutes.

With several schedules, the next run is the earliest occurrence across them; occurrences at the same instant are combined. Running a routine manually does not reset its interval cadence. When editing the instructions, existing schedules are preserved. An invalid definition stays visible but disabled until corrected; check its error before running it again.

Routines use your time zone by default. It follows your device unless you choose one in **Settings → General → Timezone** on desktop or **Settings → More preferences → Timezone** on iPhone and iPad.

Routines need the server and bot computer online to run. They don't need the app to be open, unless the routine works on your own computer. A delayed run tells the bot the actual start time; if it starts at least five minutes late, it also identifies its scheduled time.

## Run a routine when an iMessage arrives

On the Mac you want to use, update OpenTeam, [turn on Messages](computer.md#messages-on-a-mac), and give OpenTeam read access to the Messages database. If macOS offers **Choose Folders**, select `~/Library/Messages`. Full Disk Access also grants read access. Ask the bot in OpenTeam chat to create the routine. The routine details show which Mac it watches.

> When someone sends an iMessage containing “dinner” in the Family group, check my calendar and suggest a time here.

You can watch all incoming iMessages or narrow the trigger to a chat, one or more sender phone numbers or email addresses, and a phrase. All specified filters must match. Phrase matching ignores case. For long messages, the bot gets an excerpt containing the match. SMS, outgoing messages, reactions, and group changes are excluded.

Each trigger watches one Mac. While the routine is active, OpenTeam checks that Mac about every five seconds and only forwards matching messages to the server. If the Mac sleeps or the desktop app closes, polling catches up when it reconnects. Creating or resuming a routine starts it from that point, without replaying older messages. A text can trigger the instructions you saved. It cannot create routines or grant permission to send replies.

If Messages saves a row before its chat, sender, or text is available, OpenTeam retries incomplete rows for five minutes, then checks them one last time, even after a disconnect. It keeps up to 1,024 pending rows per checkpoint. Messages may be missed if they stay incomplete after the final check or the queue fills.

## Run a routine from a webhook

Ask the bot what to do when a webhook arrives. It saves the routine and creates a private URL for it. If you haven't set up webhook delivery, choose **Connect webhook delivery** and connect Tailscale Funnel or Cloudflare Tunnel once in [Server settings](../configuration/remote-access.md#public-webhook-tunnels). Then choose **Copy webhook URL** on the routine and paste it into the sending service.

Send a POST with an optional JSON body of up to 32,000 bytes. The URL is a secret and can wake only that routine. Use **Advanced → Rotate URL** to revoke it, or **Require signed requests** to replace URL-only access with HMAC verification. Signed requests use `x-openteam-signature-256` with `sha256=` followed by the hex HMAC-SHA256 of the exact request body.

Use the same `Idempotency-Key`, `Webhook-Id`, or `X-GitHub-Delivery` when retrying an event. Ask the bot to match a JSON field if only some deliveries should run the routine. The routine shows **Waiting for first delivery** until a request is received and then reports the latest delivery and its outcome.

**Delivery history** keeps up to 20 authenticated deliveries per routine. It shows missing filter fields, mismatched values, paused requests, duplicate retries, invalid JSON, and the outcome of the linked run. The bot can check the same receipts and up to 20 recent runs. Rotating credentials keeps earlier receipts labeled **Previous credentials**. The history contains outcomes and timestamps. Request bodies and headers stay out of the receipt history.

If a receipt is missing, check the sending app for its HTTP response or a connection error. A configured tunnel can still be offline.

When events arrive faster than a routine can run, OpenTeam queues batches of up to 25 events and starts them one at a time. HTTP `202` means the event was queued, `200` with `status: "filtered"` means it did not match, and `409` with `status: "paused"` means the routine was paused. Use Run history to check execution. **Test run** runs the routine directly. To test the tunnel, send a POST from the sending app.

## Run a routine when email arrives

Ask the bot to watch a specific connected mailbox and describe what it should do with incoming mail.

- **Gmail** watches an account connected through the Gmail plugin. You can filter by sender and subject. Gmail runs as the routine's only trigger.
- **Agent inbox** watches a dedicated mailbox connected through the [Email plugin](../integrations/email.md). You can filter by sender, subject, recipient or plus alias, replies, and attachments. Sender authentication is required by default. The mailbox provider must deliver the alias in the message headers for an alias filter to match.

Sender filters accept full addresses and domains, such as `@example.org`. Email contents and sender details are input to the routine.

The server polls watched mailboxes about once a minute and checks for arrivals since the watch started. A routine gets the sender, subject, and message and thread IDs when mail arrives. It can read the conversation through the same connected account when the saved instructions call for it.

## When a routine fails

If a routine run, handoff or follow-up check fails before it takes any action, OpenTeam retries after 30 seconds, 2 minutes and 5 minutes. A paused, deleted or stopped routine is not retried. Interrupted work recovered after a worker restart keeps the same run.

Automatic retries stop once the run has recorded a command, file change, tool call or message. Check the conversation and run history before starting another run if an action may already have happened.

Open its **Run history** (**Recent runs** on iPhone and iPad) to see which runs failed, then check the conversation for the bot's message about the problem. Common causes are a disconnected plugin account, an expired model sign-in, or missing information in the conversation. Fix the cause, then use **Test run** (**Run now**) to check. See [troubleshooting](../manage/troubleshooting.md).
