---
title: "Using Signal with an AI agent: what stays private and what doesn't"
seoTitle: "Signal AI agent: what stays private when you self-host"
description: "Follow a Signal message into a self-hosted AI agent: what gets stored on your server, what reaches the model provider, and how to share less of it."
date: 2026-11-20
category: Guides
image: /blog/images/signal-ai-agent-what-bot-can-read.png
imageAlt: A table of six kinds of Signal message showing what the plugin's index keeps and whether a bot can read it. Ordinary, photo and edited messages can be read. Deleted, disappearing and view-once messages can't
related: whatsapp-ai-agent-self-hosted, ai-agents-local-models, ai-agent-own-computer
---

**A Signal AI agent needs to read your messages in plain text, so some privacy changes. With OpenTeam, open-source self-hosted AI agents, messages are decrypted on your own server. The bot's Signal tools leave out disappearing and view-once messages. Anything a bot does read goes to your model provider, unless the model runs on your hardware too.**

That trade is fine for an allotment group and wrong for some conversations. This guide follows one message through every step, so you can decide which is which. OpenTeam is our project, so check us: the claims below come from code, documentation and tests we ran on our own server.

## What can the bot read?

![A table of six message types. Ordinary texts, photos and edited messages can be read by a bot. Deleted, disappearing and view-once messages can't](/blog/images/signal-ai-agent-what-bot-can-read.png "Blank entries stop a removed message from coming back if it's delivered twice. Diagram: OpenTeam.")

The plugin keeps its own index of messages, and that index is all its Signal tools can search. We fed it one invented message of each kind, then looked at both the file on disk and the bot's view of it. A disappearing message left an entry with no text at all. An edited message left only its final version.

Collection starts when you link. Signal's own apps can [copy your chats and the last 45 days of media](https://support.signal.org/hc/en-us/articles/360007320551-Linked-Devices) to a new device, but this plugin doesn't import old history. The bot knows what arrived after it joined.

## Follow one message

![Four steps: a friend's message crosses Signal encrypted, signal-cli decrypts it on your server, the plugin saves it to a plain database file, and a bot sends what it opens to the model provider](/blog/images/signal-ai-agent-who-can-read-message.png "The group of people and machines that can read a message grows at steps 2 and 4. Diagram: OpenTeam.")

**Step 1: Signal's servers.** Nothing changes here. The message is end-to-end encrypted on its way to you, as always.

**Step 2: your server.** [Linked devices](https://support.signal.org/hc/en-us/articles/360007320551-Linked-Devices) are an official Signal feature, with a limit of five per account. The software doing the linking isn't official. It's [signal-cli](https://github.com/AsamK/signal-cli), an open-source project that describes itself as an unofficial interface for Signal. It holds keys for your account and decrypts messages on the bot computer.

**Step 3: the index.** Ordinary messages go into a database file in a private folder. That file isn't encrypted. Its privacy depends on how well you guard the server. Bots share that computer with administrator rights, and your [server backups](/docs/manage/backups) deserve the same care as your phone.

**Step 4: the model.** When you ask a question, the bot opens some messages and sends them to your model provider as text. That provider's privacy policy now covers them. If you use the iPhone app, [Apple also receives a short preview](/docs/configuration/privacy) of the bot's reply, to deliver the notification.

Signal has been blunt about AI agents that can see its messages. On November 20, it called agents built into phone operating systems ["an existential threat to Signal"](https://signal.org/blog/protecting-your-privacy/) and said it is blocking screenshots in its app on iOS 27, and on Android when an AI assistant tries to capture the screen. It took [a similar step on Windows](https://signal.org/blog/signal-doesnt-recall/) in 2025. Its concern there is software an app can't opt out of. Linking your own account to your own server is your choice, but the people you talk to didn't make it. Tell them, or keep those chats on disappearing messages.

## Your question decides how much leaves the server

The biggest lever you have is how you ask. We filled the index with 49 fictional messages in five chats and gave the same inbox to two fresh bots.

![Two grids of 49 message blocks. A broad question sent 45 messages from five chats to the model. A question about one group sent 16 messages from one chat](/blog/images/signal-ai-agent-messages-sent-to-model.png "Four messages were disappearing or view-once, and neither bot could see them. Sample data. Diagram: OpenTeam.")

"Catch me up on my Signal messages" made the bot open every message it could: 45 of 49, from all five chats. Naming one group and adding "only read that group" cut that to 16, and the other four chats never left the server.

The broad run showed something else worth knowing. One chat included a friend's blood test result. The bot's summary left it out, which was tactful. The model provider had still received it, because the bot had to read the message to decide. **What you see in the answer isn't the measure of what was shared.**

![A user asks what the Allotment Committee group decided about the shed roof, and the bot answers with the decision and one task](/blog/images/openteam-signal-group-question.png "The narrow question still got a complete answer from one group's 16 messages. Sample data. Image: OpenTeam.")

We ran each question once, with the model we had connected. The messages came from a stand-in for signal-cli, because we didn't link a real Signal account. Everything after that point was the plugin's own code: the index, the tools and the bot.

Three habits follow from this:

1. Name the chat, and say "only read that one".
2. Ask for a date or a decision, not "everything".
3. For chats you'd never send to a cloud company, use [a model on your own hardware](/docs/configuration/models#use-your-own-model-server). Then step 4 happens on your machine too. Our [local model guide](/blog/ai-agents-local-models) covers the memory you'd need.

## Five tools, and what each leaves behind

We listed the tools from a running server and traced what each one writes.

| Tool | What it does | What it leaves on your server |
|---|---|---|
| `list_messages` | Searches ordinary messages, up to 100 at a time | Reads the index: chat, sender, time, text, file details |
| `list_contacts` | Lists the people you know on Signal | Nothing new; signal-cli already holds them |
| `list_groups` | Lists your groups | Nothing new |
| `read_attachment` | Opens a small file from an ordinary message | Nothing new; signal-cli already downloaded it |
| `send_message` | Sends text to one person, one group or Note to Self | A fingerprint and the result, not the text |

Two details sit below the plugin, in signal-cli itself:

- **It [downloads attachments](https://github.com/AsamK/signal-cli/blob/v0.14.10/lib/src/main/java/org/asamk/signal/manager/helper/IncomingMessageHandler.java) as messages arrive.** A photo sent with a timer can therefore reach the private folder, even though the index ignores it and no tool will open it.
- **It [keeps sent messages for up to a day](https://github.com/AsamK/signal-cli/blob/v0.14.10/lib/src/main/java/org/asamk/signal/manager/storage/sendLog/MessageSendLogStore.java).** Signal uses that log to resend a message when a recipient's device asks again.

Sending needs the same care as reading. A bot sends as soon as it calls the tool, with no approval card in between. Bots are told to check with you first, and you can make that firm: "Draft it, show me, and wait." Start with a Note to Self.

## Set up a Signal AI agent in OpenTeam

You need an OpenTeam server and a phone with Signal on it.

1. Open **Marketplace**, choose **Signal**, then **Add** and **Connect**. On iPhone, plugins are under **Settings → Plugins**.
2. In Signal on your phone, open **Settings → Linked Devices → Link New Device** and scan the code.
3. Wait for **Connected**, then ask a bot to send a Note to Self.

![The Signal account card in OpenTeam with linking instructions, a hidden QR code area and a Get new code button](/blog/images/openteam-signal-link-device-screen.png "Anyone who scans this code with their phone changes which account gets linked, so keep it to yourself. We hid ours. Image: OpenTeam.")

The first connection downloads signal-cli and the Java runtime it needs, each checked against a fixed fingerprint. We timed one install in Docker on an Apple silicon Mac:

| Measured in one run | Result |
|---|---|
| Connect to QR code, first time | 13.3 seconds |
| Connect to QR code, second time | 4.7 seconds |
| Downloaded | 198 MB |
| On disk afterwards | 363 MB |
| Memory while waiting for the scan | About 213 MB |

![A line chart of disk use during setup, rising to 392 MB and settling at 363 MB before the QR code appears at 13.3 seconds](/blog/images/signal-plugin-install-disk-time.png "Disk use peaks while the downloads unpack, then settles before the code appears. Diagram: OpenTeam.")

On a slower connection, allow a few minutes. The server has to stay on to collect messages, and [your phone must come online](https://support.signal.org/hc/en-us/articles/360007320551-Linked-Devices) at least every 30 days. signal-cli also has to keep up with Signal's servers. Its authors say releases [older than three months may stop working](https://github.com/AsamK/signal-cli), so keep OpenTeam updated.

## Unlink it and erase the copy

**Disconnect** stops collecting and keeps the files. **Remove account**, or uninstalling the plugin, deletes the account's whole folder, including keys, index and downloads. We checked this on our test server, and nothing was left in the folder.

Then open **Linked Devices** in Signal and remove the device there as well. Two copies sit outside that folder: earlier backups, and anything a bot quoted in your OpenTeam chats. Deleted text can also linger in unused parts of a disk until it's overwritten, so encrypt the server's drive if that matters to you.

## Frequently asked questions

### Does Signal have an AI agent or assistant?

We found no mention of one on Signal's home page. Tools like this one add an agent from outside, as a linked device on your account.

### Is there a Signal MCP server?

Yes. OpenTeam's Signal plugin is an MCP connector with the five tools above, and there are small open-source ones too, such as [rymurr/signal-mcp](https://github.com/rymurr/signal-mcp), which also uses signal-cli. Compare what each one stores before you link an account.

### Can I use signal-cli with an AI assistant myself?

You can. signal-cli has a [JSON-RPC mode](https://github.com/AsamK/signal-cli/blob/master/man/signal-cli-jsonrpc.5.adoc) that other programs can talk to. The plugin uses that mode and adds the index, the linking screen and protection against sending the same message twice.

### Can the AI agent read disappearing messages?

Not through the plugin's tools. The index keeps a blank entry without the text. The attachment detail above still applies, so don't treat the server as a place where timers are guaranteed.

### Can a bot reply to Signal messages automatically?

An incoming Signal message doesn't start a bot. You ask, or you set a [routine](/docs/usage/routines) that checks on a schedule.

### Does the same setup work for WhatsApp?

There's a separate plugin, with different storage rules and an account risk to weigh first. Read [our WhatsApp guide](/blog/whatsapp-ai-agent-self-hosted) before linking.

## Try OpenTeam

OpenTeam is free and open source under GPL-3.0. Install it on a machine you own with `curl -fsSL https://openteam.so/install | sh`, then link Signal and send yourself a note. Read the [plugin's privacy notes](https://github.com/raghavpillai/openteam/blob/main/packages/plugins/signal/README.md) first if your chats are sensitive.
